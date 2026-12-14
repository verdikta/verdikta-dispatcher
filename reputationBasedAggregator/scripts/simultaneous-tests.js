#!/usr/bin/env node
/*  scripts/simultaneous-tests.js
    Several v2 rounds at once: sends NUM_QUERIES requests one after another, then drives them all to
    their end (drawJury, closeCommits, promote, settle as each falls due) and reports each round.
    A round with no result gets a diagnosis from its slots: who did not commit, who did not reveal.

      npx hardhat run scripts/simultaneous-tests.js --network base_sepolia    (or ./simultaneous-tests.sh)

    NUM_QUERIES (3) and BETWEEN_QUERY_DELAY in ms (200), plus the settings of single-query.js
    (AGGREGATOR_ADDRESS, CLASS, JURY, BEACONS, CID, MAX_FEE, MIN_FEE, BASE_COST, SCALE, ALPHA).
*/
require("dotenv").config();
const hre = require("hardhat");
const V2 = require("./lib/v2-ops");

async function diagnose(agg, keeper, aggId, log) {
  const info = await agg.getRoundInfo(aggId);
  const s = await V2.slotSummary(agg, aggId);
  log(`\n┌─ round ${BigInt(aggId)}: ${V2.phaseName(info.phase)}`);
  log(`│ commits ${s.committed}/${s.jury.K}, promoted ${s.promoted}/${s.jury.M}, reveals ${s.revealed} (needs ${s.jury.N})`);
  const who = async (sl) => `slot ${sl.i} ${sl.oracle} job ${V2.jobIdText(hre.ethers, (await keeper.oracleJob(sl.key))[1])}`;
  for (const sl of s.noCommit) log(`│ no commit: ${await who(sl)}`);
  for (const sl of s.noReveal) log(`│ no reveal: ${await who(sl)}`);
  const d = await agg.getDecline(aggId);
  if (d.quorum) log(`│ the jury declined the request (blame ${d.blame}, mode ${d.mode})`);
  if (Number(info.phase) === V2.PH.DRAW) log("│ never drawn: nobody sent drawJury, or it is not yet block B+2");
  log("└" + "─".repeat(70));
}

async function simultaneous(ctx, p, { n = 3, delayMs = 200, log = console.log, driveOpts = {} } = {}) {
  const { ethers } = hre;
  const { agg, keeper } = ctx;
  const j = p.jury;
  log(`${n} rounds: class ${p.cls}, jury ${j.K}/${j.M}/${j.N}/${j.P}, timeout ${j.timeout} s, beacons ${p.beacons ? "on" : "off"}`);
  const ceiling = await agg.maxOracleFee();
  if (p.maxFee > ceiling) throw new Error(`MAX_FEE ${ethers.formatEther(p.maxFee)} is above the aggregator's maxOracleFee ${ethers.formatEther(ceiling)}`);
  if (await agg.paused()) throw new Error("The aggregator is paused");
  if (!(await keeper.isContractApproved(await agg.getAddress()))) throw new Error("The keeper has not approved this aggregator");
  const eligible = await keeper.eligibleCount(p.cls, p.maxFee);
  if (eligible === 0n) throw new Error(`No arbiter of class ${p.cls} is eligible at this fee ceiling`);
  const required = await V2.quote(agg, p);
  log(`eligible arbiters ${eligible}; prepayment per round ${ethers.formatEther(required)} ETH`);

  const rounds = [];
  for (let i = 0; i < n; i++) {
    if (i) await V2.sleep(delayMs);
    try {
      const { aggId, tx, receipt } = await V2.sendRequest(agg, p, { value: required });
      log(`[${i + 1}] request ${tx.hash}, round ${BigInt(aggId)}`);
      rounds.push({ aggId, fromBlock: receipt.blockNumber, label: `[${i + 1}] ` });
    } catch (e) {
      let why = e.shortMessage || e.message || String(e);
      try { why = agg.interface.parseError(e.data ?? e.error?.data).name; } catch { /* not a custom error */ }
      log(`[${i + 1}] request refused: ${why}`);
    }
  }
  const results = await V2.driveRounds(ctx, rounds, { log, ...driveOpts });

  const count = { ok: 0, failed: 0, pending: 0 };
  log("\nResults:");
  for (const r of rounds) {
    const res = results.get(r.aggId);
    const kind = res.ok ? "ok" : res.failed ? "failed" : "pending";
    count[kind]++;
    log(`${r.label}${kind === "ok" ? "SUCCESS" : kind === "failed" ? "FAILED" : "NO RESULT YET"} round ${BigInt(r.aggId)}` +
      (res.ok ? `: ${res.scores.join(", ")} after ${res.seconds} s` : `: ${V2.phaseName(res.phase)}`));
  }
  log(`\nCompleted: ${count.ok}, Failed: ${count.failed}, No result: ${count.pending}, Refused: ${n - rounds.length}`);
  for (const r of rounds) if (!results.get(r.aggId).ok) await diagnose(agg, keeper, r.aggId, log);
  return { rounds, results, count, refused: n - rounds.length };
}

async function main() {
  const [signer] = await hre.ethers.getSigners();
  if (!signer) throw new Error("No signer: set PRIVATE_KEY");
  const ctx = await V2.connect(hre, { signer });
  if (!ctx.agg) throw new Error("No aggregator: set AGGREGATOR_ADDRESS");
  console.log(`network ${hre.network.name}, aggregator ${await ctx.agg.getAddress()}, caller ${signer.address}`);
  console.log(`balance ${hre.ethers.formatEther(await hre.ethers.provider.getBalance(signer.address))} ETH`);
  const r = await simultaneous(ctx, V2.requestParams(hre.ethers), {
    n: Number(process.env.NUM_QUERIES || 3), delayMs: Number(process.env.BETWEEN_QUERY_DELAY || 200),
  });
  if (r.count.ok !== Number(process.env.NUM_QUERIES || 3)) process.exitCode = 1;
}

module.exports = { simultaneous, diagnose };
if (require.main === module) main().catch((e) => { console.error(e.shortMessage || e.message || e); process.exit(1); });
