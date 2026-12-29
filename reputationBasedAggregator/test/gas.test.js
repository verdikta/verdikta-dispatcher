// Gas and cost benchmark for the v2 example contracts (TODO items 14 and 15): full rounds for the
// bounty classes against a 300-arbiter pool, with every transaction checked against the
// 16,777,216 per-transaction gas cap (EIP-7825), plus selection cost against pool size and the
// clustering cost at option A size.
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time, mine, takeSnapshot } = require("@nomicfoundation/hardhat-network-helpers");
const H = require("./helpers");
const { RoundDriver } = require("./round");

const TX_CAP = 16_777_216;
const ETH_USD = 2287;
const GWEI = [0.006, 0.05];        // typical Base base fee, and a congested 8x case
const usd = (gas, gwei) => gas * gwei * 1e-9 * ETH_USD;

// item 15's classes; T+ = 155 s, item 14's measured value. Jumbo runs with and without item 9's beacons
const CLASSES = [
  { name: "Small (6/5/4/3)", K: 6, M: 5, N: 4, P: 3, timeout: 900, tPlus: 155 },
  { name: "Medium (8/5/4/3)", K: 8, M: 5, N: 4, P: 3, timeout: 900, tPlus: 155 },
  { name: "Large (21/16/13/10)", K: 21, M: 16, N: 13, P: 10, timeout: 900, tPlus: 155 },
  { name: "Jumbo (50/38/27/17), no beacons", K: 50, M: 38, N: 27, P: 17, timeout: 900, tPlus: 155 },
  { name: "Jumbo (50/38/27/17), beacons (4 polled, first 2 used)", K: 50, M: 38, N: 27, P: 17, timeout: 900, tPlus: 155, beacons: true },
  { name: "Jumbo (50/38/27/17), beacons, one-number answers", K: 50, M: 38, N: 27, P: 17, timeout: 900, tPlus: 155, beacons: true, scalar: true },
  { name: "Jumbo (50/38/27/17), 20-outcome answers (the most a reveal may hold)", K: 50, M: 38, N: 27, P: 17, timeout: 900, tPlus: 155, outcomes: 20 },
];
const mPlus = (c) => (c.K === c.M ? c.K : c.K - Math.max(1, Math.floor((c.K - c.M) / 2)));
const vecs = (sl) => H.vec(600_000 + (sl % 5) * 10_000);
const scalars = (sl) => [BigInt(600_000 + (sl % 5) * 10_000)];   // one-number answers (exact 1-D cluster)
const wide = (sl) => Array.from({ length: 20 }, (_, k) => BigInt(780_000 + ((sl * 7919 + k * 104729) % 60_000)));

function stats(xs) {
  const s = [...xs].sort((a, b) => a - b);
  return { n: s.length, min: s[0], med: s[Math.floor(s.length / 2)], max: s[s.length - 1], sum: s.reduce((a, b) => a + b, 0) };
}

