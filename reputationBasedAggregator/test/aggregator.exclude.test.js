// A requester may exclude classes (owner decision 2026-12-05): its rounds draw only arbiters of the
// requested class that are not also registered in an excluded class. With a returning key starting
// anew (keeper.rules.test.js), scores raised in a class of one's own cannot be carried out of it, so
// excluding that class leaves out every key that raised its scores there.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const H = require("./helpers");
const { RoundDriver } = require("./round");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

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

  it("setExcludedClasses: none to three class ids, none of them 0; an empty list clears", async () => {
    await expect(agg.connect(requester).setExcludedClasses([1, 2, 3, 4])).to.be.revertedWithCustomError(agg, "BadInput");
    await agg.connect(requester).setExcludedClasses([1, 2, 3]);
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

// The exclusion check reads one word of class tags per arbiter (classTags, written at registration):
// TODO, next iteration, item 5. These hold it to the class lists it stands for.
describe("ReputationAggregator: excluded classes, the tag word", function () {
  this.timeout(600_000);
  const X = 555n, Y = 777n;
  let core, agg, keeper, requester, all, inX, outside;

  // every arbiter that is not excluded holds a seat when K is at least the pool (a thin pool repeats)
  const drawn = async (excluded, arbs = all) => {
    await agg.connect(requester).setExcludedClasses(excluded);
    const drv = new RoundDriver(core, arbs, requester, { jury: H.jury(20, 19, 4, 3, 900) });
    const r = await drv.request();
    await drv.answerAll(r);                               // nobody is left with a call open (a freeze)
    return new Set(Object.values(r.slots).map((s) => s.arb.key));
  };
  const keysOf = (arbs) => new Set(arbs.map((a) => a.key));

  before(async () => {
    core = await H.deployCore();
    ({ agg, keeper } = core);
    requester = (await ethers.getSigners())[1];
    const filler = (i, j) => 10_000 + i * 10 + j;
    // five arbiters of five classes each, class X in each of the five positions and class 1 in the next
    inX = await H.registerArbiters(core, 5, { classes: (i) => {
      const cs = [0, 1, 2, 3, 4].map((j) => filler(i, j));
      cs[i] = X; cs[(i + 1) % 5] = 1;
      return cs;
    } });
    // one that names its classes twice: its list is [9, 1, X], so X is its third class
    const twice = await H.registerArbiters(core, 1, { classes: () => [9, 9, 1, X, X], firstJob: 20 });
    inX.push(...twice);
    // outside X: five classes that are none of the excluded ones, a single class, and one in class Y
    outside = [
      ...await H.registerArbiters(core, 4, { classes: (i) => [1, ...[1, 2, 3, 4].map((j) => filler(50 + i, j))], firstJob: 30 }),
      ...await H.registerArbiters(core, 3, { firstJob: 40 }),
    ];
    const inY = await H.registerArbiters(core, 1, { classes: () => [filler(90, 0), filler(90, 1), filler(90, 2), Y, 1], firstJob: 50 });
    all = [...inX, ...outside, ...inY];
    all.inY = inY[0];
    await keeper.setSelection(60, 400, 0);
    await H.installHistory();
  });

  it("an arbiter is excluded wherever the class stands among its five, and wherever the id stands among the three", async () => {
    expect(await drawn([])).to.deep.equal(keysOf(all));
    const rest = keysOf([...outside, all.inY]);
    // the excluded id in each of the three positions of the requester's list
    for (let at = 0; at < 3; at++) {
      const ids = [601n, 602n, 603n];
      ids[at] = X;
      expect(await drawn(ids), `X as id ${at}`).to.deep.equal(rest);
    }
    expect(await drawn([X]), "X alone").to.deep.equal(rest);
    // three ids that nobody holds exclude nobody; two that are held exclude both groups
    expect(await drawn([601n, 602n, 603n])).to.deep.equal(keysOf(all));
    expect(await drawn([Y, X])).to.deep.equal(keysOf(outside));
  });

  it("a filler class one arbiter holds excludes that arbiter alone", async () => {
    for (let j = 0; j < 5; j++) {
      if (j === 0 || j === 1) continue;                   // positions 0 and 1 of the first arbiter hold X and 1
      const got = await drawn([BigInt(10_000 + j)]);
      const want = keysOf(all); want.delete(inX[0].key);
      expect(got, `filler ${j}`).to.deep.equal(want);
    }
  });

  it("an arbiter that exits and registers again is judged by its new classes", async () => {
    const a = all.inY;
    await keeper.requestExit(a.key);
    await time.increase(2 * 86_400 + 1);
    await keeper.completeExit(a.key);
    await core.token.approve(await keeper.getAddress(), ethers.MaxUint256).catch(() => {});
    const ch = H.makeChain();
    await keeper.registerArbiter(a.opAddr, a.jobId, H.FEE, [1, X], ch.head);   // was [.., Y, 1]
    a.ch = ch;
    expect(await keeper.keyOf(a.opAddr, a.jobId)).to.equal(a.key);
    expect(await drawn([Y]), "its old class no longer excludes it").to.deep.equal(keysOf(all));
    expect(await drawn([X]), "its new class does").to.deep.equal(keysOf(outside));
    await agg.connect(requester).setExcludedClasses([]);
  });
});
