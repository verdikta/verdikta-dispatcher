#!/usr/bin/env node
/*  scripts/unregister-oracle.js
    Take arbiters out of the v2 ReputationKeeper. Leaving takes two transactions, the unbonding
    period apart (2 days by default, never less):
      requestExit(key)    the arbiter is no longer selected; blocks and bans still apply
      completeExit(key)   after exitAt: the remaining stake goes back to the operator's owner
    For each arbiter the script sends whichever is due, so run it once, then again after the
    unbonding period. The caller must be the operator's owner() or the keeper's owner. An arbiter
    that returns later registers again and starts anew (starting scores, no offenses).

    Without SEND=1 it only reports what it would do.

      ORACLE_ADDR=0x… JOB_IDS=<id>,<id> SEND=1 npx hardhat run scripts/unregister-oracle.js --network base_sepolia

      ORACLE_ADDR + JOB_IDS   the arbiters (job ids as for register-oracle.js), or
      KEYS                    their keeper keys, comma-separated, or
      CLASS                   every registered arbiter of this class (with ORACLE_ADDR: only that
                              operator's). An arbiter the caller may not remove is reported and skipped
      KEEPER_ADDRESS / AGGREGATOR_ADDRESS override the deployment record
*/
require("dotenv").config();
const hre = require("hardhat");
const V2 = require("./lib/v2-ops");

/** The keys named by `keys`, by `oracle` + `jobIds`, or by `cls` (every registered arbiter of the class). */
async function resolveKeys(ctx, { keys = [], oracle, jobIds = [], cls } = {}) {
  const { ethers } = hre;
  const { keeper, provider } = ctx;
  if (keys.length) return keys;
  if (oracle && !ethers.isAddress(oracle)) throw new Error(`Not an address: ${oracle}`);
  if (cls != null && cls !== "") {
    const out = [];
    for (const e of await V2.arbiterKeys(keeper, provider, ctx.fromBlock)) {
      if (oracle && e.oracle.toLowerCase() !== oracle.toLowerCase()) continue;
      if (!(Number((await keeper.getArbiter(e.key)).flags) & 1)) continue;
      if ((await keeper.arbiterClasses(e.key)).map(String).includes(String(cls))) out.push(e.key);
    }
    if (!out.length) throw new Error(`No registered arbiter of class ${cls}${oracle ? ` at operator ${oracle}` : ""}`);
    return out;
  }
  if (!oracle) throw new Error("Name the arbiters: keys, an operator with job ids, or a class");
  const out = [];
  for (const j of jobIds) out.push(await keeper.keyOf(oracle, V2.toJobId(ethers, j)));
  if (!out.length) throw new Error("No arbiters named: give job ids, keys or a class");
  return out;
}

async function unregisterArbiters({ keeper, provider }, { keys, send = false, log = console.log }) {
  const { ethers } = hre;
  const done = [];
  for (const key of keys) {
    const a = await keeper.getArbiter(key);
    const f = Number(a.flags);
    const now = BigInt((await provider.getBlock("latest")).timestamp);
    let action = null;
    if (!(f & 1)) log(`${key}: not registered${f & 4 ? " (banned: its record stays)" : ""}`);
    else if (!(f & 8)) action = "requestExit";
    else if (now >= a.exitAt) action = "completeExit";
    else log(`${key}: exiting; completeExit is allowed in ${a.exitAt - now} s (${new Date(Number(a.exitAt) * 1000).toISOString()})`);
    if (!action) { done.push({ key, action: null }); continue; }
    if (!send) {
      log(`${key}: would send ${action}${action === "completeExit" ? ` (stake ${ethers.formatEther(a.stake)} wVDKA returns to the operator's owner)` : ""}`);
      done.push({ key, action, sent: false });
      continue;
    }
    let r;
    try {
      // simulated first: a refusal (not this caller's arbiter) must not stop the rest of the list
      await keeper[action].staticCall(key);
      ({ receipt: r } = await V2.send(keeper, action, [key]));
    } catch (e) {
      let why = e.shortMessage || e.message || String(e);
      try { why = keeper.interface.parseError(e.data ?? e.error?.data).name; } catch { /* not a custom error */ }
      log(`${key}: ${action} refused: ${why}`);
      done.push({ key, action, sent: false, refused: why });
      continue;
    }
    if (action === "requestExit") {
      const exitAt = (await keeper.getArbiter(key)).exitAt;
      log(`${key}: requestExit ${r.hash}; run again after ${new Date(Number(exitAt) * 1000).toISOString()} to complete`);
    } else log(`${key}: completeExit ${r.hash}; ${ethers.formatEther(a.stake)} wVDKA returned`);
    done.push({ key, action, sent: true });
  }
  if (!send && done.some((d) => d.action)) log("Nothing was sent: set SEND=1 (or pass --send to the -cl script) to send.");
  return done;
}

async function main() {
  const { ethers } = hre;
  const [signer] = await ethers.getSigners();
  if (!signer) throw new Error("No signer: set PRIVATE_KEY");
  const ctx = await V2.connect(hre, { signer });
  const list = (s) => (s || "").split(",").map((x) => x.trim()).filter(Boolean);
  const keys = await resolveKeys(ctx, {
    keys: list(process.env.KEYS), oracle: process.env.ORACLE_ADDR, jobIds: list(process.env.JOB_IDS), cls: process.env.CLASS,
  });
  console.log(`network ${hre.network.name}, keeper ${await ctx.keeper.getAddress()}, caller ${signer.address}`);
  await unregisterArbiters(ctx, { keys, send: process.env.SEND === "1" });
}

module.exports = { unregisterArbiters, resolveKeys };
if (require.main === module) main().then(() => process.exit(0)).catch((e) => { console.error(e.shortMessage || e.message || e); process.exit(1); });
