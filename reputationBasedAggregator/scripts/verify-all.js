#!/usr/bin/env node
/*  scripts/verify-all.js
    Verify every contract of a v2 deployment on the block explorer, from the hardhat-deploy
    records: AggregatorLib, ScoringLib, ReputationAggregator (with its two linked libraries),
    ReputationKeeper, the keeper's lens (ReputationKeeperLens, created by the keeper's constructor)
    and JuryBeacons. The deploy scripts already verify what they deploy; this is for a deployment
    whose verification failed or was skipped (no API key at the time).

      npx hardhat run scripts/verify-all.js --network base_sepolia        (or ./verify.sh)

    Needs ETHERSCAN_API_KEY or BASESCAN_API_KEY.
*/
require("dotenv").config();
const hre = require("hardhat");
const { verifyContract } = require("../deploy/helpers");

/** What to verify, from the deployment records: [{ name, address, args, fqn, libraries }]. */
async function plan(deployments, readLens) {
  const out = [];
  const missing = [];
  const get = async (name) => {
    const d = await deployments.getOrNull(name);
    if (!d) missing.push(name);
    return d;
  };
  const libs = {};
  for (const name of ["AggregatorLib", "ScoringLib"]) {
    const d = await get(name);
    if (!d) continue;
    libs[`contracts/${name}.sol:${name}`] = d.address;
    out.push({ name, address: d.address, args: [], fqn: `contracts/${name}.sol:${name}` });
  }
  const agg = await get("ReputationAggregator");
  if (agg) out.push({ name: "ReputationAggregator", address: agg.address, args: agg.args || [], fqn: "contracts/ReputationAggregator.sol:ReputationAggregator", libraries: libs });
  const keeper = await get("ReputationKeeper");
  if (keeper) {
    out.push({ name: "ReputationKeeper", address: keeper.address, args: keeper.args || [], fqn: "contracts/ReputationKeeper.sol:ReputationKeeper" });
    out.push({ name: "ReputationKeeperLens", address: await readLens(keeper), args: [], fqn: "contracts/ReputationKeeperLens.sol:ReputationKeeperLens" });
  }
  const beacons = await get("JuryBeacons");
  if (beacons) out.push({ name: "JuryBeacons", address: beacons.address, args: beacons.args || [], fqn: "contracts/JuryBeacons.sol:JuryBeacons" });
  // optional: a deployment from before the guide has none, and nothing depends on it
  const guide = await deployments.getOrNull("RoundGuide");
  if (guide) out.push({ name: "RoundGuide", address: guide.address, args: [], fqn: "contracts/RoundGuide.sol:RoundGuide" });
  return { contracts: out, missing };
}

async function main() {
  const { deployments, ethers, network } = hre;
  const readLens = (k) => new ethers.Contract(k.address, ["function lens() view returns (address)"], ethers.provider).lens();
  const { contracts, missing } = await plan(deployments, readLens);
  for (const m of missing) console.log(`No deployment record for ${m} on ${network.name}: skipped`);
  if (!process.env.ETHERSCAN_API_KEY && !process.env.BASESCAN_API_KEY) {
    for (const c of contracts) console.log(`${c.name.padEnd(22)} ${c.address}`);
    throw new Error("Set ETHERSCAN_API_KEY or BASESCAN_API_KEY to verify");
  }
  for (const c of contracts) {
    console.log(`\n${c.name} at ${c.address}`);
    await verifyContract(c.address, c.args, c.fqn, c.libraries);
  }
}

module.exports = { plan };
if (require.main === module) main().then(() => process.exit(0)).catch((e) => { console.error(e.shortMessage || e.message || e); process.exit(1); });
