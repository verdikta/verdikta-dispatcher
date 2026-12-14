#!/usr/bin/env node
/*  scripts/oracle-poller-cl.js
    oracle-poller.js with command-line flags: every arbiter of the keeper behind a v2 aggregator,
    with its status, scores, fee, stake and health call. Read-only; needs no key.

      HARDHAT_NETWORK=base_sepolia node scripts/oracle-poller-cl.js --aggregator 0x… [--class 128]

      -a, --aggregator   ReputationAggregator address (default: AGGREGATOR_ADDRESS, else the
                         deployment record of the network)
      -c, --class        only arbiters of this class
      -o, --oracle       only this operator's arbiters
      --all              also list arbiters that have left
      --from-block       where the scan for registrations starts
*/
require("dotenv").config();
const hre = require("hardhat");
const yargs = require("yargs/yargs");
const { hideBin } = require("yargs/helpers");
const V2 = require("./lib/v2-ops");
const { poll } = require("./oracle-poller");

async function main() {
  const argv = yargs(hideBin(process.argv))
    .option("aggregator", { alias: "a", type: "string", desc: "ReputationAggregator address" })
    .option("class", { alias: "c", type: "string", desc: "only arbiters of this class" })
    .option("oracle", { alias: "o", type: "string", desc: "only this operator's arbiters" })
    .option("all", { type: "boolean", default: false, desc: "also list arbiters that have left" })
    .option("from-block", { type: "number", desc: "first block of the scan for registrations" })
    .strict().argv;
  const env = { ...process.env, ...(argv["from-block"] != null ? { FROM_BLOCK: String(argv["from-block"]) } : {}) };
  const ctx = await V2.connect(hre, { aggregator: argv.aggregator, env });
  console.log(`network ${hre.network.name}, keeper ${await ctx.keeper.getAddress()}\n`);
  await poll(ctx, { oracle: argv.oracle, cls: argv.class, all: argv.all });
}

main().then(() => process.exit(0)).catch((e) => { console.error(e.shortMessage || e.message || e); process.exit(1); });
