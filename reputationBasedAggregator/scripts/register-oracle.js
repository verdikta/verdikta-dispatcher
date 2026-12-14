#!/usr/bin/env node
/*  scripts/register-oracle.js
    Register arbiters with the v2 ReputationKeeper: registerArbiter(oracle, jobId, fee, classes,
    chainHead), once per job id. The keeper pulls stakeRequirement() wVDKA per arbiter from the
    caller, who must be the operator's owner() or the keeper's owner.

    An arbiter's node normally registers itself, with the arbiter repository's
    installer/util/register-oracle.sh: that script also creates each job's hash chain and keeps it
    for the node's health job. This script holds no chain, so by default it registers with a head
    of 0: the arbiter starts frozen, and its node's health job sets the chain with its first answer.
    Pass CHAIN_HEADS (one per job id) to register heads the node already holds.

    The operator must also list this keeper (ArbiterOperator.addReputationKeeper), or every request
    to it is refused.

      ORACLE_ADDR=0x… JOB_IDS=<id>,<id> npx hardhat run scripts/register-oracle.js --network base_sepolia

      ORACLE_ADDR   the operator contract
      JOB_IDS       Chainlink job ids, comma-separated (32 hex characters each, dashes allowed)
      CLASSES       comma-separated, at most 5 (default 128)
      FEE           per-arbiter fee in ETH (default 0.00002); at most the aggregator's maxOracleFee
      CHAIN_HEADS   optional, comma-separated bytes32, one per job id
      KEEPER_ADDRESS / AGGREGATOR_ADDRESS override the deployment record
*/
require("dotenv").config();
const hre = require("hardhat");
const V2 = require("./lib/v2-ops");

const ERC20 = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
];

async function registerArbiters({ agg, keeper }, { oracle, jobIds, classes = [128], fee, heads = [], log = console.log }) {
  const { ethers } = hre;
  const signer = keeper.runner;
  const me = await signer.getAddress();
  if (!ethers.isAddress(oracle)) throw new Error(`ORACLE_ADDR is not an address: ${oracle}`);
  if ((await signer.provider.getCode(oracle)) === "0x") throw new Error(`No contract at operator ${oracle}`);
  if (!jobIds.length) throw new Error("No job ids: set JOB_IDS");
  if (classes.length === 0 || classes.length > 5) throw new Error("An arbiter registers for 1 to 5 classes");
  if (heads.length && heads.length !== jobIds.length) throw new Error("CHAIN_HEADS needs one head per job id");
  if (fee <= 0n || fee >= 1n << 64n) throw new Error("FEE must be above 0 and fit 64 bits of wei");
  if (agg) {
    const ceiling = await agg.maxOracleFee();
    if (fee > ceiling) throw new Error(`FEE ${ethers.formatEther(fee)} is above the aggregator's maxOracleFee ${ethers.formatEther(ceiling)}: the arbiter would never be selected`);
  }
  const opOwner = await new ethers.Contract(oracle, ["function owner() view returns (address)"], signer).owner();
  const keeperOwner = await keeper.owner();
  if (me.toLowerCase() !== opOwner.toLowerCase() && me.toLowerCase() !== keeperOwner.toLowerCase()) {
    throw new Error(`${me} is neither the operator's owner (${opOwner}) nor the keeper's owner (${keeperOwner})`);
  }

  const todo = [];
  for (let i = 0; i < jobIds.length; i++) {
    const jobId = V2.toJobId(ethers, jobIds[i]);
    const key = await keeper.keyOf(oracle, jobId);
    if (Number((await keeper.getArbiter(key)).flags) & 1) {
      log(`job ${jobIds[i]}: already registered (${key}); skipped`);
      continue;
    }
    todo.push({ text: jobIds[i], jobId, key, head: heads[i] || ethers.ZeroHash });
  }
  if (!todo.length) return [];

  const stake = await keeper.stakeRequirement();
  const total = stake * BigInt(todo.length);
  const token = new ethers.Contract(await keeper.verdiktaToken(), ERC20, signer);
  const keeperAddr = await keeper.getAddress();
  const balance = await token.balanceOf(me);
  if (balance < total) throw new Error(`Needs ${ethers.formatEther(total)} wVDKA (${ethers.formatEther(stake)} per arbiter); ${me} holds ${ethers.formatEther(balance)}`);
  if ((await token.allowance(me, keeperAddr)) < total) {
    log(`approving ${ethers.formatEther(total)} wVDKA for the keeper`);
    await V2.send(token, "approve", [keeperAddr, total]);
  }
  for (const t of todo) {
    const { receipt: r } = await V2.send(keeper, "registerArbiter", [oracle, t.jobId, fee, classes, t.head]);
    log(`job ${t.text}: registered as ${t.key} (${r.hash})` +
      (t.head === ethers.ZeroHash ? "; head 0, frozen until the node's health job answers" : ""));
  }
  return todo;
}

async function main() {
  const { ethers } = hre;
  const [signer] = await ethers.getSigners();
  if (!signer) throw new Error("No signer: set PRIVATE_KEY");
  const ctx = await V2.connect(hre, { signer });
  const list = (s) => (s || "").split(",").map((x) => x.trim()).filter(Boolean);
  console.log(`network ${hre.network.name}, keeper ${await ctx.keeper.getAddress()}, caller ${signer.address}`);
  await registerArbiters(ctx, {
    oracle: process.env.ORACLE_ADDR,
    jobIds: list(process.env.JOB_IDS),
    classes: list(process.env.CLASSES || "128").map((c) => BigInt(c)),
    fee: ethers.parseEther(process.env.FEE || "0.00002"),
    heads: list(process.env.CHAIN_HEADS),
  });
}

module.exports = { registerArbiters };
if (require.main === module) main().then(() => process.exit(0)).catch((e) => { console.error(e.shortMessage || e.message || e); process.exit(1); });
