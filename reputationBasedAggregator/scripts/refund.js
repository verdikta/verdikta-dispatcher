#!/usr/bin/env node
/*  scripts/refund.js
    Withdraw the caller's ETH credit from the v2 aggregator; with AGG_ID, first settle that round.

    1. AGG_ID (a round number or its bytes32 id): settle(aggId) if it is due, that is, the round was
       drawn, has not settled and is past its deadline. Settling a failed round credits what the
       requester is owed (to the requester, whoever calls). A round that was never drawn cannot be
       settled; an undrawn round can only be cancelled a day after its request, to the arbiter pool.
    2. withdrawEth(): the caller's whole ethOwed balance (refunds, draw rewards, fees) to the caller.

      npx hardhat run scripts/refund.js --network base_sepolia              (or ./refund.sh)
      AGG_ID=12 npx hardhat run scripts/refund.js --network base_sepolia    (or ./refund.sh 12)

    AGGREGATOR_ADDRESS overrides the deployment record.
*/
require("dotenv").config();
const hre = require("hardhat");
const V2 = require("./lib/v2-ops");

async function refund({ agg, provider }, { aggId, log = console.log } = {}) {
  const { ethers } = hre;
  const me = await agg.runner.getAddress();
  let settled = false;
  if (aggId) {
    const id = V2.toAggId(ethers, aggId);
    const info = await agg.getRoundInfo(id);
    const phase = Number(info.phase);
    const now = (await provider.getBlock("latest")).timestamp;
    if (phase === 0) log(`Round ${BigInt(id)} does not exist.`);
    else if (phase >= V2.PH.SETTLED) log(`Round ${BigInt(id)} is already ${V2.phaseName(phase)}; nothing to settle.`);
    else if (phase < V2.PH.COMMIT) log(`Round ${BigInt(id)} is ${V2.phaseName(phase)}: it has no deadline until it is drawn (send drawJury).`);
    else if (BigInt(now) <= info.deadline) log(`Round ${BigInt(id)} is not due: ${info.deadline - BigInt(now)} s to its deadline.`);
    else {
      const { receipt: r } = await V2.send(agg, "settle", [id]);
      settled = true;
      log(`settle: ${r.hash}; the round is now ${V2.phaseName((await agg.getRoundInfo(id)).phase)}`);
    }
  }
  let owed = await agg.ethOwed(me);
  // a load-balanced RPC can still answer from before the settle
  for (let i = 0; settled && owed === 0n && i < 5; i++) {
    await V2.sleep(2500);
    owed = await agg.ethOwed(me);
  }
  log(`credit of ${me}: ${ethers.formatEther(owed)} ETH`);
  if (owed === 0n) {
    log("Nothing to withdraw.");
    return { settled, withdrawn: 0n };
  }
  const { receipt: r } = await V2.send(agg, "withdrawEth");
  log(`withdrawEth: ${r.hash}`);
  return { settled, withdrawn: owed };
}

async function main() {
  const [signer] = await hre.ethers.getSigners();
  if (!signer) throw new Error("No signer: set PRIVATE_KEY");
  const ctx = await V2.connect(hre, { signer });
  if (!ctx.agg) throw new Error("No aggregator: set AGGREGATOR_ADDRESS");
  console.log(`network ${hre.network.name}, aggregator ${await ctx.agg.getAddress()}, caller ${signer.address}`);
  await refund(ctx, { aggId: process.env.AGG_ID });
}

module.exports = { refund };
if (require.main === module) main().then(() => process.exit(0)).catch((e) => { console.error(e.shortMessage || e.message || e); process.exit(1); });
