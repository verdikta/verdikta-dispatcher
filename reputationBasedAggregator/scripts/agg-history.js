#!/usr/bin/env node
/*  scripts/agg-history.js
    The history of one v2 round: its jury and state, every event in order with its block and the
    seconds since the request, each slot (arbiter, what it did, how its answer was classed), the
    beacons if it had a beacon stage, and the result. Read-only; needs no key.

      HARDHAT_NETWORK=base_sepolia node scripts/agg-history.js --aggid 8      (or ./agg-history.sh 8)

      --aggid       the round: its number, or the bytes32 id
      --aggregator  default: AGGREGATOR_ADDRESS, else the deployment record
      --lookahead   seconds of chain after the round's deadline to read (default 7200). A round is
                    settled by a later request or by settle(), which can come long after; --all
                    reads to the chain's head instead
      --chunk       blocks per log query (default 10000)

    For why a commit or a reveal was not counted, see reveal-forensics.js.
*/
require("dotenv").config();
const hre = require("hardhat");
const V2 = require("./lib/v2-ops");

async function history(ctx, aggIdIn, { lookahead = 7200, all = false, chunk = 10_000, log = console.log } = {}) {
  const { ethers } = hre;
  const { agg, keeper, beacons, provider } = ctx;
  const aggId = V2.toAggId(ethers, aggIdIn);
  const info = await agg.getRoundInfo(aggId);
  const phase = Number(info.phase);
  if (phase === 0) throw new Error(`Round ${BigInt(aggId)} does not exist (the aggregator has ${await agg.roundCount()} rounds)`);
  const head = await provider.getBlockNumber();
  const from = Number(info.requestBlock);
  const stamps = new Map();
  const stamp = async (n) => {
    if (!stamps.has(n)) stamps.set(n, (await provider.getBlock(n)).timestamp);
    return stamps.get(n);
  };
  const t0 = Number(info.requestTime) || (await stamp(from));

  // where to stop reading: the block at (deadline + lookahead), by the chain's recent block time
  let to = head;
  if (!all && head > from) {
    const secPerBlock = Math.max(((await stamp(head)) - t0) / (head - from), 0.05);
    const end = (Number(info.deadline) || t0 + 86_400) + lookahead;
    to = Math.min(head, from + Math.ceil((end - t0) / secPerBlock));
  }

  const s = await V2.slotSummary(agg, aggId);
  const j = s.jury;
  log(`Round ${BigInt(aggId)} (${aggId}): ${V2.phaseName(phase)}`);
  log(`  jury ${j.K}/${j.M}/${j.N}/${j.P}, timeout ${j.timeout} s; requested in block ${from} at ${new Date(t0 * 1000).toISOString()}`);
  if (info.deadline > 0n) log(`  drawn; commit window to +${Number(info.windowEnd) - t0} s, deadline +${Number(info.deadline) - t0} s`);
  log(`  commits ${s.committed}/${j.K}, promoted ${s.promoted}/${j.M}, reveals ${s.revealed} (needs ${j.N})`);
  log(`  paid: base fees ${ethers.formatEther(info.baseFees)}, bonuses ${ethers.formatEther(info.bonuses)}, rewards ${ethers.formatEther(info.rewards)} ETH`);

  log(`\nEvents (blocks ${from} to ${to}${to < head ? "; --all reads further" : ""}):`);
  const events = await V2.roundLogs({ agg, beacons, provider }, aggId, from, to, chunk);
  for (const { log: l, e } of events) {
    log(`  ${String(l.blockNumber).padStart(9)}  +${String((await stamp(l.blockNumber)) - t0).padStart(5)} s  ${V2.eventLine(e)}`);
  }

  log("\nSlots:");
  for (const sl of s.slots) {
    if (sl.oracle === ethers.ZeroAddress && !sl.flags) { log(`  ${String(sl.i).padStart(2)}  (empty)`); continue; }
    const job = V2.jobIdText(ethers, (await keeper.oracleJob(sl.key))[1]);
    log(`  ${String(sl.i).padStart(2)}  ${sl.oracle} job ${job}  fee ${ethers.formatEther(sl.fee)}  ${sl.names.join(", ") || "-"}` +
      (sl.flags & 8 ? `  [${V2.QCODES[sl.qcode] || sl.qcode}]` : ""));
  }

  if (beacons) {
    // by position: the first return value is named "keys", which an ethers Result already has as a method
    const called = (await beacons.getBeacons(await agg.getAddress(), aggId))[0];
    if (called.length) {
      const r = await beacons.result(await agg.getAddress(), aggId);
      const state = ["none", "pending", "ready", "expired (quorum missed)"][Number(r.state)] || r.state;
      log(`\nBeacons: ${called.length} called, ${state}; ${r.payees.length} value(s) used`);
      for (const k of called) {
        const [oracle, jobId] = await keeper.oracleJob(k);
        log(`  ${oracle} job ${V2.jobIdText(ethers, jobId)}`);
      }
    }
  }

  const d = await agg.getDecline(aggId);
  if (d.quorum) log(`\nThe jury declined the request (blame ${d.blame}, mode ${d.mode}).`);
  let result = null;
  if (phase === V2.PH.FINAL || phase === V2.PH.SETTLED) {
    const [scores, justifications, has] = await agg.getEvaluation(aggId);
    if (has) {
      result = { scores: scores.map(String), justifications };
      log(`\nResult: ${result.scores.join(", ")}\nJustifications: ${justifications}`);
    }
  }
  if (!result) {
    const failed = events.find((x) => x.e.name === "EvaluationFailed");
    log(`\nNo result${failed ? `: failed in ${V2.FAILED_IN[Number(failed.e.args.phase)] || "phase " + failed.e.args.phase}` : phase < V2.PH.FINAL ? " yet" : ""}.`);
    for (const sl of s.noCommit) log(`  no commit from slot ${sl.i} (${sl.oracle})`);
    for (const sl of s.noReveal) log(`  no reveal from slot ${sl.i} (${sl.oracle})`);
  }
  return { aggId, phase, summary: s, events, result };
}

async function main() {
  const argv = require("yargs/yargs")(require("yargs/helpers").hideBin(process.argv))
    .option("aggid", { alias: "i", type: "string", demandOption: true, desc: "the round: its number or bytes32 id" })
    .option("aggregator", { alias: "a", type: "string", desc: "aggregator address" })
    .option("lookahead", { type: "number", default: 7200 })
    .option("all", { type: "boolean", default: false })
    .option("chunk", { type: "number", default: 10_000 })
    .strict().argv;
  const ctx = await V2.connect(hre, { aggregator: argv.aggregator });
  if (!ctx.agg) throw new Error("No aggregator: pass --aggregator or set AGGREGATOR_ADDRESS");
  console.log(`network ${hre.network.name}, aggregator ${await ctx.agg.getAddress()}\n`);
  await history(ctx, argv.aggid, { lookahead: argv.lookahead, all: argv.all, chunk: argv.chunk });
}

module.exports = { history };
if (require.main === module) main().then(() => process.exit(0)).catch((e) => { console.error(e.shortMessage || e.message || e); process.exit(1); });
