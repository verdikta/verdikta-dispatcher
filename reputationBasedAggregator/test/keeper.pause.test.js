// setPaused from the node's own keys (TODO, next iteration, item 6): software that finds it cannot
// evaluate takes its arbiter out of selection at once, without the owner's key on the server. A node
// key lifts only a pause a node key set, and every call leaves an event.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const H = require("./helpers");

describe("ReputationKeeper: pause by the node's keys", function () {
  this.timeout(300_000);
  let core, keeper, deployer, opOwner, node, stranger, a, b;

  beforeEach(async () => {
    core = await H.deployCore({ withAggregator: false });
    keeper = core.keeper;
    const signers = await ethers.getSigners();
    [deployer, , , stranger] = signers;
    opOwner = signers[4];
    node = signers[10];
    // one operator whose owner is a wallet of the test, with two jobs; `node` is its authorized sender
    const op = await (await ethers.getContractFactory("TestOperator")).deploy(await core.link.getAddress(), opOwner.address, node.address);
    await op.setGate(await keeper.getAddress());
    const reg = async (n) => {
      const jobId = ethers.zeroPadValue(ethers.toBeHex(n), 32);
      await keeper.registerArbiter(await op.getAddress(), jobId, H.FEE, [1], H.makeChain().head);
      return { op, opAddr: await op.getAddress(), jobId, key: await keeper.keyOf(await op.getAddress(), jobId) };
    };
    a = await reg(1);
    b = await reg(2);
  });

  const state = async (key) => {
    const [paused, since, byNode] = await keeper.pauseOf(key);
    return { paused, byNode, since: Number(since), eligible: await keeper.isEligible(key, H.MAX_FEE) };
  };

  it("a node key pauses its arbiter at once and lifts its own pause; each call is announced", async () => {
    expect(await state(a.key)).to.include({ paused: false, byNode: false, eligible: true });
    await expect(keeper.connect(node).setPaused(a.key, true))
      .to.emit(keeper, "ArbiterPaused").withArgs(a.key, true, node.address, true);
    const now = await time.latest();
    expect(await state(a.key)).to.deep.equal({ paused: true, byNode: true, since: now, eligible: false });
    expect((await state(b.key)).eligible).to.equal(true);                     // the arbiter's, not the operator's
    // pausing again changes nothing: not whose pause it is, nor when eviction counts from
    await time.increase(100);
    await keeper.connect(node).setPaused(a.key, true);
    expect(await state(a.key)).to.deep.equal({ paused: true, byNode: true, since: now, eligible: false });
    await expect(keeper.connect(node).setPaused(a.key, false))
      .to.emit(keeper, "ArbiterPaused").withArgs(a.key, false, node.address, false);
    expect(await state(a.key)).to.include({ paused: false, byNode: false, eligible: true });
  });

  it("a node key cannot lift a pause the owner set, nor one the owner took over", async () => {
    for (const owner of [opOwner, deployer]) {                                  // the operator's owner, the keeper's owner
      await expect(keeper.connect(owner).setPaused(a.key, true))
        .to.emit(keeper, "ArbiterPaused").withArgs(a.key, true, owner.address, false);
      await expect(keeper.connect(node).setPaused(a.key, false)).to.be.revertedWithCustomError(keeper, "NotArbiterOwner");
      // a node pausing over it does not make it the node's
      await keeper.connect(node).setPaused(a.key, true);
      expect(await state(a.key)).to.include({ paused: true, byNode: false });
      await expect(keeper.connect(node).setPaused(a.key, false)).to.be.revertedWithCustomError(keeper, "NotArbiterOwner");
      await keeper.connect(owner).setPaused(a.key, false);
      expect(await state(a.key)).to.include({ paused: false, eligible: true });
    }
    // the node pauses, then the owner pauses as well: the pause is now the owner's
    await keeper.connect(node).setPaused(a.key, true);
    await keeper.connect(opOwner).setPaused(a.key, true);
    expect(await state(a.key)).to.include({ paused: true, byNode: false });
    await expect(keeper.connect(node).setPaused(a.key, false)).to.be.revertedWithCustomError(keeper, "NotArbiterOwner");
    // and the owner lifts a node's pause
    await keeper.connect(opOwner).setPaused(a.key, false);
    await keeper.connect(node).setPaused(a.key, true);
    await keeper.connect(opOwner).setPaused(a.key, false);
    expect(await state(a.key)).to.include({ paused: false, byNode: false, eligible: true });
    // an arbiter that is not paused: a node key has nothing to lift
    await expect(keeper.connect(node).setPaused(a.key, false)).to.be.revertedWithCustomError(keeper, "NotArbiterOwner");
  });

  it("nobody else may pause: a stranger, another operator's node", async () => {
    await expect(keeper.connect(stranger).setPaused(a.key, true)).to.be.revertedWithCustomError(keeper, "NotArbiterOwner");
    await expect(keeper.connect(stranger).setPaused(a.key, false)).to.be.revertedWithCustomError(keeper, "NotArbiterOwner");
    const [other] = await H.registerArbiters(core, 1, { nodes: [stranger], firstJob: 9 });
    await expect(keeper.connect(node).setPaused(other.key, true)).to.be.revertedWithCustomError(keeper, "NotArbiterOwner");
    await keeper.connect(stranger).setPaused(other.key, true);                 // its own operator's node may
    await expect(keeper.connect(node).setPaused(ethers.id("no such key"), true)).to.be.revertedWithCustomError(keeper, "NotRegistered");
  });

  it("a node's pause counts toward eviction like any pause, and the node's lift brings the arbiter back", async () => {
    await keeper.connect(node).setPaused(a.key, true);
    await time.increase(2 * 86_400 + 1);
    await keeper.connect(stranger).evict(a.key);
    expect(await keeper.isListed(a.key)).to.equal(false);
    await expect(keeper.connect(node).setPaused(a.key, false)).to.emit(keeper, "ArbiterListed").withArgs(a.key);
    expect(await state(a.key)).to.include({ paused: false, eligible: true });
  });

  it("an arbiter that exits while a node's pause is in force registers again as nobody's pause", async () => {
    await keeper.connect(node).setPaused(a.key, true);
    await keeper.connect(opOwner).requestExit(a.key);
    await time.increase(2 * 86_400 + 1);
    await keeper.connect(opOwner).completeExit(a.key);
    await keeper.registerArbiter(a.opAddr, a.jobId, H.FEE, [1], H.makeChain().head);
    expect(await state(a.key)).to.include({ paused: false, byNode: false, eligible: true });
    await expect(keeper.connect(node).setPaused(a.key, false)).to.be.revertedWithCustomError(keeper, "NotArbiterOwner");
  });
});
