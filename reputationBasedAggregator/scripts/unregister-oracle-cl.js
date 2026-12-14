#!/usr/bin/env node
/*  scripts/unregister-oracle-cl.js
    unregister-oracle.js with command-line flags: requestExit, then (after the unbonding period,
    2 days by default) completeExit, for the arbiters named. For each it sends whichever is due, so
    run it once, then again after the unbonding period. The caller must be the operator's owner()
    or the keeper's owner. Reports only, unless --send.

      HARDHAT_NETWORK=base_sepolia node scripts/unregister-oracle-cl.js \
          --aggregator 0x… --oracle 0x… --jobids 38f19572c51041baa5f2dea284614590 --send
      HARDHAT_NETWORK=base_sepolia node scripts/unregister-oracle-cl.js --aggregator 0x… --class 4040

      -a, --aggregator   ReputationAggregator address (default: AGGREGATOR_ADDRESS, else the record)
      -o, --oracle       the operator contract (with --jobids, or to narrow --class)
      -j, --jobids       Chainlink job ids of that operator
      -k, --keys         the arbiters' keeper keys instead
      -c, --class        every registered arbiter of this class (of --oracle only, if given)
      --send             send the transactions (default: report only)
      --from-block       where the scan for registrations starts (with --class)
*/
require("dotenv").config();
const hre = require("hardhat");
const yargs = require("yargs/yargs");
const { hideBin } = require("yargs/helpers");
const V2 = require("./lib/v2-ops");
const { unregisterArbiters, resolveKeys } = require("./unregister-oracle");

async function main() {
  const { ethers } = hre;
  const argv = yargs(hideBin(process.argv))
    .option("aggregator", { alias: "a", type: "string", desc: "ReputationAggregator address" })
    .option("oracle", { alias: "o", type: "string", desc: "the operator contract" })
    .option("jobids", { alias: "j", type: "array", string: true, default: [], desc: "Chainlink job ids" })
    .option("keys", { alias: "k", type: "array", string: true, default: [], desc: "keeper keys" })
    .option("class", { alias: "c", type: "string", desc: "every registered arbiter of this class" })
    .option("send", { type: "boolean", default: false, desc: "send the transactions" })
    .option("from-block", { type: "number", desc: "first block of the scan for registrations" })
    .strict().argv;
  const [signer] = await ethers.getSigners();
  if (!signer) throw new Error("No signer: set PRIVATE_KEY");
  const env = { ...process.env, ...(argv["from-block"] != null ? { FROM_BLOCK: String(argv["from-block"]) } : {}) };
  const ctx = await V2.connect(hre, { signer, aggregator: argv.aggregator, env });
  const keys = await resolveKeys(ctx, { keys: argv.keys, oracle: argv.oracle, jobIds: argv.jobids, cls: argv.class });
  console.log(`network ${hre.network.name}, keeper ${await ctx.keeper.getAddress()}, caller ${signer.address}`);
  await unregisterArbiters(ctx, { keys, send: argv.send });
}

main().then(() => process.exit(0)).catch((e) => { console.error(e.shortMessage || e.message || e); process.exit(1); });