describe("gas and cost (300-arbiter pool)", function () {
  this.timeout(1_800_000);
  let core, arbs, requester;
  const report = [];

  before(async () => {
    core = await H.deployCore();
    requester = (await ethers.getSigners())[1];
    arbs = await H.registerArbiters(core, 300);
  });

  for (const c of CLASSES) {
    it(`${c.name}: full rounds stay under the per-tx cap`, async () => {
      await core.agg.setLimits(50, 3600, c.tPlus);
      const drv = new RoundDriver(core, arbs, requester, { beacons: !!c.beacons, jury: H.jury(c.K, c.M, c.N, c.P, c.timeout) });
      // three complete rounds, each settled explicitly after its deadline
      const vv = c.scalar ? scalars : c.outcomes ? wide : vecs;
      for (let i = 0; i < 3; i++) await drv.fullRound({ vectors: vv });
      // worst-case request: two due rounds in the queue that this request must settle
      for (let i = 0; i < 2; i++) await drv.fullRound({ settle: false, vectors: vv });
      await time.increase(c.timeout + 1);
      const r = await drv.requestOnly({ kind: "request (escrow) + settle 2 rounds" });
      expect(r.reqRcpt.logs.filter((l) => l.topics[0] === core.agg.interface.getEvent("RoundSettled").topicHash).length).to.equal(2);

      const rows = {};
      for (const [k, xs] of Object.entries(drv.gas)) {
        rows[k] = stats(xs);
        expect(rows[k].max).to.be.lessThan(TX_CAP);
      }
      report.push({ cls: c, rows });
    });
  }

  // The owner's check before raising `dispatchGas` or `maxJury` (docs/contracts/reputation-aggregator.md,
  // "Changing dispatchGas or maxJury"): the draw is ONE transaction, K requests each with the
  // `dispatchGas` stipend, and an operator may burn its whole stipend. A draw that cannot fit can only
  // be cancelled, its prepay going to the arbiter pool. Owner decision 2026-11-30: no bound in the
  // contract (both setters are the owner's); this test is the guard. It measures the honest Jumbo
  // draw and how many stipend-burning seats still fit, and fails if either margin shrinks.
  const HONEST_DRAW_BUDGET = 14_000_000;   // the honest Jumbo draw must stay below this
  const MIN_BURNING_SEATS = 25;            // this many seats burning their stipend must still fit (of 50)
  // To try a setting before making it live: DISPATCH_GAS=400000 MAX_JURY_K=50 npx hardhat test test/gas.test.js --grep headroom
  const TRY_DISPATCH_GAS = BigInt(process.env.DISPATCH_GAS || 250_000);
  for (const beacons of [false, true]) {
    it(`Jumbo draw headroom, ${beacons ? "with" : "without"} beacons`, async () => {
      expect(await core.agg.dispatchGas()).to.equal(250_000n);   // the deployed default
      const snapAll = await takeSnapshot();                       // a trial value must not reach the other tests
      if (TRY_DISPATCH_GAS !== 250_000n) {
        await core.agg.setParams(await core.agg.bonusFactor(), await core.agg.settlePerRequest(), TRY_DISPATCH_GAS,
          await core.agg.spreadFloor(), await core.agg.maxOracleFee());
      }
      await core.agg.setLimits(50, 3600, 155);
      const drv = new RoundDriver(core, arbs, requester, { beacons, jury: H.jury(50, 38, 27, 17, 900) });
      const r = await drv.requestOnly();
      if (beacons) await drv.beaconStage(r); else await mine(1);
      const base = await takeSnapshot();
      const drawNow = () => core.agg.connect(requester).drawJury(r.aggId, { gasLimit: TX_CAP });
      const skippedIn = (rc) => rc.logs.filter((l) => l.topics[0] === core.agg.interface.getEvent("SlotSkipped").topicHash).length;

      const rc0 = await (await drawNow()).wait();
      const honest = Number(rc0.gasUsed);
      expect(skippedIn(rc0)).to.equal(0);
      const ops = [];
      for (let i = 0; i < 50; i++) ops.push(drv.byKey.get((await core.agg.getSlot(r.aggId, i)).key).op);
      await base.restore();

      // the draw with the first n seats' operators burning their stipend: its gas, or null if it cannot fit
      const withBurners = async (n) => {
        const snap = await takeSnapshot();
        for (const op of ops.slice(0, n)) await op.setBomb(true);
        let gas = null;
        try {
          const rc = await (await drawNow()).wait();
          expect(skippedIn(rc)).to.equal(n);
          gas = Number(rc.gasUsed);
        } catch (e) {
          expect(String(e.message)).to.match(/OutOfGas|out of gas|reverted/i);
        }
        await snap.restore();
        return gas;
      };
      // three draws only: each burning draw is heavy for the test node (it traces every burned step)
      const g10 = await withBurners(10);
      if (g10 === null) {
        await snapAll.restore();
        expect.fail(`dispatchGas ${TRY_DISPATCH_GAS}: honest draw ${honest.toLocaleString()} gas, and not even 10 stipend-burning seats fit`);
      }
      const perSeat = Math.round((g10 - honest) / 10);
      const gMin = await withBurners(MIN_BURNING_SEATS);
      const lo = Math.min(50, Math.floor((TX_CAP - honest) / perSeat));   // estimate from the two figures
      await snapAll.restore();
      console.log(`      dispatchGas ${TRY_DISPATCH_GAS.toLocaleString()}: honest draw ${honest.toLocaleString()} gas (${(TX_CAP - honest).toLocaleString()} below the cap); ` +
        `a seat that burns its stipend adds ~${perSeat.toLocaleString()}; ${MIN_BURNING_SEATS} such seats ` +
        `${gMin === null ? "do NOT fit" : `fit (${gMin.toLocaleString()} gas)`}; by these figures about ${lo} of 50 would`);
      expect(gMin, `${MIN_BURNING_SEATS} burning seats must fit`).to.not.equal(null);
      report.headroom = report.headroom || {};
      report.headroom[beacons ? "beacons" : "plain"] = { honest, perSeat, fits: lo };
      expect(honest).to.be.lessThan(HONEST_DRAW_BUDGET);
    });
  }

  it("selection cost does not grow with the pool (300 vs 3,000 arbiters, K = 50)", async () => {
    // selection alone (keeper.selectArbiters from an approved caller): drawJury's dispatch cost depends
    // on whether operator contracts are already warm, which says nothing about the pool size
    const c = CLASSES[3];
    const [deployer] = await ethers.getSigners();
    const out = {};
    for (const [label, n] of [["300", 300], ["3,000", 3000]]) {
      const cc = await H.deployCore({ withAggregator: false });
      await H.registerArbiters(cc, n, { jobsPerOperator: 10 });
      await cc.keeper.setApproved(deployer.address, true);
      await ethers.provider.send("evm_mine", []);
      const b = await ethers.provider.getBlock((await ethers.provider.getBlockNumber()) - 1);
      const sp = { count: c.K, alpha: 500, maxFee: H.MAX_FEE, minFee: 0, estimatedBaseCost: H.BASE_COST, maxFeeBasedScalingFactor: 5, requestedClass: 1, excluded: 0 };
      const g = [];
      for (let i = 0; i < 5; i++) {
        g.push(Number(await cc.keeper.selectArbiters.estimateGas(sp, ethers.hexlify(ethers.randomBytes(32)), b.number, b.timestamp)));
      }
      out[label] = stats(g);
    }
    console.log(`\n      K=50 selectArbiters gas, pool 300: median ${out["300"].med.toLocaleString()}; pool 3,000: median ${out["3,000"].med.toLocaleString()}`);
    expect(out["3,000"].med).to.be.lessThan(out["300"].med * 1.1);
    report.selection = out;
  });

  it("clustering at N = 27, P = 17: ScoringLib vs today's AggregatorLib", async () => {
    const v = Array.from({ length: 27 }, (_, i) => [BigInt(55 + (i * 7) % 11), BigInt(45 - (i * 7) % 11)]);
    const g1 = Number(await core.aggLib.findBestCluster.estimateGas(v, v.map((_, i) => i), 17));
    const g2 = Number(await core.scoring.bestCluster.estimateGas(v, 17));
    const g3 = Number(await core.scoring.classify.estimateGas(v, 3));
    console.log(`      findBestCluster (today) ${g1.toLocaleString()} gas; bestCluster (v2) ${g2.toLocaleString()} gas; classify ${g3.toLocaleString()} gas (each incl. 21k call base)`);
    expect(g2).to.be.lessThan(g1);
    report.cluster = { today: g1, v2: g2, classify: g3 };
  });

  after(() => {
    const payer = (k) =>
      k.startsWith("request") ? "requester" :
      k.startsWith("drawJury (start") ? "requester (no reward)" :
      k.startsWith("drawJury") ? "requester (rewarded 2 x fee)" :
      k.startsWith("settle") ? "anyone (or the next request)" :
      k.startsWith("promote") ? "anyone (rewarded 1 x fee)" : k.startsWith("closeCommits") ? "anyone" : "arbiter node";
    console.log("\n      ===== gas per transaction (median / max) and cost at 0.006 gwei, ETH $" + ETH_USD + " =====");
    for (const { cls, rows } of report) {
      console.log(`\n      ${cls.name}`);
      let roundTotal = 0;
      for (const [k, s] of Object.entries(rows)) {
        console.log(`        ${k.padEnd(30)} n=${String(s.n).padStart(4)}  median ${String(s.med.toLocaleString()).padStart(11)}  max ${String(s.max.toLocaleString()).padStart(11)}  ($${usd(s.max, GWEI[0]).toFixed(4)})  paid by ${payer(k)}`);
      }
      // one round's total: request + K answers + M+ commits (the last closes) + K - M+ ignored commits
      // + promote + M reveals (one finalizing) + settle
      const per = (k, count) => (rows[k] ? rows[k].med * count : 0);
      const mp = mPlus(cls);
      roundTotal = per("request (escrow)", 1) + per("drawJury (start beacons)", 1) + per("beacon answer", 4) +
        per("drawJury (select + dispatch K)", 1) + per("health answer", cls.K) +
        per("commit", mp - 1) + per("closing commit (records C)", 1) + per("ignored commit (after close)", cls.K - mp) +
        per("promote (dispatches M reveals)", 1) +
        per("reveal", cls.N - 1) + per("finalizing reveal (Nth)", 1) + per("late reveal", cls.M - cls.N) + per("settle (applyOutcomes x K)", 1);
      console.log(`        one round, all transactions: ~${Math.round(roundTotal).toLocaleString()} gas = $${usd(roundTotal, GWEI[0]).toFixed(3)} at ${GWEI[0]} gwei, $${usd(roundTotal, GWEI[1]).toFixed(3)} at ${GWEI[1]} gwei`);
    }
  });
});

