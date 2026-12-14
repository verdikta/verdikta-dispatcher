#!/usr/bin/env node
/*  scripts/oracle-poller.js
    Every arbiter of a v2 ReputationKeeper: operator, job id, classes, status, scores, fee, stake
    and its health call. Read-only; needs no key.

      npx hardhat run scripts/oracle-poller.js --network base_sepolia         (or ./oracle-poller.sh)

    Status is one of: active, frozen (an unanswered health call: left out of selection until it
    answers), frozen (resync), paused, blocked (until the time shown), understaked, exiting,
    banned, removed.

      ORACLE_ADDR  only this operator's arbiters
      CLASS        only arbiters of this class
      ALL=1        also list arbiters that have left
      AGGREGATOR_ADDRESS / KEEPER_ADDRESS override the deployment record; FROM_BLOCK starts the scan
*/
require("dotenv").config();
const hre = require("hardhat");
const V2 = require("./lib/v2-ops");

async function poll(ctx, { oracle, cls, all = false, log = console.log } = {}) {
  const { ethers } = hre;
  const { keeper, provider } = ctx;
  const now = (await provider.getBlock("latest")).timestamp;
  const ago = (t) => (t ? `${now - t} s ago` : "never");
  let entries = await V2.arbiterKeys(keeper, provider, ctx.fromBlock);
  if (oracle) entries = entries.filter((e) => e.oracle.toLowerCase() === oracle.toLowerCase());
  const arbiters = [];
  for (const e of entries) {
    const a = await V2.readArbiter(keeper, e, now);
    if (!all && a.status === "removed") continue;
    if (cls != null && !a.classes.includes(String(cls))) continue;
    arbiters.push(a);
  }
  if (!arbiters.length) log("No arbiters found.");
  for (const a of arbiters) {
    log(`${a.key}`);
    log(`  operator ${a.oracle}, job ${V2.jobIdText(ethers, a.jobId)}, classes ${a.classes.join(", ") || "-"}`);
    log(`  ${a.status.toUpperCase()}${a.status === "blocked" ? ` until ${new Date(a.blockedUntil * 1000).toISOString()}` : ""}` +
      `${a.status === "exiting" ? `, exit allowed from ${new Date(a.exitAt * 1000).toISOString()}` : ""}` +
      `${a.listed ? "" : " (not on its class lists)"}; quality ${a.quality}, timeliness ${a.timeliness}, offenses ${a.offenses}`);
    log(`  fee ${ethers.formatEther(a.fee)} ETH, stake ${ethers.formatEther(a.stake)} wVDKA`);
    log(`  health: ${a.callPending ? `CALL PENDING, sent ${ago(a.callSentAt)}` : `no call pending; last sent ${ago(a.callSentAt)}`}, last answered ${ago(a.callAnsweredAt)}` +
      (a.head === ethers.ZeroHash ? "; no chain head yet" : ""));
  }
  const by = {};
  for (const a of arbiters) by[a.status] = (by[a.status] || 0) + 1;
  if (arbiters.length) log(`\n${arbiters.length} arbiter(s): ${Object.entries(by).map(([s, n]) => `${n} ${s}`).join(", ")}`);
  return arbiters;
}

async function main() {
  const ctx = await V2.connect(hre);
  console.log(`network ${hre.network.name}, keeper ${await ctx.keeper.getAddress()}\n`);
  await poll(ctx, { oracle: process.env.ORACLE_ADDR, cls: process.env.CLASS, all: process.env.ALL === "1" });
}

module.exports = { poll };
if (require.main === module) main().then(() => process.exit(0)).catch((e) => { console.error(e.shortMessage || e.message || e); process.exit(1); });
