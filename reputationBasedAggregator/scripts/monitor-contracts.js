#!/usr/bin/env node
/*  scripts/monitor-contracts.js
    The state of a v2 deployment: the aggregator's limits and parameters, the keeper's, JuryBeacons',
    how they are wired, the arbiters by status and each class's list. Read-only; needs no key.

      npx hardhat run scripts/monitor-contracts.js --network base_sepolia     (or ./monitor.sh)

    AGGREGATOR_ADDRESS overrides the deployment record; FROM_BLOCK is where the scan for
    registrations starts (default: the keeper's deployment block). oracle-poller.js lists each arbiter.
*/
require("dotenv").config();
const hre = require("hardhat");
const V2 = require("./lib/v2-ops");

async function monitor(ctx, { log = console.log } = {}) {
  const { ethers } = hre;
  const { agg, keeper, beacons, provider } = ctx;
  const eth = (v) => `${ethers.formatEther(v)} ETH`;
  const keeperAddr = await keeper.getAddress();
  const out = { arbiters: [], classes: {} };

  if (agg) {
    const aggAddr = await agg.getAddress();
    const [owner, paused, maxJury, maxTimeout, tPlus, bonus, perReq, gas, floor, maxFee, drawFees, promoteFees, priority, window, rounds, head, pool, balance] =
      await Promise.all([
        agg.owner(), agg.paused(), agg.maxJury(), agg.maxTimeout(), agg.tPlus(), agg.bonusFactor(), agg.settlePerRequest(),
        agg.dispatchGas(), agg.spreadFloor(), agg.maxOracleFee(), agg.drawRewardFees(), agg.promoteRewardFees(),
        agg.requesterDrawPriority(), agg.revealWindow(), agg.roundCount(), agg.settleHead(), agg.ethOwed(ethers.ZeroAddress),
        provider.getBalance(aggAddr),
      ]);
    out.rounds = Number(rounds);
    log(`ReputationAggregator ${aggAddr}`);
    log(`  owner ${owner}${paused ? "   PAUSED" : ""}`);
    log(`  limits: juries up to K = ${maxJury}, timeouts up to ${maxTimeout} s, T+ ${tPlus} s, fee ceiling ${eth(maxFee)}`);
    log(`  bonus factor ${Number(bonus) / 10} (a clustered reveal gets its fee x factor x K / P), draw reward ${drawFees} fees (requester first for ${priority} s), promote reward ${promoteFees} fee(s), reveal window ${window} s`);
    log(`  settles ${perReq} x K slots per request, dispatch gas ${gas}, spread floor ${floor}`);
    log(`  rounds ${rounds}, settle queue head ${head}, balance ${eth(balance)}, arbiter pool ${eth(pool)}`);
    const approved = await keeper.isContractApproved(aggAddr);
    out.wired = approved;
    log(`  keeper ${keeperAddr}: ${approved ? "approves this aggregator" : "DOES NOT APPROVE this aggregator"}`);
    if (beacons) {
      const bAddr = await beacons.getAddress();
      const [polled, quorum, timeout, ok, roles, bKeeper] = await Promise.all([
        beacons.polled(), beacons.quorum(), beacons.timeout(), beacons.approved(aggAddr), keeper.roles(bAddr), beacons.keeper(),
      ]);
      const faults = [
        ok ? null : "DOES NOT APPROVE this aggregator",
        Number(roles) & 2 ? null : "HAS NO SELECT ROLE at the keeper",
        bKeeper.toLowerCase() === keeperAddr.toLowerCase() ? null : `USES ANOTHER KEEPER ${bKeeper}`,
      ].filter(Boolean);
      out.wired = out.wired && !faults.length;
      log(`JuryBeacons ${bAddr}: ${polled} polled, first ${quorum} used, ${timeout} s${faults.length ? "   " + faults.join("; ") : ""}`);
    } else log("JuryBeacons: none set (requests with beacons will fail)");
  }

  const [kOwner, token, lens, stake, shortlist, maxScan, live, deadline, lock, decay, unbond, evictAfter, maxOff, burn, burnBan, pts, regLen] =
    await Promise.all([
      keeper.owner(), keeper.verdiktaToken(), keeper.lens(), keeper.stakeRequirement(), keeper.shortlistSize(), keeper.maxScan(),
      keeper.liveRandom(), keeper.callDeadline(), keeper.lockDuration(), keeper.decayPeriod(), keeper.unbondingPeriod(),
      keeper.evictAfter(), keeper.maxOffenses(), keeper.burnPerBlock(), keeper.burnOnBan(), keeper.points(), keeper.registryLength(),
    ]);
  log(`ReputationKeeper ${keeperAddr}`);
  log(`  owner ${kOwner}, lens ${lens}, stake token ${token}`);
  log(`  stake ${ethers.formatEther(stake)} per arbiter, shortlist ${shortlist}, scan up to ${maxScan} slots, ${live} random health probes per draw`);
  log(`  health call deadline ${deadline} s, block ${lock} s, decay period ${decay} s, unbonding ${unbond} s, evict after ${evictAfter} s`);
  log(`  points: start ${pts.start}, cap ${pts.cap}, gain ${pts.gain}, minor ${pts.minor}, major ${pts.major}, fail ${pts.fail}, no commit ${pts.nocommit}, idle ${pts.idle}`);
  log(`  ban after ${maxOff} offenses, burn per block ${ethers.formatEther(burn)}, burn on ban ${burnBan}`);

  const now = (await provider.getBlock("latest")).timestamp;
  const entries = await V2.arbiterKeys(keeper, provider, ctx.fromBlock);
  for (const e of entries) out.arbiters.push(await V2.readArbiter(keeper, e, now));
  const by = {};
  for (const a of out.arbiters) by[a.status] = (by[a.status] || 0) + 1;
  log(`Arbiters: ${regLen} in the registry, ${entries.length} ever registered` +
    (entries.length ? ` (${Object.entries(by).map(([s, n]) => `${n} ${s}`).join(", ")})` : ""));
  const classes = [...new Set(out.arbiters.filter((a) => a.status !== "removed").flatMap((a) => a.classes))].sort((a, b) => Number(a) - Number(b));
  for (const c of classes) {
    const [s, eligible] = await Promise.all([keeper.classStats(c), agg ? keeper.eligibleCount(c, await agg.maxOracleFee()) : 0n]);
    out.classes[c] = { slots: Number(s.slots), listed: Number(s.listed), ghosts: Number(s.ghosts), eligible: Number(eligible) };
    log(`  class ${c}: ${s.listed} listed in ${s.slots} slots${agg ? `, ${eligible} eligible at the fee ceiling` : ""}` +
      (Number(s.slots) > Number(maxScan) ? "   LONGER THAN maxScan (tidy-classes.js)" : ""));
  }
  return out;
}

async function main() {
  console.log(`network ${hre.network.name}`);
  await monitor(await V2.connect(hre));
}

module.exports = { monitor };
if (require.main === module) main().then(() => process.exit(0)).catch((e) => { console.error(e.shortMessage || e.message || e); process.exit(1); });