// The worst draw an exclusion list can cause (TODO, next iteration, item 5): a class of more than
// maxScan arbiters of which most are also in a class the requester excludes, so the scan runs to
// maxScan (400) and nearly every arbiter it visits is checked and left out. Exclusion lists are
// public and anyone may register in any class, so somebody can build this pool against a requester.
// Before the tag word (KeeperState.classTags) the check read each visited arbiter's class list, and
// this draw took 17.4M gas: over the cap, so the round could only be cancelled.
describe("gas: a Jumbo draw whose scan is mostly excluded (420 arbiters of five classes, 360 excluded)", function () {
  this.timeout(1_800_000);
  const EXCLUDED = 555n;
  const MIN_MARGIN = 1_000_000;            // the draw must stay this far under the per-transaction cap
  let core, arbs, requester, fresh;

  before(async () => {
    core = await H.deployCore();
    requester = (await ethers.getSigners())[1];
    // five classes each: class 1, three of its own and, for 360 of the 420, the excluded class
    arbs = await H.registerArbiters(core, 420, {
      classes: (i) => [1, 20_000 + i * 4, 20_001 + i * 4, 20_002 + i * 4, i < 360 ? EXCLUDED : 20_003 + i * 4],
    });
    await core.agg.setLimits(50, 3600, 155);
    // four ids, the one that is held compared last (the check takes the list from its end)
    await core.agg.connect(requester).setExcludedClasses([EXCLUDED, 601n, 602n, 603n]);
    fresh = await takeSnapshot();
  });
  // each case on a pool no draw has touched: a second draw on the same pool costs about 2M less
  afterEach(async () => { await fresh.restore(); });

  for (const beacons of [false, true]) {
    it(`${beacons ? "with" : "without"} beacons: under the cap by ${MIN_MARGIN.toLocaleString()} gas, and no excluded arbiter drawn`, async () => {
      const drv = new RoundDriver(core, arbs, requester, { beacons, jury: H.jury(50, 38, 27, 17, 900) });
      const r = await drv.requestOnly();
      if (beacons) await drv.beaconStage(r); else await mine(1);
      const rc = await (await core.agg.connect(requester).drawJury(r.aggId, { gasLimit: TX_CAP })).wait();
      const gas = Number(rc.gasUsed);
      const out = new Set(arbs.slice(0, 360).map((a) => a.key));
      const seats = [];
      for (let i = 0; i < 50; i++) seats.push((await core.agg.getSlot(r.aggId, i)).key);
      expect(seats.some((k) => out.has(k))).to.equal(false);
      console.log(`      ${beacons ? "with" : "without"} beacons: ${gas.toLocaleString()} gas, ${(TX_CAP - gas).toLocaleString()} below the cap; ` +
        `${new Set(seats).size} arbiters in the 50 seats`);
      expect(gas).to.be.lessThan(TX_CAP - MIN_MARGIN);
    });
  }
});
