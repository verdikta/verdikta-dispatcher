// RoundGuide.nextStep(aggregator, aggId): the call due on a round now, as calldata anyone may send
// to the aggregator, or what the round waits for (TODO next iteration, item 15). Tested by following
// it on the real contracts: a stranger with nothing but the guide's answer sends each call, the
// arbiters answer, and the round reaches its end. At every look:
//   sound:    a call the guide names passes when sent now, by a stranger;
//   complete: when the guide names a wait, none of the round's five calls passes.
// The view reads the newest block and a transaction lands in the next, so a step that waits for
// a block (the seed's, the promotion's) is named one block after it would first pass.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { mine, time } = require("@nomicfoundation/hardhat-network-helpers");
const H = require("./helpers");
const { RoundDriver } = require("./round");

const CALLS = ["drawJury", "closeCommits", "promote", "settle", "cancelUnsealed"];
const GAS = 16_000_000;

describe("RoundGuide: nextStep", () => {
  let core, agg, keeper, guide, requester, stranger, arbs;

  beforeEach(async () => {
    core = await H.deployCore();
    ({ agg, keeper } = core);
    [, requester, , stranger] = await ethers.getSigners();
    arbs = await H.registerArbiters(core, 12);
    await keeper.setSelection(60, 400, 0);
    await H.installHistory();
    guide = await (await ethers.getContractFactory("RoundGuide")).deploy();
  });

  const passes = async (data) => { try { await stranger.call({ to: agg.target, data, gasLimit: GAS }); return true; } catch { return false; } };

  /** One look: the guide's answer, with the two properties checked. */
  async function look(aggId) {
    const st = await guide.nextStep(agg.target, aggId);
    if (st.data !== "0x") {
      expect(await passes(st.data), `${st.action} passes as sent`).to.equal(true);
      expect(CALLS.map((c) => agg.interface.encodeFunctionData(c, [aggId]))).to.include(st.data);
      if (st.deadline !== 0n) expect(st.deadline).to.be.at.least(BigInt(await time.latest()));
    } else {
      for (const c of CALLS) expect(await passes(agg.interface.encodeFunctionData(c, [aggId])), `${st.action}: ${c} would pass`).to.equal(false);
    }
    return st;
  }

  /**
   * Follow the guide to DONE. A stranger sends each call; the arbiters are played by the driver:
   * `commits` of them commit (0: nobody), and every promoted one reveals.
   * @returns the actions, in order, without repeats of a wait
   */
  async function follow(drv, round, { commits = 4 } = {}) {
    const trace = [];
    let committed = false, revealed = false, beaconsAnswered = false;
    for (let i = 0; i < 40; i++) {
      const st = await look(round.aggId);
      if (trace[trace.length - 1] !== st.action) trace.push(st.action);
      if (st.action === "DONE") return trace;
      const [phase] = await agg.getRoundInfo(round.aggId);
      if (st.data !== "0x") {
        const rcpt = await (await stranger.sendTransaction({ to: agg.target, data: st.data, gasLimit: GAS })).wait();
        // what the arbiters are sent: the commit requests of a draw, the reveal requests of a promotion
        if (st.action === "DRAW" && (await agg.getRoundInfo(round.aggId))[0] === 3n) {
          round.rcpt = rcpt;
          for (const s of await drv._mapRequests(rcpt)) round.slots[s.slot] = { ...s, commitReq: s.req };
        }
        if (st.action === "PROMOTE") for (const r of await drv._mapRequests(rcpt)) round.slots[r.slot].revealReq = r.req;
        continue;
      }
      expect(st.action).to.equal("AWAIT_ORACLE");
      if (phase === 1n || phase === 4n) await mine(1);
      else if (phase === 2n && !beaconsAnswered) {
        const bc = core.beacons;
        const [keys] = await bc.getBeacons(agg.target, round.aggId);
        for (const k of new Set(keys)) { const a = drv.byKey.get(k); await keeper.connect(a.node).answerHealthCall(k, a.ch.next()); }
        beaconsAnswered = true;
        await mine(1);
      } else if (phase === 3n && !committed && commits) {
        await drv.answerAll(round);
        for (let sl = 0; sl < commits; sl++) await drv.commit(round, sl, H.vec(600_000));
        committed = true;
      } else if (phase === 3n && committed) await time.increase(Number(await agg.tPlus()) + 1);
      else if (phase === 5n && !revealed) {
        for (const sl of drv.promotedSlots(round)) await drv.reveal(round, sl);
        revealed = true;
      } else {
        // nothing more for the arbiters to do: the round waits for its deadline, which the guide names
        expect(st.deadline, "the wait names when settle is due").to.not.equal(0n);
        await time.increaseTo(st.deadline + 1n);
      }
    }
    throw new Error(`not done: ${trace.join(" > ")}`);
  }

  const WIDE = H.jury(6, 4, 3, 2, 900);   // a spare seat: four commits wait for T+ and closeCommits

  it("an unknown round is UNKNOWN; the guide holds nothing and answers the set's version", async () => {
    expect([...(await guide.nextStep(agg.target, ethers.ZeroHash))]).to.deep.equal(["UNKNOWN", "0x", 0n]);
    expect(await guide.version()).to.equal(await agg.version());
  });

  it("a whole round: draw, close the commits, promote, and settle once the deadline has passed", async () => {
    const drv = new RoundDriver(core, arbs, requester, { jury: WIDE });
    const round = await drv.requestOnly();
    const first = await look(round.aggId);
    expect([...first]).to.deep.equal(["AWAIT_ORACLE", "0x", 0n]);            // the seed's block is not mined yet
    await mine(2);
    const [, , , , , , , , , , , reqTime] = await agg.getRoundInfo(round.aggId);
    expect([...(await look(round.aggId))]).to.deep.equal(["DRAW", agg.interface.encodeFunctionData("drawJury", [round.aggId]), reqTime + 86400n]);
    const trace = await follow(drv, round);
    expect(trace).to.deep.equal(["DRAW", "AWAIT_ORACLE", "CLOSE_COMMITS", "AWAIT_ORACLE", "PROMOTE", "AWAIT_ORACLE", "SETTLE", "DONE"]);
    expect((await agg.getRoundInfo(round.aggId))[0]).to.equal(7n);            // settled, with a result
    expect((await agg.getEvaluation(round.aggId))[2]).to.equal(true);
  });

  it("CLOSE_COMMITS and PROMOTE carry the round's deadline, and the stranger who promotes is paid", async () => {
    const drv = new RoundDriver(core, arbs, requester, { jury: WIDE });
    const round = await drv.request();
    await drv.answerAll(round);
    for (let sl = 0; sl < 4; sl++) await drv.commit(round, sl, H.vec(600_000));
    expect((await look(round.aggId)).action).to.equal("AWAIT_ORACLE");
    await time.increase(Number(await agg.tPlus()) + 1);
    let dl = (await agg.getRoundInfo(round.aggId))[8];
    expect([...(await look(round.aggId))]).to.deep.equal(["CLOSE_COMMITS", agg.interface.encodeFunctionData("closeCommits", [round.aggId]), dl]);
    await agg.closeCommits(round.aggId);
    await mine(2);
    dl = (await agg.getRoundInfo(round.aggId))[8];
    const st = await look(round.aggId);
    expect([...st]).to.deep.equal(["PROMOTE", agg.interface.encodeFunctionData("promote", [round.aggId]), dl]);
    const before = await agg.ethOwed(stranger.address);
    await stranger.sendTransaction({ to: agg.target, data: st.data, gasLimit: GAS });
    expect(await agg.ethOwed(stranger.address)).to.be.greaterThan(before);
  });

  it("with beacons: the first DRAW starts the stage, the second draws once the values are in", async () => {
    const drv = new RoundDriver(core, arbs, requester, { beacons: true, jury: WIDE });
    const round = await drv.requestOnly();
    await mine(2);
    const trace = await follow(drv, round);
    expect(trace).to.deep.equal(["DRAW", "AWAIT_ORACLE", "DRAW", "AWAIT_ORACLE", "CLOSE_COMMITS", "AWAIT_ORACLE", "PROMOTE", "AWAIT_ORACLE", "SETTLE", "DONE"]);
  });

  it("a round nobody commits to: SETTLE past its deadline, and it has failed", async () => {
    const drv = new RoundDriver(core, arbs, requester);
    const round = await drv.requestOnly();
    await mine(2);
    expect(await follow(drv, round, { commits: 0 })).to.deep.equal(["DRAW", "AWAIT_ORACLE", "SETTLE", "DONE"]);
    expect(await agg.isFailed(round.aggId)).to.equal(true);
  });

  it("a round never drawn: nothing to send for a day, then for as long as its block hash is unread; then CANCEL", async () => {
    const drv = new RoundDriver(core, arbs, requester);
    const sealed = await drv.requestOnly();
    const unsealed = await drv.requestOnly();
    await mine(1);
    await agg.sealSeed(sealed.aggId);
    await time.increase(86400 + 1);
    expect((await look(sealed.aggId)).action).to.equal("CANCEL");            // sealed, undrawn for a day
    expect((await look(unsealed.aggId)).action).to.equal("AWAIT_ORACLE");    // unsealed: only once its hash has left the history
    await mine(8200);
    const st = await look(unsealed.aggId);
    expect([...st]).to.deep.equal(["CANCEL", agg.interface.encodeFunctionData("cancelUnsealed", [unsealed.aggId]), 0n]);
    await stranger.sendTransaction({ to: agg.target, data: st.data, gasLimit: GAS });
    expect((await look(unsealed.aggId)).action).to.equal("DONE");
  });
});
