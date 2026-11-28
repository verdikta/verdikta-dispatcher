// What the aggregator keeps of a reveal (review 2026-11-28, blocker 4).
//  - Values are clamped to 1e12 (it was 1e34: a few counted reveals could put the cluster mean anywhere).
//  - The answer's length is cut to a limit by the round's N: 20 values up to N = 13, 6 up to N = 27,
//    1 above. The N-th counted reveal pays for clustering, which grows with N squared and the length;
//    N and the question are the requester's. Before, N = 40 with 20 values cost 10.1M gas (an arbiter
//    node's job allows 9M), and a reveal of more than 20 values was dropped, which scored its arbiter
//    as a non-revealer.
//  - The cluster's justification CIDs are joined when read (getEvaluation), not stored joined; getResult
//    gives the result without them.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const H = require("./helpers");
const { RoundDriver } = require("./round");

describe("ReputationAggregator: what is kept of a reveal (review 2026-11-28, blocker 4)", function () {
  this.timeout(1_200_000);
  let core, agg, arbs, requester;
  const jury = (N, P = Math.max(2, Math.floor(N * 0.63))) => ({ K: N, M: N, N, P, timeout: 600 });
  const spread = (len) => (s) => Array.from({ length: len }, (_, j) => BigInt(100_000 + ((s * 7919 + j * 104_729) % 800_000)));

  before(async () => {
    core = await H.deployCore();
    ({ agg } = core);
    [, requester] = await ethers.getSigners();
    arbs = await H.registerArbiters(core, 40);
    await core.keeper.setSelection(60, 400, 0);
    await H.installHistory();
  });

  async function round(N, vectors) {
    const drv = new RoundDriver(core, arbs, requester, { jury: jury(N) });
    const r = await drv.fullRound({ vectors, settle: false });
    return { r, drv, gas: Math.max(...drv.gas["finalizing reveal (Nth)"]) };
  }

  for (const [N, sent, kept] of [[4, 25, 20], [13, 21, 20], [14, 20, 6], [27, 7, 6], [28, 2, 1], [40, 20, 1]]) {
    it(`N = ${N}: a ${sent}-value answer is cut to ${kept}, counted, and the round finalizes`, async () => {
      const { r } = await round(N, spread(sent));
      const [result, , valid] = await agg.getEvaluation(r.aggId);
      expect(valid).to.equal(true);
      expect(result.length).to.equal(kept);
      // every counted reveal kept the first `kept` values it sent
      const [first] = await agg.getOutcomeScores(r.aggId, 0);
      expect(first.length).to.equal(N);
      const [last, ok] = await agg.getOutcomeScores(r.aggId, kept - 1);
      expect(ok).to.equal(true);
      expect(last.every((x) => x > 0n)).to.equal(true);
      expect((await agg.getOutcomeScores(r.aggId, kept))[1]).to.equal(false);   // nothing beyond the limit
    });
  }

  it("the finalizing reveal stays under 3.3M gas at the worst shape of each tier", async () => {
    for (const [N, sent] of [[13, 30], [27, 20], [40, 20]]) {
      const { gas } = await round(N, spread(sent));
      expect(gas, `N = ${N}, ${sent} values sent`).to.be.lessThan(3_300_000);
    }
  });

  it("values are clamped to 1e12: reveals of 1e34 cannot carry the mean beyond it", async () => {
    // Small's counts (N 4, P 3): two reveals are in every cluster of three
    const drv = new RoundDriver(core, arbs, requester, { jury: { K: 4, M: 4, N: 4, P: 3, timeout: 600 } });
    const r = await drv.fullRound({ vectors: (s) => (s < 2 ? [10n ** 34n, 0n] : [200_000n, 800_000n]), settle: false });
    const [result] = await agg.getResult(r.aggId);
    expect(result[0] <= 10n ** 12n).to.equal(true);
    const [scores] = await agg.getOutcomeScores(r.aggId, 0);
    expect(scores.filter((x) => x === 10n ** 12n).length).to.equal(2);
    expect(scores.every((x) => x <= 10n ** 12n)).to.equal(true);
  });

  it("getEvaluation joins the cluster's CIDs as the FulfillAIEvaluation event had them; getResult is the same result", async () => {
    for (const N of [4, 13, 27]) {
      const { r, drv } = await round(N, spread(N > 13 ? 1 : 2));
      const [result, cids, valid] = await agg.getEvaluation(r.aggId);
      const [light, valid2] = await agg.getResult(r.aggId);
      expect([valid, valid2]).to.deep.equal([true, true]);
      expect(light).to.deep.equal(result);
      const ev = (await agg.queryFilter(agg.filters.FulfillAIEvaluation(r.aggId)))[0].args;
      expect(cids).to.equal(ev.justifications);
      expect(cids.split(",").length).to.equal(Number((await agg.getJury(r.aggId)).P));
      void drv;
    }
    // an unfinished or unknown round: no result, no CIDs
    expect(await agg.getResult(ethers.zeroPadValue("0xffff", 32))).to.deep.equal([[], false]);
  });
});
