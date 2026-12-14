#!/usr/bin/env node
/*  scripts/monitor-contracts-cl.js
    monitor-contracts.js with command-line flags: the state of a v2 deployment (the aggregator's,
    keeper's and JuryBeacons' parameters, their wiring, the arbiters by status, each class's list).
    Read-only; needs no key.

      HARDHAT_NETWORK=base_sepolia node scripts/monitor-contracts-cl.js --aggregator 0x…

      -a, --aggregator   ReputationAggregator address (default: AGGREGATOR_ADDRESS, else the
                         deployment record of the network)
      --from-block       where the scan for registrations starts (default: the keeper's
                         deployment block if it is recorded, else 0)
*/
require("dotenv").config();
const hre = require("hardhat");
const yargs = require("yargs/yargs");
const { hideBin } = require("yargs/helpers");
const V2 = require("./lib/v2-ops");
const { monitor } = require("./monitor-contracts");

async function main() {
  const argv = yargs(hideBin(process.argv))
    .option("aggregator", { alias: "a", type: "string", desc: "ReputationAggregator address" })
    .option("from-block", { type: "number", desc: "first block of the scan for registrations" })
    .strict().argv;
  const env = { ...process.env, ...(argv["from-block"] != null ? { FROM_BLOCK: String(argv["from-block"]) } : {}) };
  const ctx = await V2.connect(hre, { aggregator: argv.aggregator, env });
  console.log(`network ${hre.network.name}`);
  await monitor(ctx);
}

main().then(() => process.exit(0)).catch((e) => { console.error(e.shortMessage || e.message || e); process.exit(1); });
