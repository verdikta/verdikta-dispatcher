// A requester may exclude classes (owner decision 2026-12-05): its rounds draw only arbiters of the
// requested class that are not also registered in an excluded class. With a returning key starting
// anew (keeper.rules.test.js), scores raised in a class of one's own cannot be carried out of it, so
// excluding that class leaves out every key that raised its scores there.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const H = require("./helpers");
const { RoundDriver } = require("./round");

describe("ReputationAggregator: excluded classes", function () {
  this.timeout(600_000);
  const FARM = 555n;
  let core, agg, keeper, clean, farm, requester, other;

  before(async () => {
    core = await H.deployCore();
    ({ agg, keeper } = core);
    [, requester, other] = await ethers.getSigners();
    clean = await H.registerArbiters(core, 10);
    // four more arbiters, each in class 1 and in the class to be excluded
    const signers = await ethers.getSigners();
    const OpF = await ethers.getContractFactory("TestOperator");
    farm = [];
    for (let i = 0; i < 4; i++) {
      const node = signers[10 + i];
      const op = await OpF.deploy(await core.link.getAddress(), ethers.Wallet.createRandom().address, node.address);
      await op.setGate(await keeper.getAddress());
      const jobId = ethers.zeroPadValue(ethers.toBeHex(100 + i), 32);
      const ch = H.makeChain();
      await keeper.registerArbiter(await op.getAddress(), jobId, H.FEE, [1, FARM], ch.head);
      farm.push({ op, opAddr: await op.getAddress(), jobId, key: await keeper.keyOf(await op.getAddress(), jobId), node, ch });
    }
    await keeper.setSelection(60, 400, 0);
    await H.installHistory();
  });

  const juryKeys = (r) => Object.values(r.slots).map((s) => s.arb.key);
  const driver = (K) => new RoundDriver(core, [...clean, ...farm], requester, { jury: H.jury(K, K - 1, 4, 3, 900) });

  it("setExcludedClasses: none to four class ids, none of them 0; an empty list clears", async () => {
    await expect(agg.connect(requester).setExcludedClasses([1, 2, 3, 4, 5])).to.be.revertedWithCustomError(agg, "BadInput");
    await expect(agg.connect(requester).setExcludedClasses([555, 0])).to.be.revertedWithCustomError(agg, "BadInput");
    await expect(agg.connect(requester).setExcludedClasses([555, 777]))
      .to.emit(agg, "ExcludedClassesSet").withArgs(requester.address, [555n, 777n]);
    expect(await agg.excludedOf(requester.address)).to.equal((555n << 64n) | 777n);
    expect(await agg.excludedOf(other.address)).to.equal(0n);               // each requester's own
    await agg.connect(requester).setExcludedClasses([]);
    expect(await agg.excludedOf(requester.address)).to.equal(0n);
  });

  it("without an exclusion a jury of all 14 seats holds the four arbiters of the other class", async () => {
    const r = await driver(14).request();
    expect(await agg.excludedClasses(r.aggId)).to.equal(0n);
    const keys = new Set(juryKeys(r));
    expect(keys.size).to.equal(14);
    for (const f of farm) expect(keys.has(f.key)).to.equal(true);
  });

  it("with the class excluded no round draws them, and the round keeps the list it was requested with", async () => {
    await agg.connect(requester).setExcludedClasses([FARM]);
    const drv = driver(10);
    const farmKeys = new Set(farm.map((f) => f.key));
    for (let i = 0; i < 3; i++) {
      const r = await drv.requestOnly();
      expect(await agg.excludedClasses(r.aggId)).to.equal(FARM);
      if (i === 0) await agg.connect(requester).setExcludedClasses([]);       // after the request: no effect on it
      if (i === 0) await agg.connect(requester).setExcludedClasses([FARM]);
      await drv.draw(r);
      const keys = juryKeys(r);
      expect(new Set(keys).size).to.equal(10);                                // the ten others, no repeats
      for (const k of keys) expect(farmKeys.has(k)).to.equal(false);
    }
    // a change made between the request and the draw does not reach the round
    const r = await drv.requestOnly();
    await agg.connect(requester).setExcludedClasses([]);
    await drv.draw(r);
    for (const k of juryKeys(r)) expect(farmKeys.has(k)).to.equal(false);
    // and another requester's rounds are untouched by this requester's list
    await agg.connect(requester).setExcludedClasses([FARM]);
    const theirs = await new RoundDriver(core, [...clean, ...farm], other, { jury: H.jury(14, 13, 4, 3, 900) }).request();
    expect(juryKeys(theirs).some((k) => farmKeys.has(k))).to.equal(true);
  });

  it("a round whose exclusion leaves fewer arbiters than K fills its seats from those left; none left fails the draw", async () => {
    await agg.connect(requester).setExcludedClasses([FARM]);
    const r = await driver(14).request();                                     // 10 left for 14 seats
    const farmKeys = new Set(farm.map((f) => f.key));
    const keys = juryKeys(r);
    expect(keys.length).to.equal(14);
    expect(new Set(keys).size).to.equal(10);
    for (const k of keys) expect(farmKeys.has(k)).to.equal(false);
    await agg.connect(requester).setExcludedClasses([1]);                     // the requested class itself
    const drv = driver(6);
    const none = await drv.requestOnly();
    await drv.draw(none);
    expect((await agg.getRoundInfo(none.aggId)).phase).to.equal(8n);          // PH_FAILED, refunded as any failed draw
    await agg.connect(requester).setExcludedClasses([]);
  });
});
