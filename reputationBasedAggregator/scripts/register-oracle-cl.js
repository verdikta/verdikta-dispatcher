#!/usr/bin/env node
/*  scripts/register-oracle-cl.js
    register-oracle.js with command-line flags: registerArbiter(oracle, jobId, fee, classes,
    chainHead) at the v2 keeper, once per job id. The keeper pulls stakeRequirement() wVDKA per
    arbiter from the caller, who must be the operator's owner() or the keeper's owner.

    This script holds no hash chain: without --heads it registers each arbiter with a head of 0, so
    it starts frozen until its node's health job answers. A node normally registers itself with the
    arbiter repository's installer/util/register-oracle.sh, which creates and keeps the chains.

      HARDHAT_NETWORK=base_sepolia node scripts/register-oracle-cl.js \
          --aggregator 0x… --oracle 0x… \
          --jobids 38f19572c51041baa5f2dea284614590 39515f75ac2947beb7f2eeae4d8eaf3e \
          --classes 128 717 --fee 0.00002

      -a, --aggregator   ReputationAggregator address (default: AGGREGATOR_ADDRESS, else the record)
      -o, --oracle       the operator contract
      -j, --jobids       Chainlink job ids (32 hex characters each, dashes allowed)
      -c, --classes      1 to 5 classes
      -f, --fee          per-arbiter fee in ETH (default 0.00002)
      --heads            chain heads, one bytes32 per job id (default: 0 for each)
      -l, --link         accepted and ignored: v2 registration does not involve LINK
*/
require("dotenv").config();
const hre = require("hardhat");
const yargs = require("yargs/yargs");
const { hideBin } = require("yargs/helpers");
const V2 = require("./lib/v2-ops");
const { registerArbiters } = require("./register-oracle");

async function main() {
  const { ethers } = hre;
  const argv = yargs(hideBin(process.argv))
    .option("aggregator", { alias: "a", type: "string", desc: "ReputationAggregator address" })
    .option("oracle", { alias: "o", type: "string", demandOption: true, desc: "the operator contract" })
    .option("jobids", { alias: "j", type: "array", string: true, demandOption: true, desc: "Chainlink job ids" })
    .option("classes", { alias: "c", type: "array", string: true, demandOption: true, desc: "1 to 5 classes" })
    .option("fee", { alias: "f", type: "string", default: "0.00002", desc: "per-arbiter fee in ETH" })
    .option("heads", { type: "array", string: true, default: [], desc: "chain heads, one per job id" })
    .option("link", { alias: "l", type: "string", desc: "ignored (v1 flag)" })
    .strict().argv;
  const [signer] = await ethers.getSigners();
  if (!signer) throw new Error("No signer: set PRIVATE_KEY");
  const ctx = await V2.connect(hre, { signer, aggregator: argv.aggregator });
  console.log(`network ${hre.network.name}, keeper ${await ctx.keeper.getAddress()}, caller ${signer.address}`);
  await registerArbiters(ctx, {
    oracle: argv.oracle, jobIds: argv.jobids, classes: argv.classes.map((c) => BigInt(c)),
    fee: ethers.parseEther(argv.fee), heads: argv.heads,
  });
}

main().then(() => process.exit(0)).catch((e) => { console.error(e.shortMessage || e.message || e); process.exit(1); });
