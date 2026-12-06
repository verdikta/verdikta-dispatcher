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
  const jury = (N, P = Math.max(2, Math.floor(N * 0.63))) => ({ K: N, M: N, N, P, timeout: 900 });
  const spread = (len) => (s) => Array.from({ length: len }, (_, j) => BigInt(100_000 + ((s * 7919 + j * 104_729) % 800_000)));

  before(async () => {
    core = await H.deployCore();
    ({ agg } = core);
    [, requester] = await ethers.getSigners();
    arbs = await H.registerArbiters(core, 40);
    await core.keeper.setSelection(60, 400, 0);
    await H.installHistory();
  });

  async function round(N, vectors, cidOf) {
    const drv = new RoundDriver(core, arbs, requester, { jury: jury(N) });
    drv.cidOf = cidOf;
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

  // The budget the arbiter's side is built on: ArbiterOperator refuses to start a callback with less
  // than 4,000,000 gas (its MY_MINIMUM_CONSUMER_GAS_LIMIT), and the node's job sends 9,000,000. With
  // the longest CID a reveal may carry (100 characters) on every seat, as with short ones.
  // NOTE, for future consideration (2026-12-06): the margin at N = 27 is thin. Six values with
  // 100-character CIDs measured 3,213,646 gas against the 3,300,000 asserted here (N = 13: 2,488,693;
  // N = 40: 1,752,684). Anything that adds cost to finalization will trip this test. The options
  // then are to cut the kept length at N <= 27 below 6, or to raise this ceiling, which is safe up
  // to about 3.9M (the operator's 4,000,000 less the 1/64 the call keeps back) and needs no
  // redeploy of the operators.
  const longCid = (s) => "Q".repeat(97) + String(100 + s);
  it("the finalizing reveal stays under 3.3M gas at the worst shape of each tier", async () => {
    for (const [N, sent] of [[13, 30], [27, 20], [40, 20]]) {
      for (const cidOf of [undefined, longCid]) {
        const { gas } = await round(N, spread(sent), cidOf);
        console.log(`      N = ${N}, ${cidOf ? "100-character" : "short"} CIDs: ${gas} gas`);
        expect(gas, `N = ${N}, ${sent} values sent`).to.be.lessThan(3_300_000);
      }
    }
  });

  it("values are clamped to 1e12: reveals of 1e34 cannot carry the mean beyond it", async () => {
    // Small's counts (N 4, P 3): two reveals are in every cluster of three
    const drv = new RoundDriver(core, arbs, requester, { jury: { K: 4, M: 4, N: 4, P: 3, timeout: 900 } });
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
  // Review 2026-12-02: the commitment does not cover the CID, so a juror chose it freely at reveal, and
  // it is copied into FulfillAIEvaluation, getEvaluation and the applications' events. A CID of bytes
  // that are not UTF-8 cost nothing (the seat was clustered and paid) and made every ethers reader of
  // those events throw on that log: the bounty server's sync and the stake indexer stopped for good.
  it("a reveal whose CID is not letters and digits is not counted; the same seat can still reveal properly", async () => {
    const { time } = require("@nomicfoundation/hardhat-network-helpers");
    const drv = new RoundDriver(core, arbs, requester, { jury: jury(4) });
    const r = await drv.request();
    await drv.answerAll(r);
    for (const sl of Object.keys(r.slots).map(Number)) await drv.commit(r, sl, H.vec(600_000));
    if (!r.closing) { await time.increase(Number(await agg.tPlus()) + 1); await drv.closeCommits(r); }
    await drv.promote(r);
    const prom = drv.promotedSlots(r);
    const revealed = async (sl) => (Number((await agg.getSlot(r.aggId, sl)).flags) & 8) !== 0;   // S_REVEALED

    // sent as raw bytes in the string's place (the ABI encoding is the same; ethers will not encode them as a string)
    const fulfilRaw = async (s, cidBytes) => {
      const op = await ethers.getContractAt("TestOperator", s.revealReq.operator);
      const data = H.abi.encode(["bytes32", "uint256[]", "bytes"], [s.revealReq.requestId, s.reveal, cidBytes]);
      return (await op.connect(s.arb.node).fulfillOracleRequest2(s.revealReq.requestId, s.revealReq.payment, s.revealReq.callbackAddr,
        s.revealReq.callbackFunctionId, s.revealReq.cancelExpiration, data, { gasLimit: 16_000_000 })).wait();
    };
    const first = r.slots[prom[0]];
    const salt = ethers.toUtf8Bytes(":" + H.saltHex(first.salt));
    for (const body of [[0x51, 0x6d, 0xff, 0xfe], ethers.toUtf8Bytes("QmA,QmB"), ethers.toUtf8Bytes("Qm\"x")]) {
      // TestOperator consumes a request on its first fulfilment, as the real Operator does: each try needs a live one
      const snap = await require("@nomicfoundation/hardhat-network-helpers").takeSnapshot();
      await fulfilRaw(first, ethers.concat([new Uint8Array(body), salt]));
      expect(await revealed(prom[0])).to.equal(false);
      await snap.restore();
    }
    for (let i = 0; i < prom.length && i < 4; i++) await drv.reveal(r, prom[i]);
    expect(await revealed(prom[0])).to.equal(true);
    const [result, cids, valid] = await agg.getEvaluation(r.aggId);          // decodes: every CID in it is plain
    expect(valid).to.equal(true);
    expect(result.length).to.equal(2);
    expect(cids).to.match(/^[0-9A-Za-z]+(,[0-9A-Za-z]+)*$/);
  });
});
