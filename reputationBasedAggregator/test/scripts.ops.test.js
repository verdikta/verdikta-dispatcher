// The v2 operations scripts (scripts/lib/v2-ops.js and the scripts the shell wrappers run:
// single-query, simultaneous-tests, refund, register-oracle, unregister-oracle, monitor-contracts,
// oracle-poller, agg-history, verify-all), against real rounds on the in-process network.
const { expect } = require("chai");
const hre = require("hardhat");
const { ethers } = hre;
const { time, mine } = require("@nomicfoundation/hardhat-network-helpers");
const H = require("./helpers");
const { RoundDriver } = require("./round");
const V2 = require("../scripts/lib/v2-ops");
const { refund } = require("../scripts/refund");
const { registerArbiters } = require("../scripts/register-oracle");
const { unregisterArbiters, resolveKeys } = require("../scripts/unregister-oracle");
const stats = require("../scripts/arbiter-stats");
const { monitor } = require("../scripts/monitor-contracts");
const { poll } = require("../scripts/oracle-poller");
const { history } = require("../scripts/agg-history");
const { diagnose } = require("../scripts/simultaneous-tests");
const { plan } = require("../scripts/verify-all");

describe("v2 operations scripts", function () {
  let core, agg, keeper, beacons, arbs, drv, requester, ctx, lines, log;

  beforeEach(async () => {
    core = await H.deployCore();
    ({ agg, keeper, beacons } = core);
    [, requester] = await ethers.getSigners();
    arbs = await H.registerArbiters(core, 12);
    await keeper.setSelection(60, 400, 0);        // no random probes, so only jurors are called
    await H.installHistory();
    drv = new RoundDriver(core, arbs, requester);
    ctx = { agg, keeper, beacons, provider: ethers.provider, fromBlock: 0 };
    lines = [];
    log = (s) => lines.push(String(s));
  });
  const text = () => lines.join("\n");
  const params = (o = {}) => ({
    cids: ["QmRequestCid"], addendum: "", alpha: 500, maxFee: H.MAX_FEE, minFee: 0n, baseCost: H.BASE_COST,
    scale: 5, cls: 1n, beacons: false, jury: { ...H.JURY }, ...o,
  });

  describe("lib/v2-ops", () => {
    it("reads juries, round ids and job ids as the scripts' settings give them", () => {
      expect(V2.parseJury()).to.deep.equal({ K: 6, M: 5, N: 4, P: 3, timeout: 900 });
      expect(V2.parseJury("Jumbo")).to.deep.equal({ K: 50, M: 38, N: 27, P: 17, timeout: 900 });
      expect(V2.parseJury("8/5/4/3")).to.deep.equal({ K: 8, M: 5, N: 4, P: 3, timeout: 900 });
      expect(V2.parseJury("8/5/4/3/600").timeout).to.equal(600);
      expect(() => V2.parseJury("8/5")).to.throw(/JURY/);
      expect(() => V2.parseJury("8/5/x/3")).to.throw(/JURY/);

      expect(V2.toAggId(ethers, "8")).to.equal("0x" + "0".repeat(63) + "8");
      expect(V2.toAggId(ethers, 300n)).to.equal(ethers.zeroPadValue("0x012c", 32));
      expect(V2.toAggId(ethers, "0x" + "AB".repeat(32))).to.equal("0x" + "ab".repeat(32));
      expect(() => V2.toAggId(ethers, "0x12")).to.throw(/round id/);

      const job = "6e21648549d64004abf5de8bca36671c";
      const id = V2.toJobId(ethers, job);
      expect(id).to.equal(ethers.hexlify(ethers.toUtf8Bytes(job)));
      expect(ethers.dataLength(id)).to.equal(32);
      expect(V2.toJobId(ethers, "6E216485-49d6-4004-abf5-de8bca36671c")).to.equal(id);   // as the node prints it
      expect(V2.toJobId(ethers, id)).to.equal(id);
      expect(V2.jobIdText(ethers, id)).to.equal(job);
      expect(V2.jobIdText(ethers, arbs[0].jobId)).to.equal(arbs[0].jobId);               // not text: left as hex
      expect(() => V2.toJobId(ethers, "abc")).to.throw(/job id/);

      expect(V2.flagNames(1 | 2 | 4 | 8 | 16 | 32, V2.SLOT_FLAGS)).to.deep.equal(["dispatched", "committed", "promoted", "revealed", "counted", "cluster"]);
      expect(V2.flagNames(1 | 16, V2.ARBITER_FLAGS)).to.deep.equal(["registered", "call pending"]);
    });

    it("builds a request from the environment: beacons default on only for a jumbo jury", () => {
      const d = V2.requestParams(ethers, {});
      expect(d).to.include({ alpha: 500, scale: 5, cls: 128n, beacons: false, addendum: "" });
      expect(d.maxFee).to.equal(ethers.parseEther("0.00008"));
      expect(d.minFee).to.equal(0n);
      expect(d.jury.K).to.equal(6);
      expect(V2.requestParams(ethers, { JURY: "jumbo" }).beacons).to.equal(true);
      expect(V2.requestParams(ethers, { JURY: "jumbo", BEACONS: "0" }).beacons).to.equal(false);
      const p = V2.requestParams(ethers, { CLASS: "717", BEACONS: "1", CID: "QmA,QmB", MAX_FEE: "0.0001", MIN_FEE: "0.00003" });
      expect(p).to.include({ cls: 717n, beacons: true });
      expect(p.cids).to.deep.equal(["QmA", "QmB"]);
      expect(p.minFee).to.equal(ethers.parseEther("0.00003"));
    });

    it("connect finds the keeper and JuryBeacons from the aggregator, and refuses an address with no code", async () => {
      const c = await V2.connect(hre, { aggregator: await agg.getAddress(), env: {} });
      expect(await c.keeper.getAddress()).to.equal(await keeper.getAddress());
      expect(await c.beacons.getAddress()).to.equal(await beacons.getAddress());
      expect(await c.keeper.registryLength()).to.equal(12n);                              // a lens view: the merged ABI
      const k = await V2.connect(hre, { env: { KEEPER_ADDRESS: await keeper.getAddress() } });
      expect(k.agg).to.equal(null);
      expect(await k.keeper.getAddress()).to.equal(await keeper.getAddress());
      let err;
      try { await V2.connect(hre, { aggregator: ethers.Wallet.createRandom().address, env: {} }); } catch (e) { err = e; }
      expect(err.message).to.match(/No contract at aggregator/);
    });

    it("sendRequest pays from the caller's credit first, and matches the quote", async () => {
      const a = agg.connect(requester);
      const p = params();
      const required = await V2.quote(a, p);
      expect(required).to.equal(await H.quote(agg, H.MAX_FEE, 0n, false));
      const first = await V2.sendRequest(a, p);
      expect(first.value).to.equal(required);
      expect(first.aggId).to.equal(V2.toAggId(ethers, 1));
      // the draw credits the drawer its reward; the next request draws on it
      await mine(1);
      await V2.sendStep(a, "drawJury", first.aggId);
      const credit = await agg.ethOwed(requester.address);
      expect(credit).to.be.greaterThan(0n);
      const second = await V2.sendRequest(a, p);
      expect(second.value).to.equal(required - credit);
      expect(await agg.ethOwed(requester.address)).to.equal(0n);
    });

    it("nextStep names each step as it falls due through a round with a result", async () => {
      const a = agg.connect(requester);
      const { aggId } = await V2.sendRequest(a, params());
      expect(await V2.nextStep(a, aggId)).to.equal(null);              // block B: the draw needs B+2
      await mine(2);                                                   // a simulation runs on the latest block
      expect(await V2.nextStep(a, aggId)).to.equal("drawJury");
      const round = { aggId, slots: {} };
      await drv.draw(round, { waitBlocks: 0 });
      expect(await V2.nextStep(a, aggId)).to.equal(null);              // commit phase, inside its window
      await drv.answerAll(round);
      for (const sl of [0, 1, 2]) await drv.commit(round, sl, H.vec(600_000));
      await time.increase(Number(await agg.tPlus()) + 1);
      await mine(1);
      expect(await V2.nextStep(a, aggId)).to.equal(null);              // past T+, but fewer than M commits: nothing to close
      for (const sl of [3, 4]) await drv.commit(round, sl, H.vec(600_000));
      if (!round.closing) {
        await mine(1);
        expect(await V2.nextStep(a, aggId)).to.equal("closeCommits");  // M commits after T+: anyone may close
        await V2.sendStep(a, "closeCommits", aggId);
      }
      await mine(2);
      expect(await V2.nextStep(a, aggId)).to.equal("promote");
      await drv.promote(round, { waitBlocks: 0 });
      expect(await V2.nextStep(a, aggId)).to.equal(null);              // reveal phase
      const prom = drv.promotedSlots(round);
      for (let i = 0; i < H.JURY.N; i++) await drv.reveal(round, prom[i]);
      expect(Number((await agg.getRoundInfo(aggId)).phase)).to.equal(V2.PH.FINAL);
      await time.increase(H.JURY.timeout + 1);
      await mine(1);
      expect(await V2.nextStep(a, aggId)).to.equal(null);              // a round with a result is left to settle itself
    });

    it("nextStep ends a silent round with settle after its deadline, and the beacon stage with the second draw", async () => {
      const a = agg.connect(requester);
      const silent = await V2.sendRequest(a, params());
      await mine(1);
      await V2.sendStep(a, "drawJury", silent.aggId);
      await time.increase(H.JURY.timeout + 1);
      await mine(1);
      const seen = [];
      for (let i = 0; i < 4; i++) {
        const fn = await V2.nextStep(a, silent.aggId);
        if (!fn) break;
        seen.push(fn);
        await V2.sendStep(a, fn, silent.aggId);
        await mine(2);
      }
      expect(seen[seen.length - 1]).to.equal("settle");
      expect(Number((await agg.getRoundInfo(silent.aggId)).phase)).to.equal(V2.PH.FAILED);
      expect(await agg.isFailed(silent.aggId)).to.equal(true);

      const flagged = await V2.sendRequest(a, params({ beacons: true }));
      const round = { aggId: flagged.aggId, slots: {} };
      await mine(2);
      expect(await V2.nextStep(a, flagged.aggId)).to.equal("drawJury");
      const bdrv = new RoundDriver(core, arbs, requester, { beacons: true });
      await bdrv.beaconStage(round, { waitBlocks: 0, answering: 0 });
      expect(Number((await agg.getRoundInfo(flagged.aggId)).phase)).to.equal(V2.PH.BEACON);
      expect(await V2.nextStep(a, flagged.aggId)).to.equal(null);      // no values yet: the second draw is too early
      await bdrv.answerBeacon(round, 0);
      await bdrv.answerBeacon(round, 1);
      await mine(2);
      expect(await V2.nextStep(a, flagged.aggId)).to.equal("drawJury");
    });

    it("driveRounds reports a round that finished and one that did not, without sending when told not to", async () => {
      const done = await drv.fullRound({ settle: false });
      const open = await drv.requestOnly();
      const res = await V2.driveRounds(ctx, [
        { aggId: done.aggId, fromBlock: 0, label: "[1] " }, { aggId: open.aggId, fromBlock: 0, label: "[2] " },
      ], { log, send: false, pollMs: 1, maxMs: 50 });
      const a = res.get(done.aggId), b = res.get(open.aggId);
      expect(a).to.include({ ok: true, failed: false, timedOut: false, phase: V2.PH.FINAL });
      expect(a.scores.length).to.equal(2);
      expect(a.justifications).to.match(/QmJustification/);
      expect(b).to.include({ ok: false, failed: false, timedOut: true, phase: V2.PH.DRAW });
      expect(text()).to.match(/\[1\] RESULT/).and.to.match(/\[1\] commit, slot/).and.to.match(/\[2\] request: QmRequestCid/);
      expect(text()).to.not.match(/Payment/);                           // payments are left to agg-history
    });

    it("driveRounds sends the steps of a round nobody else drives, to its failure", async () => {
      const a = agg.connect(requester);
      const { aggId, receipt } = await V2.sendRequest(a, params());
      await mine(2);
      // each poll moves the clock, as time would pass between polls on a live chain
      const provider = new Proxy(ethers.provider, {
        get: (t, k) => (k === "getBlockNumber" ? async () => { await time.increase(400); return t.getBlockNumber(); } : Reflect.get(t, k)),
      });
      const res = (await V2.driveRounds({ agg: a, beacons, provider }, [{ aggId, fromBlock: receipt.blockNumber }], { log, pollMs: 1, maxMs: 20_000 })).get(aggId);
      expect(res.steps[0]).to.equal("drawJury");
      expect(res.steps[res.steps.length - 1]).to.equal("settle");
      expect(res).to.include({ ok: false, failed: true, timedOut: false, phase: V2.PH.FAILED });
      expect(text()).to.match(/jury drawn by/).and.to.match(/FAILED in the commit phase/);
    });
  });

  describe("single-query.js: taking up a round", () => {
    it("drives a round whose draw was never sent, and reports one that is already over", async () => {
      const { resumeRound } = require("../scripts/single-query");
      const a = agg.connect(requester);
      const open = await drv.requestOnly();
      await mine(2);
      const provider = new Proxy(ethers.provider, {
        get: (t, k) => (k === "getBlockNumber" ? async () => { await time.increase(400); return t.getBlockNumber(); } : Reflect.get(t, k)),
      });
      const r = await resumeRound({ agg: a, beacons, provider }, BigInt(open.aggId).toString(), { log, driveOpts: { pollMs: 1, maxMs: 20_000 } });
      expect(r.steps[0]).to.equal("drawJury");                          // nobody answers here, so it ends failed
      expect(r).to.include({ ok: false, failed: true, phase: V2.PH.FAILED });
      expect(text()).to.match(/round 1: awaiting the draw; jury 6\/5\/4\/3/).and.to.match(/No result: the round is failed/);

      lines.length = 0;
      const done = await drv.fullRound();
      const again = await resumeRound({ agg: a, beacons, provider: ethers.provider }, done.aggId, { log, driveOpts: { pollMs: 1, maxMs: 50 } });
      expect(again).to.include({ ok: true, phase: V2.PH.SETTLED });
      expect(again.steps).to.deep.equal([]);
      expect(text()).to.match(/scores: \d+, \d+/);
      // a round nobody sealed within the block-hash history can only be cancelled: it says so and sends nothing
      const lost = await drv.requestOnly();
      await mine(8200);
      lines.length = 0;
      const dead = await resumeRound({ agg: a, beacons, provider: ethers.provider }, lost.aggId, { log });
      expect(dead).to.include({ ok: false, undrawable: true, phase: V2.PH.DRAW });
      expect(text()).to.match(/can never be drawn: its seed was never sealed/);
      expect(Number((await agg.getRoundInfo(lost.aggId)).phase)).to.equal(V2.PH.DRAW);
      let err;
      try { await resumeRound({ agg: a, beacons, provider: ethers.provider }, "99", { log }); } catch (e) { err = e; }
      expect(err.message).to.match(/Round 99 does not exist/);
    });
  });

  describe("refund.js", () => {
    it("settles a failed round that is due and withdraws the requester's credit", async () => {
      const a = agg.connect(requester);
      const round = await drv.request();
      let r = await refund({ agg: a, provider: ethers.provider }, { aggId: BigInt(round.aggId).toString(), log });
      expect(r.settled).to.equal(false);
      expect(text()).to.match(/not due: \d+ s to its deadline/);
      await time.increase(H.JURY.timeout + 1);
      const before = await ethers.provider.getBalance(requester.address);
      r = await refund({ agg: a, provider: ethers.provider }, { aggId: round.aggId, log });
      expect(r.settled).to.equal(true);
      expect(r.withdrawn).to.be.greaterThan(0n);
      expect(await agg.ethOwed(requester.address)).to.equal(0n);
      expect(await agg.isFailed(round.aggId)).to.equal(true);
      // the refund outweighs the gas of the two transactions
      expect(await ethers.provider.getBalance(requester.address)).to.be.greaterThan(before);
      lines.length = 0;
      r = await refund({ agg: a, provider: ethers.provider }, { aggId: round.aggId, log });
      expect(r).to.deep.equal({ settled: false, withdrawn: 0n });
      expect(text()).to.match(/already failed/).and.to.match(/Nothing to withdraw/);
    });

    it("explains a round it cannot settle: unknown, or never drawn", async () => {
      const a = agg.connect(requester);
      await refund({ agg: a, provider: ethers.provider }, { aggId: "99", log });
      expect(text()).to.match(/Round 99 does not exist/);
      const round = await drv.requestOnly();
      await time.increase(H.JURY.timeout + 1);
      await refund({ agg: a, provider: ethers.provider }, { aggId: round.aggId, log });
      expect(text()).to.match(/awaiting the draw: it has no deadline until it is drawn/);
      expect(Number((await agg.getRoundInfo(round.aggId)).phase)).to.equal(V2.PH.DRAW);
    });
  });

  describe("register-oracle.js and unregister-oracle.js", () => {
    let op, opAddr;
    const jobs = ["0857f1e5efb14a96a2bb26b7c8995d80", "effe38857bec4ece8d5d970547250458"];
    beforeEach(async () => {
      const signers = await ethers.getSigners();
      op = await (await ethers.getContractFactory("TestOperator")).deploy(await core.link.getAddress(), core.deployer.address, signers[5].address);
      opAddr = await op.getAddress();
    });

    it("registers each job once, with a head of 0 by default (frozen until the node answers)", async () => {
      const fee = ethers.parseEther("0.00002");
      const balance = await core.token.balanceOf(core.deployer.address);
      const done = await registerArbiters(ctx, { oracle: opAddr, jobIds: jobs, classes: [128n, 717n], fee, log });
      expect(done.length).to.equal(2);
      expect(await core.token.balanceOf(core.deployer.address)).to.equal(balance - 2n * H.STAKE);
      for (const j of jobs) {
        const key = await keeper.keyOf(opAddr, V2.toJobId(ethers, j));
        const a = await V2.readArbiter(keeper, key, await time.latest());
        expect(a).to.include({ status: "frozen (resync)", quality: 500, timeliness: 500, callPending: true });
        expect(await keeper.isEligible(key, H.MAX_FEE)).to.equal(false);     // not drawn until its node answers
        expect(a.classes).to.deep.equal(["128", "717"]);
        expect(a.fee).to.equal(fee);
        expect(a.head).to.equal(ethers.ZeroHash);
        expect(V2.jobIdText(ethers, a.jobId)).to.equal(j);
      }
      expect(text()).to.match(/head 0, frozen until the node's health job answers/);
      lines.length = 0;
      expect(await registerArbiters(ctx, { oracle: opAddr, jobIds: jobs, fee, log })).to.deep.equal([]);
      expect(text()).to.match(/already registered/);
      expect(await keeper.registryLength()).to.equal(14n);
    });

    it("registers a given chain head as selectable at once", async () => {
      const ch = H.makeChain();
      await registerArbiters(ctx, { oracle: opAddr, jobIds: [jobs[0]], classes: [1n], fee: H.FEE, heads: [ch.head], log });
      const key = await keeper.keyOf(opAddr, V2.toJobId(ethers, jobs[0]));
      const a = await V2.readArbiter(keeper, key, await time.latest());
      expect(a.status).to.equal("active");
      expect(a.head).to.equal(ch.head);
      expect(await keeper.isEligible(key, H.MAX_FEE)).to.equal(true);
    });

    it("refuses what the keeper or the aggregator would: a stranger, a fee above the ceiling, bad lists", async () => {
      const why = async (o, c = ctx) => {
        try { await registerArbiters(c, { oracle: opAddr, jobIds: jobs, fee: H.FEE, log, ...o }); } catch (e) { return e.message; }
        return null;
      };
      expect(await why({ fee: (await agg.maxOracleFee()) + 1n })).to.match(/above the aggregator's maxOracleFee/);
      expect(await why({ fee: 0n })).to.match(/FEE must be above 0/);
      expect(await why({ classes: [1n, 2n, 3n, 4n, 5n, 6n] })).to.match(/1 to 5 classes/);
      expect(await why({ heads: [ethers.ZeroHash] })).to.match(/one head per job id/);
      expect(await why({ jobIds: [] })).to.match(/No job ids/);
      expect(await why({ oracle: requester.address })).to.match(/No contract at operator/);
      expect(await why({}, { agg, keeper: keeper.connect(requester) })).to.match(/neither the operator's owner .* nor the keeper's owner/);
      expect(await keeper.registryLength()).to.equal(12n);
    });

    it("leaves in two steps the unbonding period apart, and sends nothing without send", async () => {
      await registerArbiters(ctx, { oracle: opAddr, jobIds: jobs, classes: [1n], fee: H.FEE, heads: [H.makeChain().head, H.makeChain().head], log });
      const keys = [];
      for (const j of jobs) keys.push(await keeper.keyOf(opAddr, V2.toJobId(ethers, j)));
      const status = async (k) => (await V2.readArbiter(keeper, k, await time.latest())).status;

      let r = await unregisterArbiters(ctx, { keys, log });
      expect(r.map((x) => [x.action, x.sent])).to.deep.equal([["requestExit", false], ["requestExit", false]]);
      expect(text()).to.match(/Nothing was sent: set SEND=1/);
      expect(await status(keys[0])).to.equal("active");

      r = await unregisterArbiters(ctx, { keys, send: true, log });
      expect(r.every((x) => x.action === "requestExit" && x.sent)).to.equal(true);
      expect(await status(keys[0])).to.equal("exiting");
      expect(await keeper.isEligible(keys[0], H.MAX_FEE)).to.equal(false);

      lines.length = 0;
      r = await unregisterArbiters(ctx, { keys, send: true, log });
      expect(r.every((x) => x.action === null)).to.equal(true);
      expect(text()).to.match(/exiting; completeExit is allowed in \d+ s/);

      await time.increase(Number(await keeper.unbondingPeriod()) + 1);
      const balance = await core.token.balanceOf(core.deployer.address);
      r = await unregisterArbiters(ctx, { keys, send: true, log });
      expect(r.every((x) => x.action === "completeExit" && x.sent)).to.equal(true);
      expect(await core.token.balanceOf(core.deployer.address)).to.equal(balance + 2n * H.STAKE);
      expect(await status(keys[0])).to.equal("removed");

      lines.length = 0;
      r = await unregisterArbiters(ctx, { keys, send: true, log });
      expect(r.every((x) => x.action === null)).to.equal(true);
      expect(text()).to.match(/not registered/);
    });
  });

  describe("unregister-oracle.js: naming the arbiters", () => {
    it("finds them by key, by operator and job id, or by class, and skips one the caller may not remove", async () => {
      const [, , , stranger] = await ethers.getSigners();
      expect(await resolveKeys(ctx, { keys: ["0x01"] })).to.deep.equal(["0x01"]);
      expect((await resolveKeys(ctx, { cls: 1 })).sort()).to.deep.equal(arbs.map((a) => a.key).sort());
      expect(await resolveKeys(ctx, { cls: "1", oracle: arbs[3].opAddr })).to.deep.equal([arbs[3].key]);
      const why = async (o) => { try { await resolveKeys(ctx, o); } catch (e) { return e.message; } return null; };
      expect(await why({ cls: 9 })).to.match(/No registered arbiter of class 9/);
      expect(await why({})).to.match(/Name the arbiters/);
      expect(await why({ oracle: arbs[0].opAddr })).to.match(/No arbiters named/);
      expect(await why({ oracle: "0x12" })).to.match(/Not an address/);

      // one that has left is no longer of its class
      await keeper.requestExit(arbs[0].key);
      await time.increase(Number(await keeper.unbondingPeriod()) + 1);
      await keeper.completeExit(arbs[0].key);
      expect((await resolveKeys(ctx, { cls: 1 })).length).to.equal(11);

      // a stranger is refused by the keeper for each, and the list goes on
      const r = await unregisterArbiters({ keeper: keeper.connect(stranger), provider: ethers.provider }, { keys: [arbs[1].key, arbs[2].key], send: true, log });
      expect(r.map((x) => [x.sent, x.refused])).to.deep.equal([[false, "NotArbiterOwner"], [false, "NotArbiterOwner"]]);
      expect(text()).to.match(/requestExit refused: NotArbiterOwner/);
      expect((await V2.readArbiter(keeper, arbs[1].key, await time.latest())).status).to.equal("active");
    });
  });

  describe("arbiter-stats.js", () => {
    it("collects v2 rounds (jury, seats, commits, decoded reveals, the registry) and fits them", async () => {
      const first = await ethers.provider.getBlockNumber();
      const a = await drv.fullRound({ vectors: (sl) => H.vec(700_000 + sl * 10_000) });
      const b = await drv.fullRound({ vectors: (sl) => H.vec(700_000 + sl * 10_000) });
      // a round that fails in its reveal phase: one reveal of the four it needs
      const c = await drv.request();
      await drv.answerAll(c);
      for (const sl of [0, 1, 2, 3, 4]) await drv.commit(c, sl, H.vec(600_000));
      if (!c.closing) { await time.increase(Number(await agg.tPlus()) + 1); await drv.closeCommits(c); }
      await drv.promote(c);
      await drv.reveal(c, drv.promotedSlots(c)[0]);
      await time.increase(H.JURY.timeout + 1);
      await drv.settle(c);

      const data = await stats.collectData({
        provider: ethers.provider, agg, keeper, registryFromBlock: 0, network: "hardhat",
        fromBlock: first, toBlock: await ethers.provider.getBlockNumber(), log,
      });
      expect(data.meta.version).to.equal(2);
      expect(data.config).to.include({ k: "6", m: "5", n: "4", p: "3", timeout: "900", bonus: "10", shortlistSize: "60", pointsCap: "1000" });
      expect(data.juries).to.deep.equal({ "6/5/4/3/900": 3 });
      expect(data.registry.length).to.equal(12);
      expect(data.registry[0]).to.include.keys("oracle", "jobId", "key", "classes", "active", "quality", "timeliness", "fee");
      expect(data.rounds.length).to.equal(3);
      const by = Object.fromEntries(data.rounds.map((r) => [r.aggId, r]));
      for (const round of [a, b]) {
        const r = by[round.aggId.toLowerCase()];
        expect(r.selected.length).to.equal(6);
        expect(r.commits.length).to.equal(5);                 // 6/5: the 5th commit closes the phase (M+ = 5)
        expect(r.reveals.length).to.equal(5);
        expect(r.reveals.filter((v) => v.late).length).to.equal(1);
        expect(r.fulfilled.aggregated.length).to.equal(2);
        expect(r.drawTs).to.be.at.least(r.reqTs);
        expect(r.timedOut).to.equal(undefined);
        for (const v of r.reveals) {
          const s = round.slots[v.slot];
          expect(v.scores).to.deep.equal(s.reveal.map(String));           // decoded from the operator's transaction
          expect(v.operator).to.equal(s.arb.opAddr);
          expect(v.requestId).to.equal(s.revealReq.requestId.toLowerCase());
        }
        for (const x of r.selected) {
          expect(x.oracle).to.equal(round.slots[x.slot].arb.opAddr);
          expect(x.jobId).to.equal(round.slots[x.slot].arb.jobId);
        }
        expect(r.selected.filter((x) => x.flags & 4).length).to.equal(5);  // the promoted seats
      }
      const failed = by[c.aggId.toLowerCase()];
      expect(failed).to.include({ failedPhase: "reveal", timedOut: true });
      expect(failed.fulfilled).to.equal(undefined);
      expect(failed.commits.length).to.equal(5);
      expect(failed.reveals.length).to.equal(1);

      lines.length = 0;
      const res = stats.analyze({ dataObject: JSON.parse(JSON.stringify(data, (_, v) => (typeof v === "bigint" ? v.toString() : v))), class: 1, alpha: 500, "outcome-index": 0, "min-obs": 1, "min-rep-dof": 1, top: 5, log });
      expect(res.observations).to.equal(11);
      expect(res.outcomes).to.deep.equal({ finalized: 2, commitTimeout: 0, revealTimeout: 1 });
      expect(res.params).to.include({ k_commit_poll: 6, m_reveal: 5, n_required: 4, p_cluster: 3, bonus_factor: 1, response_timeout_s: 900, shortlist_size: 60 });
      // the failed round cost its silent seats their standing: only arbiters still active count
      const active = data.registry.filter((o) => o.active).length;
      expect(active).to.be.within(1, 12);
      expect(res.params.eligible_oracles).to.equal(active);
      // every arbiter is at the starting scores or a little above: the keeper's 1000..2000 reputation factor
      expect(res.params.min_score_for_selection).to.be.within(1000, 2000);
      expect(res.params.max_score_for_selection).to.be.within(res.params.min_score_for_selection, 2000);
      expect(text()).to.match(/rounds: 2 finalized, 0 commit timeouts, 1 reveal timeouts/);
      // four of the five promoted seats of the failed round never revealed
      expect(text()).to.match(/reveal 80\.0% in reveal-timeout rounds/);

      let err;
      try { stats.analyze({ dataObject: { meta: {}, rounds: [] }, log }); } catch (e) { err = e; }
      expect(err.message).to.match(/collected from a v1 aggregator/);
    });
  });

  describe("monitor-contracts.js and oracle-poller.js", () => {
    it("monitor reports the parameters, the wiring, the arbiters by status and each class", async () => {
      await drv.fullRound();
      const out = await monitor(ctx, { log });
      expect(out.rounds).to.equal(1);
      expect(out.wired).to.equal(true);
      expect(out.arbiters.length).to.equal(12);
      expect(out.arbiters.every((a) => a.status === "active")).to.equal(true);
      expect(out.classes["1"]).to.deep.equal({ slots: 12, listed: 12, ghosts: 0, eligible: 12 });
      const t = text();
      expect(t).to.match(/limits: juries up to K = \d+, timeouts up to \d+ s, T\+ \d+ s/);
      expect(t).to.match(/approves this aggregator/).and.to.not.match(/DOES NOT APPROVE|NO SELECT ROLE|PAUSED/);
      expect(t).to.match(/JuryBeacons 0x[0-9a-fA-F]{40}: 4 polled, first 2 used, 120 s/);
      expect(t).to.match(/points: start 500, cap 1000/);
      expect(t).to.match(/Arbiters: 12 in the registry, 12 ever registered \(12 active\)/);
      expect(t).to.match(/class 1: 12 listed in 12 slots, 12 eligible at the fee ceiling/);
    });

    it("monitor names broken wiring and a paused aggregator", async () => {
      await keeper.setApproved(await agg.getAddress(), false);
      await keeper.setRoles(await beacons.getAddress(), 0);
      await agg.pause();
      const out = await monitor(ctx, { log });
      expect(out.wired).to.equal(false);
      expect(text()).to.match(/PAUSED/).and.to.match(/DOES NOT APPROVE this aggregator/).and.to.match(/HAS NO SELECT ROLE at the keeper/);
    });

    it("the poller gives each arbiter's status: frozen on a missed health call, paused, and left", async () => {
      const round = await drv.request();
      const slots = Object.values(round.slots);
      const silent = slots[0].arb.key;
      await drv.answerAll(round, [slots[0].slot]);
      await time.increase(Number(await keeper.callDeadline()) + 1);
      const idle = arbs.find((a) => !slots.some((s) => s.arb.key === a.key));
      await keeper.setPaused(idle.key, true);

      const all = await poll(ctx, { log });
      expect(all.length).to.equal(12);
      const by = Object.fromEntries(all.map((a) => [a.key, a]));
      expect(by[silent]).to.include({ status: "frozen", callPending: true });
      expect(by[idle.key].status).to.equal("paused");
      expect(by[slots[1].arb.key]).to.include({ status: "active", callPending: false });
      expect(text()).to.match(/FROZEN; quality 500/).and.to.match(/CALL PENDING, sent \d+ s ago/).and.to.match(/10 active/);

      expect((await poll(ctx, { cls: 2, log })).length).to.equal(0);
      expect((await poll(ctx, { oracle: idle.opAddr, log })).map((a) => a.key)).to.deep.equal([idle.key]);

      await keeper.requestExit(idle.key);
      await time.increase(Number(await keeper.unbondingPeriod()) + 1);
      await keeper.completeExit(idle.key);
      expect((await poll(ctx, { log })).length).to.equal(11);
      const withGone = await poll(ctx, { all: true, log });
      expect(withGone.find((a) => a.key === idle.key).status).to.equal("removed");
    });
  });

  describe("agg-history.js and the round diagnosis", () => {
    it("tells a finished round: events in order, every slot, the result", async () => {
      const round = await drv.fullRound();
      const h = await history(ctx, BigInt(round.aggId).toString(), { log });
      expect(h.phase).to.equal(V2.PH.SETTLED);
      expect(h.result.scores.length).to.equal(2);
      expect(h.summary).to.include({ dispatched: 6, committed: 5, promoted: 5, revealed: 5 });
      const names = h.events.map((x) => x.e.name);
      for (const n of ["RequestAIEvaluation", "JuryDrawn", "CommitReceived", "CommitPhaseComplete", "RevealReceived", "FulfillAIEvaluation", "RoundSettled"]) {
        expect(names, n).to.include(n);
      }
      expect(names.indexOf("JuryDrawn")).to.be.lessThan(names.indexOf("CommitReceived"));
      expect(names.indexOf("CommitPhaseComplete")).to.be.lessThan(names.indexOf("FulfillAIEvaluation"));
      const t = text();
      expect(t).to.match(/Round 1 \(0x0+1\): settled/);
      expect(t).to.match(/jury 6\/5\/4\/3, timeout 900 s/);
      expect(t).to.match(/commits 5\/6, promoted 5\/5, reveals 5 \(needs 4\)/);
      expect(t).to.match(/reveal, slot \d+ \(after the result: (close|off|far)\)/);
      expect(t).to.match(/dispatched, committed, promoted, revealed, counted, cluster {2}\[close\]/);
      expect(t).to.match(/Result: \d+, \d+/);
      expect((t.match(/^\s+\d+ {2}0x[0-9a-fA-F]{40} job /gm) || []).length).to.equal(6);
    });

    it("tells a beacon round's beacons, and a failed round's silent slots", async () => {
      const bdrv = new RoundDriver(core, arbs, requester, { beacons: true });
      const flagged = await bdrv.fullRound({ settle: false });
      const h = await history(ctx, flagged.aggId, { log });
      expect(h.events.filter((x) => x.e.name === "BeaconCalled").length).to.equal(4);
      expect(h.events.filter((x) => x.e.name === "BeaconPayment").length).to.equal(2);
      expect(text()).to.match(/beacon stage started: 4 beacons called/).and.to.match(/Beacons: 4 called, ready; 2 value\(s\) used/);

      lines.length = 0;
      const round = await drv.request();
      await drv.answerAll(round);
      for (const sl of [0, 1, 2, 3, 4]) await drv.commit(round, sl, H.vec(600_000));
      if (!round.closing) { await time.increase(Number(await agg.tPlus()) + 1); await drv.closeCommits(round); }
      await drv.promote(round);
      const prom = drv.promotedSlots(round);
      await drv.reveal(round, prom[0]);
      await time.increase(H.JURY.timeout + 1);
      await drv.settle(round);
      const f = await history(ctx, round.aggId, { log, all: true });
      expect(f.phase).to.equal(V2.PH.FAILED);
      expect(f.result).to.equal(null);
      expect(f.summary.noCommit.map((s) => s.i)).to.deep.equal([5]);
      expect(f.summary.noReveal.length).to.equal(H.JURY.M - 1);
      expect(text()).to.match(/No result: failed in the reveal phase/).and.to.match(/no commit from slot 5/).and.to.match(/no reveal from slot/);

      lines.length = 0;
      await diagnose(agg, keeper, round.aggId, log);
      expect(text()).to.match(/round \d+: failed/).and.to.match(/commits 5\/6, promoted 5\/5, reveals 1 \(needs 4\)/);
      expect((text().match(/no reveal: slot/g) || []).length).to.equal(H.JURY.M - 1);
      expect(text()).to.match(/no commit: slot 5 0x/);

      let err;
      try { await history(ctx, "77", { log }); } catch (e) { err = e; }
      expect(err.message).to.match(/Round 77 does not exist/);
    });
  });

  describe("verify-all.js", () => {
    it("plans all six contracts from the deployment records, with the aggregator's libraries and the keeper's lens", async () => {
      const rec = {
        AggregatorLib: { address: "0x" + "a1".repeat(20) }, ScoringLib: { address: "0x" + "a2".repeat(20) },
        ReputationAggregator: { address: "0x" + "a3".repeat(20), args: ["0x" + "11".repeat(20), ethers.ZeroAddress] },
        ReputationKeeper: { address: "0x" + "a4".repeat(20), args: ["0x" + "22".repeat(20)] },
        JuryBeacons: { address: "0x" + "a5".repeat(20), args: ["0x" + "a4".repeat(20)] },
      };
      const deployments = { getOrNull: async (n) => rec[n] || null };
      const lens = "0x" + "a6".repeat(20);
      const { contracts, missing } = await plan(deployments, async () => lens);
      expect(missing).to.deep.equal([]);
      expect(contracts.map((c) => c.name)).to.deep.equal(["AggregatorLib", "ScoringLib", "ReputationAggregator", "ReputationKeeper", "ReputationKeeperLens", "JuryBeacons"]);
      const by = Object.fromEntries(contracts.map((c) => [c.name, c]));
      expect(by.ReputationAggregator.libraries).to.deep.equal({
        "contracts/AggregatorLib.sol:AggregatorLib": rec.AggregatorLib.address, "contracts/ScoringLib.sol:ScoringLib": rec.ScoringLib.address,
      });
      expect(by.ReputationAggregator.args).to.deep.equal(rec.ReputationAggregator.args);
      expect(by.ReputationKeeperLens).to.include({ address: lens, fqn: "contracts/ReputationKeeperLens.sol:ReputationKeeperLens" });
      expect(by.JuryBeacons.args).to.deep.equal(rec.JuryBeacons.args);
      // every planned contract is one the size test knows as deployable
      for (const c of contracts) expect(() => hre.artifacts.readArtifactSync(c.name)).to.not.throw();

      // the round guide is planned when it was deployed, and is not missed when it was not
      rec.RoundGuide = { address: "0x" + "a7".repeat(20) };
      const withGuide = await plan(deployments, async () => lens);
      expect(withGuide.missing).to.deep.equal([]);
      expect(withGuide.contracts[6]).to.deep.include({ name: "RoundGuide", address: rec.RoundGuide.address, fqn: "contracts/RoundGuide.sol:RoundGuide" });
      delete rec.RoundGuide;

      delete rec.JuryBeacons;
      const partial = await plan(deployments, async () => lens);
      expect(partial.missing).to.deep.equal(["JuryBeacons"]);
      expect(partial.contracts.length).to.equal(5);
    });
  });
});
