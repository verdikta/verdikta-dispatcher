#!/usr/bin/env node
/*  scripts/single-query.js
    One v2 round, from the request to its result: sends requestAIEvaluationWithApproval, then
    drawJury (twice with beacons) and, if the arbiters leave them, closeCommits and promote; settles
    the round if it passes its deadline with no result. The caller pays the prepayment (less any
    ethOwed credit) and earns the draw reward.

      npx hardhat run scripts/single-query.js --network base_sepolia      (or ./single-query.sh)

    With AGG_ID (a round number or its bytes32 id) it sends no request and takes up that round
    where it stands: a round whose draw was never sent, or one left half way by a script that
    stopped. Anyone may send a round's steps, so it need not be the caller's round.

    Settings, by environment variable:
      AGGREGATOR_ADDRESS  default: deployments/<network>/ReputationAggregator.json
      CLASS      arbiter class (128)
      JURY       small | medium | large | jumbo | K/M/N/P[/timeout]   (small: 6/5/4/3/900)
      BEACONS    1 or 0 (default: on for a jumbo-sized jury, as in the bounty program)
      CID        the query archive, comma-separated for several ("The sky is blue." test query)
      MAX_FEE    fee ceiling per arbiter in ETH (0.00008); MIN_FEE floor (0)
      BASE_COST  estimated base cost in ETH (0.000000008); SCALE (5); ALPHA (500); ADDENDUM
*/
require("dotenv").config();
const hre = require("hardhat");
const V2 = require("./lib/v2-ops");

async function singleQuery({ agg, keeper, beacons, provider }, p, { log = console.log, driveOpts = {} } = {}) {
  const { ethers } = hre;
  const j = p.jury;
  log(`class ${p.cls}, jury ${j.K}/${j.M}/${j.N}/${j.P}, timeout ${j.timeout} s, beacons ${p.beacons ? "on" : "off"}`);
  const eligible = await keeper.eligibleCount(p.cls, p.maxFee);
  log(`eligible arbiters at this fee ceiling: ${eligible}${eligible < BigInt(j.K) ? `  (fewer than K = ${j.K}: arbiters will hold several seats)` : ""}`);
  if (eligible === 0n) throw new Error(`No arbiter of class ${p.cls} is eligible at a ceiling of ${ethers.formatEther(p.maxFee)} ETH`);
  const required = await V2.quote(agg, p);
  const { aggId, tx, receipt, value } = await V2.sendRequest(agg, p);
  log(`prepayment ${ethers.formatEther(required)} ETH (${ethers.formatEther(value)} sent, the rest from credit)`);
  log(`request ${tx.hash} in block ${receipt.blockNumber}, round ${BigInt(aggId)} (${aggId})`);
  const res = (await V2.driveRounds({ agg, beacons, provider }, [{ aggId, fromBlock: receipt.blockNumber }], { log, ...driveOpts })).get(aggId);
  if (res.ok) {
    log(`\nscores: ${res.scores.join(", ")}`);
    log(`justification CIDs: ${res.justifications}`);
    log(`result after ${res.seconds} s`);
  } else {
    const s = await V2.slotSummary(agg, aggId);
    log(`\nNo result: the round is ${V2.phaseName(res.phase)}${res.timedOut ? " (gave up waiting)" : ""}.`);
    log(`commits ${s.committed}/${s.jury.K}, promoted ${s.promoted}/${s.jury.M}, reveals ${s.revealed} (needs ${s.jury.N})`);
  }
  return { aggId, ...res };
}

function revertName(c, e) {
  try { return c.interface.parseError(e.data ?? e.error?.data ?? e.info?.error?.data).name; } catch { return e.revert?.name || null; }
}

/** Take up an existing round where it stands and drive it to its end. */
async function resumeRound({ agg, beacons, provider }, aggIdIn, { log = console.log, driveOpts = {} } = {}) {
  const aggId = V2.toAggId(hre.ethers, aggIdIn);
  const info = await agg.getRoundInfo(aggId);
  if (Number(info.phase) === 0) throw new Error(`Round ${BigInt(aggId)} does not exist`);
  const j = await agg.getJury(aggId);
  log(`round ${BigInt(aggId)}: ${V2.phaseName(info.phase)}; jury ${j.K}/${j.M}/${j.N}/${j.P}, timeout ${j.timeout} s`);
  if (Number(info.phase) === V2.PH.DRAW) {
    const age = (await provider.getBlock("latest")).timestamp - Number(info.requestTime);
    const dead = age > 86_400 ? "it was requested more than a day ago"
      : await agg.drawJury.staticCall(aggId).then(() => null, (e) => (revertName(agg, e) === "SeedExpired"
        ? "its seed was never sealed and block B+1 has left the 8,191-block history (about 27 min on Base)" : null));
    if (dead) {
      // nothing was sent: cancelling is the caller's decision, and the escrow does not come back
      log(`This round can never be drawn: ${dead}. Only cancelUnsealed is left, which sends its escrow to the arbiter pool.`);
      return { aggId, ok: false, phase: Number(info.phase), undrawable: true, steps: [] };
    }
  }
  const res = (await V2.driveRounds({ agg, beacons, provider }, [{ aggId, fromBlock: Number(info.requestBlock) }], { log, ...driveOpts })).get(aggId);
  if (res.ok) log(`\nscores: ${res.scores.join(", ")}\njustification CIDs: ${res.justifications}`);
  else {
    const s = await V2.slotSummary(agg, aggId);
    log(`\nNo result: the round is ${V2.phaseName(res.phase)}${res.timedOut ? " (gave up waiting)" : ""}.`);
    log(`commits ${s.committed}/${s.jury.K}, promoted ${s.promoted}/${s.jury.M}, reveals ${s.revealed} (needs ${s.jury.N})`);
  }
  return { aggId, ...res };
}

async function main() {
  const [signer] = await hre.ethers.getSigners();
  if (!signer) throw new Error("No signer: set PRIVATE_KEY");
  const ctx = await V2.connect(hre, { signer });
  if (!ctx.agg) throw new Error("No aggregator: set AGGREGATOR_ADDRESS");
  console.log(`network ${hre.network.name}, aggregator ${await ctx.agg.getAddress()}, caller ${signer.address}`);
  const r = process.env.AGG_ID
    ? await resumeRound(ctx, process.env.AGG_ID)
    : await singleQuery(ctx, V2.requestParams(hre.ethers));
  if (!r.ok) process.exitCode = 1;
}

module.exports = { singleQuery, resumeRound };
if (require.main === module) main().catch((e) => { console.error(e.shortMessage || e.message || e); process.exit(1); });
