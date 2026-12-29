// Item 9's beacon flag: JuryBeacons + the aggregator's beacon stage + the keeper's beacon pick.
// A flagged request escrows the beacon quorum; the first drawJury picks 4 beacons from the class's state
// as of block B and sends each a health call. A beacon answers like any arbiter, with its next chain
// value (verified by the keeper); its beacon value is its first reveal after block B+1. The first 2 reveals (by
// block, ties by index) are used, mixed in beacon-index order; a missed quorum ends the round with no
// result and no refund.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time, mine, takeSnapshot } = require("@nomicfoundation/hardhat-network-helpers");
const H = require("./helpers");
const { RoundDriver } = require("./round");

describe("JuryBeacons (item 9's beacon flag)", function () {
  let core, agg, keeper, beacons, arbs, drv, requester, stranger, deployer;
  const PH = { DRAW: 1n, BEACON: 2n, COMMIT: 3n, SETTLED: 7n, FAILED: 8n, CANCELLED: 9n };
  const phase = async (r) => (await agg.getRoundInfo(r.aggId))[0];
  const ev = (c, rcpt, name) => rcpt.logs
    .filter((l) => l.topics[0] === c.interface.getEvent(name).topicHash)
    .map((l) => c.interface.parseLog(l).args);
  const juryKeys = async (r, k = 6) => {
    const out = [];
    for (let i = 0; i < k; i++) out.push((await agg.getSlot(r.aggId, i)).key);
    return out;
  };
  /** snapshot restores roll back the keeper's chain heads; this rolls back the test's chains */
  const saveChains = () => {
    const u = arbs.map((a) => [a.ch, a.ch.used]);
    return () => arbs.forEach((a, i) => { a.ch = u[i][0]; a.ch.used = u[i][1]; });
  };
  const requestBlock = async (r) => (await agg.getRoundInfo(r.aggId))[1];
  const valueBlock = async (r) => (await requestBlock(r)) + 1n;              // values: first reveal after B+1
  const deadlineOf = async (r) => (await beacons.getBeacons(agg.target, r.aggId))[2];
  const pending = async (key) => ((await keeper.getArbiter(key)).flags & 16n) !== 0n;
  const ST = { NONE: 0n, PENDING: 1n, READY: 2n, EXPIRED: 3n };
  const automine = (on) => ethers.provider.send("evm_setAutomine", [on]);

  beforeEach(async () => {
    core = await H.deployCore();
    ({ agg, keeper, beacons, deployer } = core);
    [, requester, , stranger] = await ethers.getSigners();
    arbs = await H.registerArbiters(core, 12);
    await keeper.setSelection(60, 400, 0);
    await H.installHistory();
    drv = new RoundDriver(core, arbs, requester, { beacons: true });
  });

  it("a flagged request escrows the beacon quorum on top; without a beacon contract it is refused", async () => {
    const off = await H.quote(agg, H.MAX_FEE, 0, false);
    const on = await H.quote(agg, H.MAX_FEE, 0, true);
    expect(on - off).to.equal(2n * H.MAX_FEE);
    await expect(agg.connect(requester).requestAIEvaluationWithApproval(["Qm"], "", 500, H.MAX_FEE, 0, H.BASE_COST, 5, 1, true, H.JURY, { value: off }))
      .to.be.revertedWithCustomError(agg, "InsufficientPayment");
    await agg.setContracts(keeper.target, ethers.ZeroAddress);
    await expect(H.quote(agg, H.MAX_FEE, 0, true)).to.be.reverted;
    await expect(agg.connect(requester).requestAIEvaluationWithApproval(["Qm"], "", 500, H.MAX_FEE, 0, H.BASE_COST, 5, 1, true, H.JURY, { value: on }))
      .to.be.reverted;
  });

  it("a request reads the beacon quorum once: the escrow and the round's beacon count cannot disagree", async () => {
    // liveness audit 2026-11-30: with two reads, a beacon contract answering 0 then 30 gave a round an
    // escrow for no beacons and 30 beacons to pay, and its settle then failed for good
    const flip = await (await ethers.getContractFactory("FlipQuorumBeacons")).deploy();
    await flip.setKeeper(keeper.target);
    await agg.setContracts(keeper.target, flip.target);
    const off = await H.quote(agg, H.MAX_FEE, 0, false);
    expect(await H.quote(agg, H.MAX_FEE, 0, true)).to.equal(off);            // a first read: quorum 0
    await agg.connect(requester).requestAIEvaluationWithApproval(["Qm"], "", 500, H.MAX_FEE, 0, H.BASE_COST, 5, 1, true, H.JURY, { value: off });
    const aggId = ethers.zeroPadValue(ethers.toBeHex(await agg.roundCount()), 32);
    expect((await agg.getRoundInfo(aggId))[4]).to.equal(off);                // escrowed for no beacons
    await mine(1);
    // and the round holds no beacons: the draw goes straight to the jury (with 30 stored it would
    // start a beacon stage, on a contract that has none)
    await agg.connect(requester).drawJury(aggId, { gasLimit: 16_000_000 });
    expect((await agg.getRoundInfo(aggId))[0]).to.equal(PH.COMMIT);
    await time.increase(901);
    await agg.settle(aggId);
    expect((await agg.getRoundInfo(aggId))[0]).to.equal(8n);                 // failed for lack of commits: it ends
  });

  it("the first drawJury picks and calls 4 beacons; the jury is drawn once 2 values are in", async () => {
    const r = await drv.requestOnly();
    await drv.beaconStage(r, { answering: 0 });
    expect(await phase(r)).to.equal(PH.BEACON);
    expect(r.beacons.length).to.equal(4);
    expect(new Set(r.beacons.map((b) => b.key)).size).to.equal(4);
    expect(H.oracleRequests(r.beaconRcpt).length).to.equal(0);                // no jury yet
    expect(ev(agg, r.beaconRcpt, "JuryDrawn").length).to.equal(0);
    for (const b of r.beacons) expect((await keeper.getArbiter(b.key)).flags & 16n).to.equal(16n);  // call pending
    await expect(agg.drawJury(r.aggId)).to.be.revertedWithCustomError(agg, "TooEarly");
    await drv.answerBeacon(r, 2);
    await expect(agg.drawJury(r.aggId)).to.be.revertedWithCustomError(agg, "TooEarly");
    await drv.answerBeacon(r, 0);
    await drv.draw(r, { waitBlocks: 0 });
    expect(await phase(r)).to.equal(PH.COMMIT);
    expect(Object.keys(r.slots).length).to.equal(6);
    await expect(agg.drawJury(r.aggId)).to.be.revertedWithCustomError(agg, "WrongPhase");
  });

  it("a beacon that re-syncs its chain during the stage has withheld: no value for the round, even after it answers", async () => {
    const r = await drv.requestOnly();
    await drv.beaconStage(r, { answering: 0 });
    const b = r.beacons[0];
    const V = await valueBlock(r);
    const other = H.makeChain();
    await expect(keeper.connect(b.arb.node).answerHealthCall(b.key, other.head)).to.emit(keeper, "ChainResynced");
    await keeper.connect(b.arb.node).answerHealthCall(b.key, other.next());   // valid answers, after the re-sync
    await keeper.connect(b.arb.node).answerHealthCall(b.key, other.next());
    expect((await keeper.revealAfter(b.key, V)).value).to.equal(ethers.ZeroHash);
  });

  it("a beacon answers its health call like any arbiter: verified, by the arbiter only; the answer is the value", async () => {
    const r = await drv.requestOnly();
    await drv.beaconStage(r, { answering: 0 });
    const b = r.beacons[0];
    const B = await requestBlock(r);
    const V = await valueBlock(r);
    const ch = b.arb.ch;
    const v = ch.chain[ch.chain.length - 2 - ch.used];                          // its next value
    await expect(keeper.connect(stranger).answerHealthCall(b.key, v))
      .to.be.revertedWithCustomError(keeper, "NotAuthorizedResponder");
    // verified: a wrong value can't be revealed (a plain answer would re-sync instead; see below)
    await expect(keeper.connect(b.arb.node).rotateChain(b.key, ethers.ZeroHash, H.makeChain().head))
      .to.be.revertedWithCustomError(keeper, "BadPreimage");
    await expect(keeper.connect(b.arb.node).rotateChain(b.key, ch.preimageOf(v), H.makeChain().head))   // skips a value
      .to.be.revertedWithCustomError(keeper, "BadPreimage");
    expect((await keeper.revealAfter(b.key, V)).value).to.equal(ethers.ZeroHash);
    const rc = await drv.answerBeacon(r, 0);
    expect((await keeper.getArbiter(b.key)).flags & 16n).to.equal(0n);       // call answered
    const rv = await keeper.revealAfter(b.key, V);
    expect(rv.value).to.equal(v);
    expect(rv.blk).to.equal(BigInt(rc.blockNumber));
    expect(rv.oracle).to.equal(b.arb.opAddr);
    const [keys, atBlock, deadline] = await beacons.getBeacons(agg.target, r.aggId);
    expect(keys).to.deep.equal(r.beacons.map((x) => x.key));
    expect(atBlock).to.equal(B);
    expect(deadline).to.equal(BigInt((await ethers.provider.getBlock(r.beaconRcpt.blockNumber)).timestamp) + 120n);
    // a later answer (to a later call) does not change the beacon value
    await keeper.sendHealthCalls([b.key]);
    await keeper.connect(b.arb.node).answerHealthCall(b.key, ch.next());
    expect((await keeper.revealAfter(b.key, V)).value).to.equal(v);
  });

  it("only an approved aggregator can start a stage; owner limits on the parameters", async () => {
    await expect(beacons.start(ethers.ZeroHash, ethers.ZeroHash, 1, 0, 0, 2, H.MAX_FEE)).to.be.revertedWithCustomError(beacons, "NotApproved");
    await expect(beacons.setParams(4, 0, 120)).to.be.revertedWithCustomError(beacons, "InvalidConfig");
    await expect(beacons.setParams(1, 2, 120)).to.be.revertedWithCustomError(beacons, "InvalidConfig");
    await expect(beacons.setParams(17, 2, 120)).to.be.revertedWithCustomError(beacons, "InvalidConfig");
    await expect(beacons.connect(stranger).setParams(4, 4, 120)).to.be.revertedWithCustomError(beacons, "OwnableUnauthorizedAccount");
    await beacons.setParams(4, 4, 120);                                       // the stricter variant: all 4 values
    expect((await H.quote(agg, H.MAX_FEE, 0, true)) - (await H.quote(agg, H.MAX_FEE, 0, false))).to.equal(4n * H.MAX_FEE);
    // item 8: a beacon is paid as a juror, so a floor above the ceiling sizes the quorum's share
    const f = 10n * H.MAX_FEE;
    expect((await H.quote(agg, H.MAX_FEE, f, true)) - (await H.quote(agg, H.MAX_FEE, f, false))).to.equal(4n * f);
  });

  it("the first 2 values are paid one fee each; later ones count for liveness only", async () => {
    const r = await drv.requestOnly();
    await drv.beaconStage(r);                                                 // all 4 answer, in pick order
    for (const b of r.beacons) expect((await keeper.getArbiter(b.key)).flags & 16n).to.equal(0n);   // calls answered
    await drv.draw(r, { waitBlocks: 0 });
    const paid = ev(agg, r.rcpt, "BeaconPayment");
    expect(paid.map((p) => p.payee)).to.deep.equal([await r.beacons[0].arb.op.owner(), await r.beacons[1].arb.op.owner()]);
    for (const p of paid) expect(p.amount).to.equal(H.MAX_FEE);
    const [, , , , , , , rewards] = await agg.getRoundInfo(r.aggId);
    expect(rewards).to.equal(4n * H.MAX_FEE);                                 // 2 x draw reward + 2 beacons
  });

  it("item 8: with a fee floor each used beacon is paid the floor; the draw reward stays on the ceiling", async () => {
    const f = 10n * H.MAX_FEE;
    const r = await drv.requestOnly({ minFee: f });
    await drv.beaconStage(r);
    await drv.draw(r, { waitBlocks: 0 });
    const paid = ev(agg, r.rcpt, "BeaconPayment");
    expect(paid.length).to.equal(2);
    for (const p of paid) expect(p.amount).to.equal(f);
    const [, , , , received, , , rewards] = await agg.getRoundInfo(r.aggId);
    expect(rewards).to.equal(2n * H.MAX_FEE + 2n * f);                       // 2 x draw reward + 2 beacons
    expect(received).to.equal(await H.quote(agg, H.MAX_FEE, f, true));
  });

  it("the seed mixes the first 2 values to arrive, in index order: same values, same jury, whoever draws and whenever", async () => {
    const r = await drv.requestOnly();
    await drv.beaconStage(r, { answering: 0 });
    const snap = await takeSnapshot();
    const restoreChains = saveChains();
    const juryAfter = async (order, { by = requester, wait = 0 } = {}) => {
      await snap.restore();
      restoreChains();
      for (const i of order) await drv.answerBeacon(r, i);
      if (wait) { await time.increase(wait); await mine(wait); }
      await drv.draw(r, { by, waitBlocks: 0 });
      return juryKeys(r);
    };
    const j01 = await juryAfter([0, 1]);
    expect(await juryAfter([0, 1], { by: stranger, wait: 400 })).to.deep.equal(j01);
    expect(await juryAfter([0, 1, 3, 2])).to.deep.equal(j01);                   // values after the quorum do not count
    expect(await juryAfter([1, 0])).to.deep.equal(j01);                         // arrival order within the pair does not matter
    expect(await juryAfter([2, 3])).to.not.deep.equal(j01);
    expect(await juryAfter([3, 0])).to.not.deep.equal(j01);
  });

  it("missed quorum: the round ends with no result, the answering beacon is paid, the rest goes to the arbiter pool", async () => {
    const r = await drv.requestOnly();
    await drv.beaconStage(r, { answering: 1 });
    await time.increase(121);
    await drv.answerBeacon(r, 1);                                              // too late: answers its call, value not counted
    const t0 = await agg.ethOwed(ethers.ZeroAddress);
    const rc = await (await agg.connect(stranger).drawJury(r.aggId)).wait();
    expect(await agg.isFailed(r.aggId)).to.equal(true);
    expect(ev(agg, rc, "EvaluationFailed")[0].phase).to.equal(PH.BEACON);
    expect(ev(agg, rc, "BeaconPayment").length).to.equal(1);
    expect(H.oracleRequests(rc).length).to.equal(0);
    const [, , , , received, , , rewards] = await agg.getRoundInfo(r.aggId);
    expect(rewards).to.equal(H.MAX_FEE);
    expect((await agg.ethOwed(ethers.ZeroAddress)) - t0).to.equal(received - H.MAX_FEE);
    expect(await agg.ethOwed(requester.address)).to.equal(0n);
    for (const b of r.beacons.slice(2)) expect(await keeper.isFrozen(b.key)).to.equal(true);   // silent beacons freeze
    for (const b of r.beacons.slice(0, 2)) expect(await keeper.isFrozen(b.key)).to.equal(false);
    await expect(agg.drawJury(r.aggId)).to.be.revertedWithCustomError(agg, "WrongPhase");
  });

  it("the pick and the values depend only on the state as of B: earlier answers, rotations, the starter and the start time change nothing", async () => {
    await keeper.sendHealthCalls(arbs.map((a) => a.key));                     // every arbiter has a call pending
    const r = await drv.requestOnly();                                         // block B
    await mine(1);
    await agg.sealSeed(r.aggId);                                               // fix blockhash(B+1) for both branches
    const snap = await takeSnapshot();
    const restoreChains = saveChains();
    await drv.beaconStage(r, { answering: 2, waitBlocks: 0 });                 // beacons 0 and 1 answer after the start
    const keys = r.beacons.map((b) => b.key);
    await drv.draw(r, { waitBlocks: 0 });
    const jury = await juryKeys(r);
    await snap.restore();
    restoreChains();
    // after B and before the start, beacons 0 and 1 answer their pending calls (revealing the same next
    // values), beacon 0 rotating its chain in that answer; everyone else answers too; a stranger starts
    // the stage much later
    const byKey = new Map(arbs.map((a) => [a.key, a]));
    const first = [byKey.get(keys[0]), byKey.get(keys[1])];
    const fresh = H.makeChain();
    await keeper.connect(first[0].node).rotateChain(first[0].key, first[0].ch.next(), fresh.head);
    first[0].ch = fresh;
    await keeper.connect(first[1].node).answerHealthCall(first[1].key, first[1].ch.next());
    for (const a of arbs) if (!first.includes(a)) await keeper.connect(a.node).answerHealthCall(a.key, a.ch.next());
    await time.increase(600);
    await drv.beaconStage(r, { answering: 0, by: stranger, waitBlocks: 0 });
    expect(r.beacons.map((b) => b.key)).to.deep.equal(keys);
    expect((await beacons.result(agg.target, r.aggId)).state).to.equal(2n);   // ready at once: the values are in
    await drv.draw(r, { waitBlocks: 0 });
    expect(await juryKeys(r)).to.deep.equal(jury);
    // the beacon call is still a health call: answering it takes the next value (of the new chain)
    await keeper.connect(first[0].node).answerHealthCall(first[0].key, first[0].ch.next());
  });

  describe("a thin pool: fewer beacon candidates at B than the quorum", () => {
    const owed = async (a) => agg.ethOwed(await a.op.owner());
    const score = async (a) => { const x = await keeper.getArbiter(a.key); return [x.timeliness, x.quality]; };

    it("one arbiter alone fills the quorum and the jury: the round completes, and it is paid and scored per seat", async () => {
      const solo = arbs[0];
      for (const a of arbs.slice(1)) await keeper.setPaused(a.key, true);
      const s0 = await score(solo);
      const soloOwner = await solo.op.owner();
      const r = await drv.requestOnly();
      await drv.beaconStage(r);                                                // one call, one answer
      expect(r.beacons.map((b) => [b.index, b.key])).to.deep.equal([[0, solo.key], [1, solo.key]]);
      expect([...(await beacons.getBeacons(agg.target, r.aggId))[0]]).to.deep.equal([solo.key, solo.key]);
      const hc = ev(keeper, r.beaconRcpt, "HealthCall");
      expect(hc.length).to.equal(1);                                           // repeated in the list, called once
      await mine(1);
      const [st, , , payees] = await beacons.result(agg.target, r.aggId);
      expect(st).to.equal(ST.READY);                                           // its one value counts at both indexes
      expect([...payees]).to.deep.equal([await solo.op.owner(), await solo.op.owner()]);
      await drv.draw(r, { waitBlocks: 0 });
      expect(await phase(r)).to.equal(PH.COMMIT);
      const paid = ev(agg, r.rcpt, "BeaconPayment");
      expect(paid.map((p) => [p.payee, p.amount])).to.deep.equal(Array(2).fill([await solo.op.owner(), H.MAX_FEE]));   // paid per beacon seat
      expect(await juryKeys(r)).to.deep.equal(Array(6).fill(solo.key));        // and every jury seat is its own
      // a job and a base fee for each of the six seats
      const base = ev(agg, r.rcpt, "BasePayment");
      expect(base.map((b) => [Number(b.pollIndex), b.payee])).to.deep.equal([0, 1, 2, 3, 4, 5].map((i) => [i, soloOwner]));
      await drv.answerAll(r);
      for (let sl = 0; sl < 6; sl++) await drv.commit(r, sl, H.vec(600_000));
      if (!r.closing) { await time.increase(Number(await agg.tPlus()) + 1); await drv.closeCommits(r); }
      await drv.promote(r);
      const prom = drv.promotedSlots(r);
      for (const sl of prom) await drv.reveal(r, sl);
      await time.increase(Number((await agg.getJury(r.aggId)).timeout) + 1);
      const rc = await drv.settle(r);
      // a bonus for each seat that was promoted and revealed, and one score update per seat
      const bonus = (await agg.queryFilter(agg.filters.BonusPayment(r.aggId))).map((e) => e.args);
      expect(bonus.length).to.be.greaterThan(1);
      expect(new Set(bonus.map((b) => Number(b.pollIndex))).size).to.equal(bonus.length);
      for (const b of bonus) expect(b.payee).to.equal(soloOwner);
      const updates = ev(keeper, rc, "ScoresUpdated").filter((u) => u.key === solo.key);
      expect(updates.length).to.equal(6);
      const [t1, q1] = await score(solo);
      expect(t1 > s0[0] && q1 > s0[1]).to.equal(true);
      expect(await owed(solo)).to.be.greaterThan(0n);
    });

    it("a silent beacon that fills the quorum alone is charged once, not once per seat", async () => {
      const solo = arbs[0];
      for (const a of arbs.slice(1)) await keeper.setPaused(a.key, true);
      const r = await drv.requestOnly();
      await drv.beaconStage(r, { answering: 0 });
      expect(r.beacons.length).to.equal(2);
      const before = (await keeper.getArbiter(solo.key)).timeliness;
      await time.increase(121);
      await agg.connect(stranger).drawJury(r.aggId);
      expect(await phase(r)).to.equal(PH.FAILED);                              // quorum missed
      await beacons.chargeSilent(agg.target, r.aggId);
      expect((await keeper.getArbiter(solo.key)).timeliness).to.equal(before - 400n);
      await expect(beacons.chargeSilent(agg.target, r.aggId)).to.be.revertedWithCustomError(keeper, "BadParams");
    });

    it("three candidates and a quorum of 4: the fourth seat repeats the first pick; two for a quorum of 2 are not repeated", async () => {
      for (const a of arbs.slice(3)) await keeper.setPaused(a.key, true);
      const two = await drv.requestOnly();                                     // quorum 2, 3 candidates
      await drv.beaconStage(two, { answering: 0 });
      expect(new Set(two.beacons.map((b) => b.key)).size).to.equal(3);         // the pick as it is
      await beacons.setParams(4, 4, 120);
      for (const b of two.beacons) await keeper.connect(b.arb.node).answerHealthCall(b.key, b.arb.ch.next());
      const r = await drv.requestOnly();                                       // escrows and fixes quorum 4
      await drv.beaconStage(r);
      const keys = r.beacons.map((b) => b.key);
      expect(keys.length).to.equal(4);
      expect(new Set(keys.slice(0, 3)).size).to.equal(3);
      expect(keys[3]).to.equal(keys[0]);
      await drv.draw(r, { waitBlocks: 0 });
      expect(await phase(r)).to.equal(PH.COMMIT);
      expect(ev(agg, r.rcpt, "BeaconPayment").length).to.equal(4);
    });

    it("no candidate at all: the round fails and the requester is refunded", async () => {
      for (const a of arbs) await keeper.setPaused(a.key, true);
      const r = await drv.requestOnly();
      await mine(1);
      const rc = await (await agg.connect(stranger).drawJury(r.aggId)).wait();
      expect(ev(agg, rc, "EvaluationFailed").length).to.equal(1);
      expect(await agg.isFailed(r.aggId)).to.equal(true);
      const [, , , , received] = await agg.getRoundInfo(r.aggId);
      expect(await agg.ethOwed(requester.address)).to.equal(received);
    });
  });

  it("frozen, paused, exiting and blocked arbiters are not picked as beacons", async () => {
    await keeper.setPaused(arbs[0].key, true);
    await keeper.requestExit(arbs[1].key);
    await keeper.sendHealthCalls([arbs[2].key]);
    await keeper.setApproved(deployer.address, true);
    await keeper.applyOutcomes([arbs[3].key], [H.code(H.T.MISS_FAILED)], (await time.latest()) + 1);   // blocked
    await time.increase(61);                                                   // arbs[2] frozen
    const bad = new Set([0, 1, 2, 3].map((i) => arbs[i].key));
    for (let i = 0; i < 6; i++) {
      const r = await drv.requestOnly();
      await drv.beaconStage(r, { answering: 0 });
      for (const b of r.beacons) expect(bad.has(b.key)).to.equal(false);
    }
  });

  it("a beacon delivers its value only by answering its health call; used values are paid in index order", async () => {
    const r = await drv.requestOnly();
    await drv.beaconStage(r, { answering: 0 });
    const b = r.beacons[3];
    await keeper.connect(b.arb.node).answerHealthCall(b.key, b.arb.ch.next());   // the only way to answer
    await drv.answerBeacon(r, 2);
    await drv.draw(r, { waitBlocks: 0 });
    expect(await phase(r)).to.equal(PH.COMMIT);
    const paid = ev(agg, r.rcpt, "BeaconPayment").map((p) => p.payee);
    expect(paid).to.deep.equal([await r.beacons[2].arb.op.owner(), await b.arb.op.owner()]);   // index order
  });

  it("only completed blocks count, and reveals in the same block go by beacon index", async () => {
    const r = await drv.requestOnly();
    await drv.beaconStage(r, { answering: 1 });                                // beacon 0
    const snap = await takeSnapshot();
    const restoreChains = saveChains();
    // beacon 1 answers and a draw follows in the same block: the draw sees only beacon 0
    await automine(false);
    const b1 = r.beacons[1];
    const a = await keeper.connect(b1.arb.node).answerHealthCall(b1.key, b1.arb.ch.next(), { gasLimit: 500_000 });
    const d = await agg.connect(requester).drawJury(r.aggId, { gasLimit: 16_000_000 });
    await mine(1);
    await automine(true);
    expect((await ethers.provider.getTransactionReceipt(a.hash)).status).to.equal(1);
    expect((await ethers.provider.getTransactionReceipt(d.hash)).status).to.equal(0);   // TooEarly
    await drv.draw(r, { waitBlocks: 0 });                                      // next block: ready
    const j01 = await juryKeys(r);
    await snap.restore();
    restoreChains();
    // beacons 3, 2 and 1 answer in one block after beacon 0: the tie goes to index 1, so the same pair
    await automine(false);
    for (const i of [3, 2, 1]) {
      const x = r.beacons[i];
      await keeper.connect(x.arb.node).answerHealthCall(x.key, x.arb.ch.next(), { gasLimit: 500_000 });
    }
    await mine(1);
    await automine(true);
    await drv.draw(r, { waitBlocks: 0 });
    expect(await juryKeys(r)).to.deep.equal(j01);
  });

  it("a beacon whose owner() cannot be read is not paid, and the draw goes ahead", async () => {
    const r = await drv.requestOnly();
    await drv.beaconStage(r, { answering: 2 });
    const op0 = r.beacons[0].arb.op, o = await op0.owner();
    await ethers.provider.send("hardhat_setBalance", [o, "0x1000000000000000000"]);
    await ethers.provider.send("hardhat_impersonateAccount", [o]);
    await op0.connect(await ethers.getSigner(o)).setShortOwner(true);         // malformed after answering
    await r.beacons[1].arb.op.setBigOwner(true);                               // a return-data bomb: still readable
    await drv.draw(r, { waitBlocks: 0 });
    expect(await phase(r)).to.equal(PH.COMMIT);
    await r.beacons[1].arb.op.setBigOwner(false);
    expect(ev(agg, r.rcpt, "BeaconPayment").map((p) => p.payee)).to.deep.equal([await r.beacons[1].arb.op.owner()]);
    const [, , , , , , , rewards] = await agg.getRoundInfo(r.aggId);
    expect(rewards).to.equal(3n * H.MAX_FEE);                                 // 2 x draw reward + 1 beacon
  });

  it("a beacon that answers just after the deadline is frozen only from 60 s, and its value does not count", async () => {
    const r = await drv.requestOnly();
    await drv.beaconStage(r, { answering: 1 });
    const b = r.beacons[1];
    const dl = await deadlineOf(r);
    await time.increaseTo(dl);
    expect(await keeper.isFrozen(b.key)).to.equal(true);                     // frozen since the 60 s call deadline
    await time.setNextBlockTimestamp(dl + 1n);
    await drv.answerBeacon(r, 1);                                              // one second late
    expect(await pending(b.key)).to.equal(false);
    expect(await keeper.isFrozen(b.key)).to.equal(false);
    expect((await keeper.revealAfter(b.key, await valueBlock(r))).value).to.not.equal(ethers.ZeroHash);
    expect((await beacons.result(agg.target, r.aggId)).state).to.equal(ST.EXPIRED);
    await agg.connect(stranger).drawJury(r.aggId);
    expect(await phase(r)).to.equal(PH.FAILED);                               // a no-result round for ~60 s of freeze
  });

  it("a reveal in the deadline's second counts; one second later does not", async () => {
    const r = await drv.requestOnly();
    await drv.beaconStage(r, { answering: 1 });
    const dl = await deadlineOf(r);
    const snap = await takeSnapshot();
    const restoreChains = saveChains();
    await time.setNextBlockTimestamp(dl);
    await drv.answerBeacon(r, 1);
    await mine(1);
    expect((await beacons.result(agg.target, r.aggId)).state).to.equal(ST.READY);
    await snap.restore();
    restoreChains();
    await time.setNextBlockTimestamp(dl + 1n);
    await drv.answerBeacon(r, 1);
    await mine(1);
    expect((await beacons.result(agg.target, r.aggId)).state).to.equal(ST.EXPIRED);
  });

  it("values are anchored at B+1: an answer included in block B+1 does not count, the next one does", async () => {
    await keeper.sendHealthCalls(arbs.map((a) => a.key));                     // calls pending at B
    const r = await drv.requestOnly();                                         // block B
    await automine(false);
    for (const a of arbs) await keeper.connect(a.node).answerHealthCall(a.key, a.ch.next(), { gasLimit: 500_000 });
    await mine(1);                                                             // all answers in block B+1
    await automine(true);
    const B = await requestBlock(r);
    expect((await keeper.revealAfter(arbs[0].key, B)).blk).to.equal(B + 1n);  // revealed in B+1 ...
    await drv.beaconStage(r, { answering: 0, waitBlocks: 0 });
    expect((await beacons.result(agg.target, r.aggId)).state).to.equal(ST.PENDING);   // ... but not counted
    const rc = await drv.answerBeacon(r, 0);                                   // the answer to the beacon call
    expect((await keeper.revealAfter(r.beacons[0].key, B + 1n)).blk).to.equal(BigInt(rc.blockNumber));
    await drv.answerBeacon(r, 1);
    await drv.draw(r, { waitBlocks: 0 });
    expect(await phase(r)).to.equal(PH.COMMIT);
  });

  it("rotating the chain in the beacon answer itself does not change the value or the jury", async () => {
    const r = await drv.requestOnly();
    await drv.beaconStage(r, { answering: 0 });
    const snap = await takeSnapshot();
    const restoreChains = saveChains();
    await drv.answerBeacon(r, 0);
    await drv.answerBeacon(r, 1);
    await drv.draw(r, { waitBlocks: 0 });
    const jury = await juryKeys(r);
    await snap.restore();
    restoreChains();
    const b0 = r.beacons[0];
    const fresh = H.makeChain();
    await keeper.connect(b0.arb.node).rotateChain(b0.key, b0.arb.ch.next(), fresh.head);
    b0.arb.ch = fresh;
    await keeper.sendHealthCalls([b0.key]);
    await keeper.connect(b0.arb.node).answerHealthCall(b0.key, fresh.next());   // and answer again
    await drv.answerBeacon(r, 1);
    await drv.draw(r, { waitBlocks: 0 });
    expect(await juryKeys(r)).to.deep.equal(jury);
  });

  it("a beacon picked in two concurrent rounds gives both the same value with one answer", async () => {
    let r1, r2, common;
    for (let t = 0; t < 6 && !common; t++) {
      r1 = await drv.requestOnly();
      r2 = await drv.requestOnly();
      await drv.beaconStage(r1, { answering: 0 });
      await drv.beaconStage(r2, { answering: 0, waitBlocks: 0 });
      const k2 = new Set(r2.beacons.map((b) => b.key));
      common = r1.beacons.find((b) => k2.has(b.key));
      if (!common) {
        for (const r of [r1, r2]) for (const b of r.beacons) {
          if (await pending(b.key)) await keeper.connect(b.arb.node).answerHealthCall(b.key, b.arb.ch.next());
        }
        await agg.drawJury(r1.aggId, { gasLimit: 16_000_000 });
        await agg.drawJury(r2.aggId, { gasLimit: 16_000_000 });
      }
    }
    expect(common).to.not.equal(undefined);
    await keeper.connect(common.arb.node).answerHealthCall(common.key, common.arb.ch.next());
    const v1 = await keeper.revealAfter(common.key, await valueBlock(r1));
    const v2 = await keeper.revealAfter(common.key, await valueBlock(r2));
    expect(v1.value).to.equal(v2.value);
    expect(v1.blk).to.equal(v2.blk);
    expect(await pending(common.key)).to.equal(false);
  });

  it("a frozen arbiter can exit, by its operator owner or the keeper owner; a beacon stage is long over by then", async () => {
    // a beacon picked at B was not exiting at B, so its exit completes at least 2 days after B, and
    // the stage (started within a day of B, 120 s long) has ended
    const r = await drv.requestOnly();
    await drv.beaconStage(r, { answering: 1 });
    const b = r.beacons[1];                                                    // called, never answers
    await keeper.requestExit(b.key);                                           // by the keeper owner
    await time.increase(2 * 24 * 3600 + 1);
    expect(await keeper.isFrozen(b.key)).to.equal(true);
    await expect(drv.draw(r, { waitBlocks: 0 })).to.be.revertedWithCustomError(agg, "DrawExpired");
    const opOwner = await b.arb.op.owner();
    const before = await core.token.balanceOf(opOwner);
    await keeper.completeExit(b.key);                                          // call still pending
    expect((await core.token.balanceOf(opOwner)) - before).to.equal(H.STAKE);
    expect(await keeper.slotIn(b.key, 1)).to.equal(0n);
    // the operator owner re-registers with a fresh chain: no longer frozen
    const ch = H.makeChain();
    await ethers.provider.send("hardhat_setBalance", [opOwner, "0x56BC75E2D63100000"]);
    await ethers.provider.send("hardhat_impersonateAccount", [opOwner]);
    const ownerSigner = await ethers.getSigner(opOwner);
    await core.token.transfer(opOwner, H.STAKE);
    await core.token.connect(ownerSigner).approve(await keeper.getAddress(), H.STAKE);
    await keeper.connect(ownerSigner).registerArbiter(b.arb.opAddr, b.arb.jobId, H.FEE, [1], ch.head);
    await ethers.provider.send("hardhat_stopImpersonatingAccount", [opOwner]);
    expect(await keeper.isFrozen(b.key)).to.equal(false);
    expect(await keeper.isEligible(b.key, H.MAX_FEE)).to.equal(true);
  });

  it("after the beacon stage a thin jury pool fills with repeats; beacons come from the same fee-eligible arbiters", async () => {
    // 7 of 12 arbiters cost more than the request's maxFee: beacons and jury (K = 6) both come from the
    // 5 that are left, the jury repeating one of them
    for (const a of arbs.slice(5)) await keeper.setFee(a.key, H.MAX_FEE + 1n);
    const ok = new Set(arbs.slice(0, 5).map((a) => a.key));
    const thin = await drv.requestOnly();
    await drv.beaconStage(thin, { answering: 2 });
    expect(thin.beacons.length).to.equal(4);
    for (const b of thin.beacons) expect(ok.has(b.key)).to.equal(true);
    await agg.connect(stranger).drawJury(thin.aggId, { gasLimit: 16_000_000 });
    expect(await phase(thin)).to.equal(PH.COMMIT);
    const keys = [];
    for (let i = 0; i < 6; i++) keys.push((await agg.getSlot(thin.aggId, i)).key);
    expect(new Set(keys).size).to.equal(5);
    expect(keys[5]).to.equal(keys[0]);
    // every arbiter priced out: no beacon either, so the round fails at the start and is refunded
    for (const a of arbs.slice(0, 5)) await keeper.setFee(a.key, H.MAX_FEE + 1n);
    const r = await drv.requestOnly();
    await mine(1);
    const rc = await (await agg.connect(stranger).drawJury(r.aggId)).wait();
    expect(ev(beacons, rc, "BeaconCalled").length).to.equal(0);
    expect(await phase(r)).to.equal(PH.FAILED);
    const [, , , , received] = await agg.getRoundInfo(r.aggId);
    expect(await agg.ethOwed(requester.address)).to.equal(received);
  });

  it("a jury walk that misses every eligible arbiter after a beacon stage: no refund when the walk is partial", async () => {
    // 2 eligible of 12, walks of 6, quorum 1: the beacon walk can find one while the jury walk (another
    // seed) finds none. With a full walk this cannot happen any more (beacons are fee-eligible jurors)
    for (const a of arbs.slice(2)) await keeper.setFee(a.key, H.MAX_FEE + 1n);
    await keeper.setSelection(6, 6, 0);
    await beacons.setParams(4, 1, 120);
    let o;
    for (let t = 0; t < 60 && !o; t++) {
      const r = await drv.requestOnly();
      await drv.beaconStage(r, { answering: 1 });
      if ((await phase(r)) !== PH.BEACON) continue;                           // no beacon found
      const [owedReq, owedTreasury] = [await agg.ethOwed(requester.address), await agg.ethOwed(ethers.ZeroAddress)];
      await agg.connect(stranger).drawJury(r.aggId, { gasLimit: 16_000_000 });
      if ((await phase(r)) !== PH.FAILED) continue;                           // the jury walk found one
      const [, , , , received] = await agg.getRoundInfo(r.aggId);
      o = { received, req: (await agg.ethOwed(requester.address)) - owedReq,
            treasury: (await agg.ethOwed(ethers.ZeroAddress)) - owedTreasury };
    }
    expect(o).to.not.equal(undefined);
    expect(o.req).to.equal(0n);                                                // a refund would be a re-roll
    expect(o.treasury).to.equal(o.received - H.MAX_FEE);
  });

  it("an owner change of polled below a round's fixed quorum does not fail the round", async () => {
    await beacons.setParams(4, 4, 120);
    const r = await drv.requestOnly();                                         // escrows and fixes quorum 4
    await beacons.setParams(3, 2, 120);
    await drv.beaconStage(r);
    expect(r.beacons.length).to.equal(4);                                      // at least the quorum is picked
    await drv.draw(r, { waitBlocks: 0 });
    expect(await phase(r)).to.equal(PH.COMMIT);
  });

  // Review 2026-12-01: a beacon contract is bound to one keeper for life. Set with another keeper, a
  // beacon round's health calls went to the old keeper, nobody answered, and the prepay was forfeited.
  it("setContracts refuses a beacon contract bound to another keeper, and takes the matching pair or none", async () => {
    const Keeper = await H.keeperFactory();
    const other = await Keeper.deploy(await keeper.verdiktaToken());
    const before = [await agg.keeper(), await agg.beacons()];
    await expect(agg.setContracts(other.target, before[1])).to.be.revertedWithCustomError(agg, "InvalidConfig");
    expect([await agg.keeper(), await agg.beacons()]).to.deep.equal(before);
    const nb = await (await ethers.getContractFactory("JuryBeacons")).deploy(other.target);
    await expect(agg.setContracts(keeper.target, nb.target)).to.be.revertedWithCustomError(agg, "InvalidConfig");
    await agg.setContracts(other.target, nb.target);                       // the matching pair
    await agg.setContracts(other.target, ethers.ZeroAddress);              // beacons off
    await agg.setContracts(before[0], before[1]);
    expect([await agg.keeper(), await agg.beacons()]).to.deep.equal(before);
  });

  it("documented constraint: swapping the beacon contract during a beacon stage strands the round until it is cancelled", async () => {
    const r = await drv.requestOnly();
    await drv.beaconStage(r);
    const nb = await (await ethers.getContractFactory("JuryBeacons")).deploy(keeper.target);
    await agg.setContracts(keeper.target, nb.target);
    await expect(agg.drawJury(r.aggId)).to.be.revertedWithCustomError(agg, "TooEarly");
    await time.increase(24 * 3600 + 1);
    await agg.cancelUnsealed(r.aggId);
    expect(await phase(r)).to.equal(PH.CANCELLED);
  });

  it("the requester's 30 s draw priority runs from the quorum-th value", async () => {
    const r = await drv.requestOnly();
    await drv.beaconStage(r, { answering: 1 });
    await time.increase(60);                                                   // > 30 s after the request
    await drv.answerBeacon(r, 1);                                              // ready now
    const snap = await takeSnapshot();
    await drv.draw(r, { by: stranger, waitBlocks: 0 });
    expect(ev(agg, r.rcpt, "JuryDrawn")[0].reward).to.equal(0n);              // third party inside the window
    await snap.restore();
    await drv.draw(r, { by: requester, waitBlocks: 0 });
    expect(ev(agg, r.rcpt, "JuryDrawn")[0].reward).to.equal(2n * H.MAX_FEE);
    await snap.restore();
    await time.increase(31);
    await drv.draw(r, { by: stranger, waitBlocks: 0 });
    expect(ev(agg, r.rcpt, "JuryDrawn")[0].reward).to.equal(2n * H.MAX_FEE);
  });

  it("a beacon stage nobody concluded for a day goes to the arbiter pool, unpaid, and can no longer be drawn", async () => {
    const r = await drv.requestOnly();
    await drv.beaconStage(r);
    await expect(agg.cancelUnsealed(r.aggId)).to.be.revertedWithCustomError(agg, "TooEarly");
    await time.increase(24 * 3600 + 1);
    await expect(agg.drawJury(r.aggId)).to.be.revertedWithCustomError(agg, "DrawExpired");
    const t0 = await agg.ethOwed(ethers.ZeroAddress);
    const [, , , , received] = await agg.getRoundInfo(r.aggId);
    await agg.connect(stranger).cancelUnsealed(r.aggId);
    expect((await agg.ethOwed(ethers.ZeroAddress)) - t0).to.equal(received);
    expect(await phase(r)).to.equal(PH.CANCELLED);
  });

  it("a full round with beacons settles and keeps the ETH solvency invariant", async () => {
    await drv.fullRound();
    const r = await drv.fullRound({ settle: false });
    await time.increase(901);
    const x = await drv.requestOnly();                                        // settles r through the queue
    expect(await phase(r)).to.equal(PH.SETTLED);
    await drv.beaconStage(x, { answering: 1 });
    await time.increase(121);
    await agg.drawJury(x.aggId);                                              // x: quorum missed, to the arbiter pool
    const payees = [requester.address, deployer.address, ethers.ZeroAddress, ...(await Promise.all(arbs.map((a) => a.op.owner())))];
    let owed = 0n;
    for (const p of payees) owed += await agg.ethOwed(p);
    expect(await ethers.provider.getBalance(agg.target)).to.equal(owed);
  });

  describe("fee-eligible beacons (round-2 economics: a priced-out swarm withholding to void rounds)", () => {
    let swarm;
    beforeEach(async () => {
      // 24 Sybil keys posted above every request's ceiling: never jurors, so no juror risk
      swarm = await H.registerArbiters(core, 24, { fee: H.MAX_FEE + 1n, gate: false });
      await keeper.setRoles(deployer.address, 2);                             // ROLE_SELECT, to pick directly
    });

    it("a swarm priced above the ceiling never gets a beacon seat; an eligible set of 4 still forms", async () => {
      const bad = new Set(swarm.map((a) => a.key));
      expect(await keeper.scansAll(1)).to.equal(true);                        // 36 entries, maxScan 400
      const bn = BigInt(await ethers.provider.getBlockNumber());
      const ts = BigInt(await time.latest());
      await mine(1);
      for (let i = 0; i < 40; i++) {
        const seed = ethers.keccak256(ethers.toBeHex(i, 32));
        const keys = await keeper.pickBeacons.staticCall(seed, 1, bn, ts, 4, H.MAX_FEE);
        expect(keys.length).to.equal(4);
        for (const k of keys) expect(bad.has(k)).to.equal(false);
        // the same ceiling as juror selection: at a ceiling above the swarm's fee it is eligible again
        const hi = await keeper.pickBeacons.staticCall(seed, 1, bn, ts, 36, H.MAX_FEE + 1n);
        expect(hi.length).to.equal(36);
      }
      // through the aggregator: the round's ceiling (min(maxFee, maxOracleFee)) reaches the pick
      for (let i = 0; i < 4; i++) {
        const r = await drv.requestOnly();
        await drv.beaconStage(r);
        expect(r.beacons.length).to.equal(4);
        for (const b of r.beacons) expect(bad.has(b.key)).to.equal(false);
        await drv.draw(r, { waitBlocks: 0 });
        expect(await phase(r)).to.equal(PH.COMMIT);
      }
    });

    it("a fee exactly at the ceiling is eligible as a beacon (posted fee <= ceiling, as for jurors)", async () => {
      for (const a of arbs) await keeper.setFee(a.key, H.MAX_FEE);
      const bn = BigInt(await ethers.provider.getBlockNumber());
      const ts = BigInt(await time.latest());
      await mine(1);
      const keys = await keeper.pickBeacons.staticCall(ethers.ZeroHash, 1, bn, ts, 12, H.MAX_FEE);
      expect([...keys].sort()).to.deep.equal(arbs.map((a) => a.key).sort());
    });
  });

  describe("withholding costs score (chargeSilent)", () => {
    const tl = async (key) => (await keeper.getArbiter(key)).timeliness;

    it("missed quorum: each beacon with no value counted by the deadline loses 400, frozen or late; once per stage", async () => {
      const r = await drv.requestOnly();
      await drv.beaconStage(r, { answering: 1 });
      const before = await Promise.all(r.beacons.map((b) => tl(b.key)));
      await expect(beacons.chargeSilent(agg.target, r.aggId)).to.be.revertedWithCustomError(keeper, "BadParams");   // not yet
      await time.increase(121);
      await drv.answerBeacon(r, 1);                                            // too late: still silent for the stage
      for (const b of r.beacons.slice(2)) expect(await keeper.isFrozen(b.key)).to.equal(true);
      await agg.connect(stranger).drawJury(r.aggId);
      expect(await phase(r)).to.equal(PH.FAILED);
      await expect(beacons.connect(stranger).chargeSilent(agg.target, r.aggId)).to.emit(beacons, "SilentCharged");
      expect(await tl(r.beacons[0].key)).to.equal(before[0]);                 // answered in time
      for (let i = 1; i < 4; i++) expect(await tl(r.beacons[i].key)).to.equal(before[i] - 400n);
      await expect(beacons.chargeSilent(agg.target, r.aggId)).to.be.revertedWithCustomError(keeper, "BadParams");
    });

    it("a drawn round: the beacons that never answered are charged too, the ones that answered after the quorum are not", async () => {
      const r = await drv.requestOnly();
      await drv.beaconStage(r, { answering: 3 });
      await drv.draw(r, { waitBlocks: 0 });
      expect(await phase(r)).to.equal(PH.COMMIT);
      const before = await Promise.all(r.beacons.map((b) => tl(b.key)));
      await time.increase(121);
      await beacons.chargeSilent(agg.target, r.aggId);
      for (let i = 0; i < 3; i++) expect(await tl(r.beacons[i].key)).to.equal(before[i]);
      expect(await tl(r.beacons[3].key)).to.equal(before[3] - 400n);
    });

    it("a repeat blocks the key, as any score hit", async () => {
      // one arbiter alone in class 7, quorum 1: it is every stage's only beacon
      const solo = (await H.registerArbiters(core, 1, { cls: 7 }))[0];
      await beacons.setParams(1, 1, 120);
      const d7 = new RoundDriver(core, [...arbs, solo], requester, { beacons: true });
      const req = async () => {
        const value = await H.quote(agg, H.MAX_FEE, 0, true);
        await agg.connect(requester).requestAIEvaluationWithApproval(["Qm"], "", 500, H.MAX_FEE, 0, H.BASE_COST, 5, 7, true, H.JURY, { value });
        return { aggId: ethers.zeroPadValue(ethers.toBeHex(await agg.roundCount()), 32), slots: {} };
      };
      for (let i = 0; i < 2; i++) {
        const r = await req();
        await d7.beaconStage(r, { answering: 0 });
        expect(r.beacons.map((b) => b.key)).to.deep.equal([solo.key]);
        await time.increase(121);
        await beacons.chargeSilent(agg.target, r.aggId);
        await keeper.connect(solo.node).answerHealthCall(solo.key, solo.ch.next());   // back up for the next pick
      }
      const v = await keeper.getArbiter(solo.key);
      expect(v.timeliness).to.equal(500n);                                     // reset after the hit
      expect(v.blockedUntil).to.be.greaterThan(BigInt(await time.latest()));
    });

    it("the keeper charges only the caller's own recorded pick, and only after a stage of at least D", async () => {
      const r = await drv.requestOnly();
      await drv.beaconStage(r, { answering: 0 });
      const [keys, atBlock, dl] = await beacons.getBeacons(agg.target, r.aggId);
      const startedAt = dl - 120n;
      await time.increase(121);
      await expect(keeper.connect(stranger).missedBeacons([...keys], atBlock, startedAt, dl))
        .to.be.revertedWithCustomError(keeper, "NotApproved");
      await keeper.setRoles(stranger.address, 2);                             // another ROLE_SELECT holder
      await expect(keeper.connect(stranger).missedBeacons([...keys], atBlock, startedAt, dl))
        .to.be.revertedWithCustomError(keeper, "BadParams");                  // not its pick
      await expect(beacons.chargeSilent(agg.target, ethers.ZeroHash)).to.be.revertedWithCustomError(keeper, "BadParams");   // no stage
      // a stage shorter than the call deadline D cannot be charged
      await beacons.setParams(4, 2, 30);
      const s = await drv.requestOnly();
      await drv.beaconStage(s, { answering: 0 });
      await time.increase(31);
      await expect(beacons.chargeSilent(agg.target, s.aggId)).to.be.revertedWithCustomError(keeper, "BadParams");
    });
  });
});
