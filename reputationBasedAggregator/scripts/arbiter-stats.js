#!/usr/bin/env node
/*  scripts/arbiter-stats.js
    -------------------------------------------------------------------------------------------
    Gather the arbiter statistics that selection_randomness_risk.py needs, from the chain.

    WHAT IT MEASURES (and the Params field each one sets)
      Score model, per assumption B in selection_randomness_risk.py:
          score(arbiter j, submission s, round r) = mu_s + b_j + g_js + e_jsr
            mu_s   nominal value of submission s (honest-population mean)  -> --true for that submission
            b_j    persistent lean of arbiter j (same on every submission) -> sigma_between
            g_js   arbiter x submission interaction (lean that varies by submission)
            e_jsr  run-to-run noise on a repeated identical request          -> sigma_within
        Error predicting j's lean on a new submission from its history       -> sigma_estimate
        g_js and e_jsr can only be separated when the SAME arbiter scored the SAME submission
        more than once. Historical traffic rarely has that; the `poll` command creates it.
      Race / latency (assumption E):
          commit delay (draw -> CommitReceived)           -> honest_commit_median_s, honest_latency_sigma
          reveal delay (reveal dispatch -> reveal)        -> honest_reveal_median_s
          slots that never commit / reveal                -> honest_no_show_prob
      Pool and protocol (assumption D, contract config):
          eligible arbiters for the class, selection-weight range -> eligible_oracles, min/max_score_for_selection
          K, M, N, P (the most common jury), bonus, timeout, shortlist, median fee -> k_commit_poll ... oracle_fee_eth
          block time                                              -> block_time_s

    WHERE THE DATA COMES FROM  (a v2 ReputationAggregator; for v1 use the aggregator-v0.1.0 tag)
      Aggregator events: RequestAIEvaluation, JuryDrawn, CommitReceived, CommitPhaseComplete,
      RevealReceived, FulfillAIEvaluation, EvaluationFailed. Who sat in each slot, and what each
      seat did, is read from getSlot (v2 has no OracleSelected event); the jury from getJury, since
      every request carries its own.
      Reveal SCORES are not in any event: they are decoded from the arbiter's operator transaction
      (ArbiterOperator.fulfillOracleRequestV -> data = abi(bytes32 requestId, uint256[] scores,
      string cid)), the same way reveal-forensics.js does it.
      Registry: the keeper's ArbiterRegistered events, then getArbiter / arbiterClasses per key.

    COMMANDS
      1) collect  - scan a block range and save raw rounds + registry snapshot to a JSON file
         HARDHAT_NETWORK=base node scripts/arbiter-stats.js collect \
             --aggregator 0x<v2 aggregator> --days 30 --out arbiter-data.json
         (--aggregator defaults to AGGREGATOR_ADDRESS, else the deployment record of the network)

      2) poll     - submit the same evaluation(s) repeatedly so arbiters score identical inputs
                    several times (needed to separate noise from interaction). SPENDS ETH:
                    each request escrows maxTotalFee for its jury; the requester is charged the
                    base fee of every drawn arbiter plus bonuses, and the remainder is credited
                    back (ethOwed, reused by later requests; withdraw with withdrawEth). Each
                    round is driven to its end (drawJury, promote) before the next is sent.
                    Dry-run unless --yes.
         HARDHAT_NETWORK=base node scripts/arbiter-stats.js poll \
             --cid QmA... --cid QmB... --rounds 20 --class 128 --jury small --yes
         Then run `collect` over the blocks covering the poll (it prints the range).

      3) analyze  - fit the model and print recommendations; --params-out writes JSON that
                    selection_randomness_risk.py loads with --params-json.
         node scripts/arbiter-stats.js analyze --data arbiter-data.json --class 128 \
             --outcome-index 1 --params-out arbiter-params.json [--only-poll poll.json]
         python3 scripts/selection_randomness_risk.py --params-json arbiter-params.json \
             --true <mu of the submission you care about> --threshold <its threshold>

    CAVEATS (also printed by analyze)
      - K, M, N, P and the timeout reported are those of the most common jury in the data; the
        latency and no-show figures pool every jury size collected.
      - v2 accepts a reveal that lands after the round's result, so reveal scores and latencies
        are no longer cut off at finalization; they still stop at the round's deadline. Commit
        latency is measured from the draw and is censored once the commit phase closes.
      - The selection weights printed are the keeper's reputation factor (1000..2000) only: the
        fee boost depends on each request's base cost and scaling factor.
      - Any colluding / faulty arbiters in the data are treated as honest and inflate the spreads.
      - The score is taken as 100 * v[outcome-index] / sum(v). BountyEscrow's "accept" is index 1.
      - Leans are identified relative to the arbiter-average; with few observations per arbiter
        sigma_between is noisy. analyze reports how many observations back each estimate.
   ------------------------------------------------------------------------------------------- */
require("dotenv").config();
const fs = require("fs");
const hre = require("hardhat");
const { ethers } = hre;
const yargs = require("yargs/yargs");
const { hideBin } = require("yargs/helpers");

const {
  sleep, lc, jsonSafe, pMap, withRetry, getLogsChunked, makeTimestamper, resolveRange,
  decodeOperatorFulfill, mean, variance, quantile, fmt: f,
} = require("./lib/chain-stats-utils");
const OPS = require("./lib/v2-ops");
const V2R = require("./lib/v2-reveal");

/* ───────────────────────────── collect ───────────────────────────── */
const FAILED_PHASE = { 1: "draw", 2: "beacon", 3: "commit", 4: "promote", 5: "reveal" };

/**
 * Scan a v2 aggregator's history into the data object `collect` writes ({meta, config, juries,
 * registry, rounds}). opts: { provider, agg, keeper, registryFromBlock, fromBlock, toBlock, days,
 * chunk, concurrency, network, log }.
 */
async function collectData(opts) {
  const { provider, agg, keeper } = opts;
  const log = opts.log || console.log;
  const chunk = opts.chunk ?? 10000, conc = opts.concurrency ?? 6;
  const aggAddr = await agg.getAddress();

  // ---- aggregator and keeper settings (the jury is each request's: see `juries` below) ----
  const cfg = { keeper: await keeper.getAddress() };
  for (const [k, fn] of Object.entries({ bonus: "bonusMultiplier", maxOracleFee: "maxOracleFee", tPlus: "tPlus", revealWindow: "revealWindow" })) {
    cfg[k] = (await agg[fn]()).toString();
  }
  const pts = await keeper.points();
  cfg.shortlistSize = (await keeper.shortlistSize()).toString();
  cfg.pointsStart = pts.start.toString();
  cfg.pointsCap = pts.cap.toString();

  // ---- keeper registry snapshot (v2 has no list to read: the ArbiterRegistered events) ----
  const now = (await provider.getBlock("latest")).timestamp;
  const entries = await OPS.arbiterKeys(keeper, provider, opts.registryFromBlock ?? 0, chunk);
  const registry = await pMap(entries, (e) => withRetry(async () => {
    const a = await OPS.readArbiter(keeper, e, now);
    return {
      oracle: a.oracle, jobId: a.jobId, key: a.key, classes: a.classes, status: a.status,
      active: a.status === "active", quality: String(a.quality), timeliness: String(a.timeliness),
      offenses: a.offenses, fee: a.fee.toString(), blocked: a.status === "blocked", lockedUntil: String(a.blockedUntil),
    };
  }), conc);
  log(`keeper ${cfg.keeper}: ${registry.length} arbiters ever registered, ${registry.filter((o) => o.active).length} active`);

  // ---- block range ----
  const { from, to } = await resolveRange(provider, { fromBlock: opts.fromBlock, toBlock: opts.toBlock, days: opts.days ?? 30 });
  const T = await makeTimestamper(provider, from, to);
  log(`scanning blocks ${from}..${to} (block time ${T.blockTime}s${T.exact ? ", exact" : ""})`);

  // ---- logs ----
  const names = ["RequestAIEvaluation", "JuryDrawn", "CommitReceived", "CommitPhaseComplete",
    "RevealReceived", "FulfillAIEvaluation", "EvaluationFailed"];
  const topics = names.map((n) => agg.interface.getEvent(n).topicHash);
  const raw = await getLogsChunked(provider, { address: aggAddr, topics: [topics] }, from, to, chunk);
  log(`${raw.length} aggregator logs`);

  const rounds = new Map();
  const R = (id) => {
    id = lc(id);
    if (!rounds.has(id)) rounds.set(id, { aggId: id, selected: [], commits: [], reveals: [] });
    return rounds.get(id);
  };
  for (const l of raw) {
    const ev = agg.interface.parseLog(l);
    if (!ev) continue;
    const a = ev.args, blk = l.blockNumber;
    switch (ev.name) {
      case "RequestAIEvaluation":
        Object.assign(R(a.aggRequestId), { cids: [...a.cids], reqBlock: blk, reqTx: l.transactionHash });
        break;
      case "JuryDrawn":
        R(a.aggRequestId).drawBlock = blk;
        break;
      case "CommitReceived":
        R(a.aggRequestId).commits.push({ slot: Number(a.pollIndex), block: blk });
        break;
      case "CommitPhaseComplete":
        R(a.aggRequestId).commitPhaseBlock = blk;
        break;
      case "RevealReceived":
        // `late`: it arrived after the round's result. v2 accepts and classes it (qcode) all the same.
        R(a.aggRequestId).reveals.push({ slot: Number(a.pollIndex), block: blk, tx: l.transactionHash, late: a.late, qcode: Number(a.qcode) });
        break;
      case "FulfillAIEvaluation":
        R(a.aggRequestId).fulfilled = { block: blk, aggregated: a.aggregated.map((x) => x.toString()) };
        break;
      case "EvaluationFailed":
        // the phase it failed in; a round that ran out of time in its commit, promotion or reveal
        // phase is `timedOut`, as v1's EvaluationTimedOut marked it
        R(a.aggRequestId).failedPhase = FAILED_PHASE[Number(a.phase)] || String(a.phase);
        R(a.aggRequestId).timedOut = Number(a.phase) >= 3;
        break;
    }
  }

  // ---- each round's jury and slots (who was drawn, and what each seat did) ----
  const kept = [...rounds.values()].filter((r) => r.reqBlock != null);   // requested inside the range
  const jobs = new Map();
  const jobOf = async (key) => {
    if (!jobs.has(key)) jobs.set(key, (await withRetry(() => keeper.oracleJob(key)))[1]);
    return jobs.get(key);
  };
  await pMap(kept, async (r) => {
    const j = await withRetry(() => agg.getJury(r.aggId));
    r.jury = { K: Number(j.K), M: Number(j.M), N: Number(j.N), P: Number(j.P), timeout: Number(j.timeout) };
    for (let i = 0; i < r.jury.K; i++) {
      const s = await withRetry(() => agg.getSlot(r.aggId, i));
      const flags = Number(s.flags);
      if (!(flags & 1)) continue;                                          // never dispatched (skipped, or not drawn)
      r.selected.push({ slot: i, oracle: s.oracle, jobId: await jobOf(s.key), key: s.key, flags });
    }
    const op = new Map(r.selected.map((s) => [s.slot, s.oracle]));
    for (const c of r.commits) c.operator = op.get(c.slot);
    for (const v of r.reveals) {
      v.operator = op.get(v.slot);
      v.requestId = V2R.requestIdFor(aggAddr, V2R.roundIdOf(r.aggId), v.slot, true);
    }
  }, conc);

  // ---- reveal scores are in no event: decode them from the operator's fulfil transaction ----
  const revealJobs = kept.flatMap((r) => r.reveals);
  let decoded = 0;
  await pMap(revealJobs, async (rv) => {
    try {
      const tx = await withRetry(() => provider.getTransaction(rv.tx));
      const dec = decodeOperatorFulfill(tx.data);
      if (dec.requestId === lc(rv.requestId)) { rv.scores = dec.scores; decoded++; }
      else rv.decodeError = "requestId mismatch";
    } catch (e) {
      rv.decodeError = String(e.shortMessage || e.message).slice(0, 120);
    }
  }, conc);
  log(`decoded ${decoded}/${revealJobs.length} reveal score vectors`);

  // ---- timestamps ----
  for (const r of kept) {
    r.reqTs = await T.ts(r.reqBlock);
    if (r.drawBlock != null) r.drawTs = await T.ts(r.drawBlock);
    for (const c of r.commits) c.ts = await T.ts(c.block);
    for (const v of r.reveals) v.ts = await T.ts(v.block);
    if (r.commitPhaseBlock != null) r.commitPhaseTs = await T.ts(r.commitPhaseBlock);
    if (r.fulfilled) r.fulfilled.ts = await T.ts(r.fulfilled.block);
  }

  // ---- the juries asked for; config.k/m/n/p/timeout are the most common one ----
  const juries = {};
  for (const r of kept) {
    const k = `${r.jury.K}/${r.jury.M}/${r.jury.N}/${r.jury.P}/${r.jury.timeout}`;
    juries[k] = (juries[k] || 0) + 1;
  }
  const modal = Object.entries(juries).sort((x, y) => y[1] - x[1])[0];
  const [k, m, n, p, timeout] = (modal ? modal[0] : "6/5/4/3/900").split("/");
  Object.assign(cfg, { k, m, n, p, timeout });
  log(`juries: ${Object.entries(juries).map(([j, c]) => `${j} x${c}`).join(", ") || "none"}`);

  return {
    meta: { version: 2, network: opts.network, aggregator: aggAddr, fromBlock: from, toBlock: to,
      blockTime: T.blockTime, collectedAt: new Date().toISOString() },
    config: cfg, juries, registry, rounds: kept,
  };
}

async function collect(argv) {
  const env = { ...process.env, ...(argv["registry-from-block"] != null ? { FROM_BLOCK: String(argv["registry-from-block"]) } : {}) };
  const ctx = await OPS.connect(hre, { aggregator: argv.aggregator, env });
  const data = await collectData({
    provider: ctx.provider, agg: ctx.agg, keeper: ctx.keeper, registryFromBlock: ctx.fromBlock, network: hre.network.name,
    fromBlock: argv["from-block"], toBlock: argv["to-block"], days: argv.days, chunk: argv.chunk, concurrency: argv.concurrency,
  });
  fs.writeFileSync(argv.out, jsonSafe(data));
  console.log(`wrote ${data.rounds.length} rounds to ${argv.out}`);
}

/* ───────────────────────────── poll ───────────────────────────── */
async function poll(argv) {
  const [signer] = await ethers.getSigners();
  if (!signer) throw new Error("no signer configured for this network");
  const ctx = await OPS.connect(hre, { signer, aggregator: argv.aggregator });
  const { agg } = ctx;
  const cids = [].concat(argv.cid);
  const base = {
    addendum: argv.addendum, alpha: argv.alpha, maxFee: ethers.parseEther(String(argv["max-fee"])),
    minFee: ethers.parseEther(String(argv["min-fee"])), baseCost: BigInt(argv["base-cost"]), scale: argv.scaling,
    cls: BigInt(argv.class), beacons: argv.beacons, jury: OPS.parseJury(argv.jury),
  };
  const j = base.jury;
  const required = await OPS.quote(agg, { ...base, cids: [cids[0]] });
  const total = cids.length * argv.rounds;
  console.log(`signer ${signer.address}`);
  console.log(`${total} requests (${argv.rounds} rounds x ${cids.length} CIDs), class ${argv.class}, alpha ${argv.alpha}, ` +
    `jury ${j.K}/${j.M}/${j.N}/${j.P}, beacons ${base.beacons ? "on" : "off"}`);
  console.log(`escrow per request ${ethers.formatEther(required)} ETH; worst-case spend ` +
    `${ethers.formatEther(required * BigInt(total))} ETH; typical spend ~K x fee + bonus per request ` +
    `(K=${j.K}), the rest returns as ethOwed credit.`);
  if (!argv.yes) { console.log("dry run: add --yes to submit"); return; }

  const out = { aggregator: await agg.getAddress(), network: hre.network.name, cids, params: {
    class: argv.class, alpha: argv.alpha, maxFeeEth: argv["max-fee"], minFeeEth: argv["min-fee"], baseCostWei: argv["base-cost"],
    scaling: argv.scaling, jury: j, beacons: base.beacons,
  }, requests: [] };
  const save = () => fs.writeFileSync(argv.out, jsonSafe(out));
  for (let r = 0; r < argv.rounds; r++) {
    for (const cid of cids) {
      // a v2 round needs its draw and promotion sent: each request is driven to its end before the next
      const { aggId, tx, receipt } = await OPS.sendRequest(agg, { ...base, cids: [cid] });
      const res = (await OPS.driveRounds(ctx, [{ aggId, fromBlock: receipt.blockNumber }], { log: () => {} })).get(aggId);
      out.requests.push({ round: r, cid, aggId, tx: tx.hash, block: receipt.blockNumber, ok: res.ok, phase: res.phase });
      save();
      console.log(`round ${r + 1}/${argv.rounds} ${cid.slice(0, 12)}... round ${BigInt(aggId)} block ${receipt.blockNumber}: ` +
        (res.ok ? `result after ${res.seconds} s` : OPS.phaseName(res.phase)));
      await sleep(argv["interval-s"] * 1000);
    }
  }
  const blocks = out.requests.map((q) => q.block);
  console.log(`done. Then:\n  node scripts/arbiter-stats.js collect ` +
    `--aggregator ${out.aggregator} --from-block ${Math.min(...blocks)} --out poll-data.json`);
}

/* ───────────────────────────── analyze ───────────────────────────── */
function fitLognormal(xs) {
  const l = xs.filter((x) => x > 0).map(Math.log);
  return { n: l.length, median: Math.exp(mean(l)), sigma: Math.sqrt(variance(l)) };
}

function analyze(argv) {
  const log = argv.log || console.log;
  const data = argv.dataObject || JSON.parse(fs.readFileSync(argv.data, "utf8"));
  if (data.meta.version !== 2) {
    throw new Error("This file was collected from a v1 aggregator: analyze it with scripts/arbiter-stats.js from the aggregator-v0.1.0 tag");
  }
  let rounds = data.rounds;
  if (argv["only-poll"]) {
    const ids = new Set([].concat(argv["only-poll"]).flatMap((p) => JSON.parse(fs.readFileSync(p, "utf8")).requests.map((q) => lc(q.aggId))));
    rounds = rounds.filter((r) => ids.has(lc(r.aggId)));
  }
  const cfg = data.config;
  const idx = argv["outcome-index"];
  const blockTime = data.meta.blockTime || 2;
  const notes = [];
  log(`\n${rounds.length} rounds from ${data.meta.network} blocks ${data.meta.fromBlock}..${data.meta.toBlock}`);

  // ---------- observations ----------
  const obs = []; // {j, s, y}
  let skipped = 0;
  for (const r of rounds) {
    const s = (r.cids || []).join(",");
    const bySlot = new Map(r.selected.map((x) => [x.slot, `${lc(x.oracle)}:${lc(x.jobId)}`]));
    for (const v of r.reveals) {
      if (!v.scores) { skipped++; continue; }
      const vec = v.scores.map(Number);
      const sum = vec.reduce((a, b) => a + b, 0);
      if (vec.length <= idx || sum <= 0) { skipped++; continue; }
      obs.push({ j: bySlot.get(v.slot) || lc(v.operator), s, y: (100 * vec[idx]) / sum });
    }
  }
  if (skipped) notes.push(`${skipped} reveals skipped (undecoded or vector too short for --outcome-index ${idx})`);
  const J = [...new Set(obs.map((o) => o.j))], S = [...new Set(obs.map((o) => o.s))];
  log(`${obs.length} scored reveals, ${J.length} arbiters, ${S.length} distinct submissions`);

  // ---------- additive fit: y = mu_s + b_j + resid  (b centered: arbiter-average lean = 0) ----------
  const mu = Object.fromEntries(S.map((s) => [s, 0]));
  const b = Object.fromEntries(J.map((j) => [j, 0]));
  for (let it = 0; it < 100; it++) {
    const ms = {}, ns = {};
    for (const o of obs) { ms[o.s] = (ms[o.s] || 0) + o.y - b[o.j]; ns[o.s] = (ns[o.s] || 0) + 1; }
    for (const s of S) mu[s] = ms[s] / ns[s];
    const mj = {}, nj = {};
    for (const o of obs) { mj[o.j] = (mj[o.j] || 0) + o.y - mu[o.s]; nj[o.j] = (nj[o.j] || 0) + 1; }
    for (const j of J) b[j] = mj[j] / nj[j];
    const c = mean(J.map((j) => b[j]));
    for (const j of J) b[j] -= c;
    for (const s of S) mu[s] += c;
  }
  const nJ = {}, nS = {};
  for (const o of obs) { nJ[o.j] = (nJ[o.j] || 0) + 1; nS[o.s] = (nS[o.s] || 0) + 1; }
  const sse = obs.reduce((a, o) => a + (o.y - mu[o.s] - b[o.j]) ** 2, 0);
  const dof = obs.length - S.length - J.length + 1;
  const sResid2 = dof > 0 ? sse / dof : NaN;

  // ---------- replicate noise (same arbiter, same submission, repeated) ----------
  const cells = new Map();
  for (const o of obs) {
    const k = `${o.j}|${o.s}`;
    if (!cells.has(k)) cells.set(k, { j: o.j, s: o.s, ys: [] });
    cells.get(k).ys.push(o.y);
  }
  let repSS = 0, repDof = 0;
  for (const c of cells.values()) {
    if (c.ys.length < 2) continue;
    const m = mean(c.ys);
    repSS += c.ys.reduce((a, y) => a + (y - m) ** 2, 0);
    repDof += c.ys.length - 1;
  }
  const sRep2 = repDof > 0 ? repSS / repDof : NaN;

  // ---------- interaction (lean that changes by submission), needs replicates ----------
  // E[sum of squared cell-mean residuals] ~= sInt2 * (cells - S - J + 1) + sRep2 * sum(1/n_cell):
  // the additive fit absorbs part of the interaction, so divide by the remaining dof, not by #cells.
  let sInt2 = NaN;
  const cellDof = cells.size - S.length - J.length + 1;
  if (repDof > 0 && cellDof > 0) {
    let ss = 0, inv = 0;
    for (const c of cells.values()) {
      ss += (mean(c.ys) - mu[c.s] - b[c.j]) ** 2;
      inv += 1 / c.ys.length;
    }
    sInt2 = Math.max(0, (ss - sRep2 * inv) / cellDof);
  }
  // Sampling error of b_hat_j as an estimate of the persistent lean b_j: b_hat_j averages the
  // interaction over j's cells (weights n_cell / n_j) and the noise over its n_j reveals. Without
  // replicates the two cannot be split, so the residual variance stands in for both.
  const cellsOf = {};
  for (const c of cells.values()) (cellsOf[c.j] = cellsOf[c.j] || []).push(c.ys.length);
  const seB2 = (j) => Number.isFinite(sInt2)
    ? sInt2 * cellsOf[j].reduce((a, n) => a + (n / nJ[j]) ** 2, 0) + sRep2 / nJ[j]
    : sResid2 / nJ[j];

  // ---------- between-arbiter lean spread ----------
  const minObs = argv["min-obs"];
  const Jw = J.filter((j) => nJ[j] >= minObs);
  const sBetween2 = Jw.length >= 3
    ? Math.max(0, variance(Jw.map((j) => b[j])) - mean(Jw.map(seB2)))
    : NaN;
  if (Jw.length < 3) notes.push(`fewer than 3 arbiters with >= ${minObs} reveals: sigma_between not estimable`);

  // ---------- recommendations for the risk model ----------
  const haveRep = repDof >= argv["min-rep-dof"];
  const sigmaWithin = haveRep ? Math.sqrt(sRep2) : Math.sqrt(sResid2);
  const sigmaInt2 = haveRep && Number.isFinite(sInt2) ? sInt2 : 0;
  const sigmaBetween = Math.sqrt((Number.isFinite(sBetween2) ? sBetween2 : NaN) + sigmaInt2);
  const typicalSe2 = quantile(Jw.map(seB2), 0.5);
  const sigmaEstimate = Math.sqrt(sigmaInt2 + (Number.isFinite(typicalSe2) ? typicalSe2 : NaN));
  if (!haveRep) notes.push(`only ${repDof} replicate degrees of freedom (< ${argv["min-rep-dof"]}): sigma_within uses the ` +
    `additive-model residual, which also contains the arbiter x submission interaction. Run 'poll' to separate them.`);

  log("\nSCORE MODEL  (score = 100 * v[outcome] / sum(v); points on 0..100)");
  log(`  residual sd (noise + interaction)      ${f(Math.sqrt(sResid2))}   dof ${dof}`);
  log(`  replicate sd (pure run-to-run noise)    ${f(Math.sqrt(sRep2))}   dof ${repDof}`);
  log(`  interaction sd (lean varies by subm.)   ${f(Math.sqrt(sInt2))}`);
  log(`  persistent lean sd                      ${f(Math.sqrt(sBetween2))}   from ${Jw.length} arbiters with >= ${minObs} reveals`);

  log("\nSUBMISSIONS  (mu = nominal value -> use as --true when analysing that submission)");
  for (const s of [...S].sort((x, y) => nS[y] - nS[x]).slice(0, argv.top)) {
    log(`  mu ${f(mu[s], 1).padStart(6)}   n ${String(nS[s]).padStart(4)}   ${s.length > 70 ? s.slice(0, 67) + "..." : s}`);
  }
  log("\nARBITERS  (lean b_j relative to arbiter average; se = error vs the persistent lean)");
  for (const j of [...J].sort((x, y) => b[y] - b[x]).slice(0, argv.top)) {
    log(`  lean ${f(b[j], 1).padStart(6)}  se ${f(Math.sqrt(seB2(j)), 1).padStart(5)}  n ${String(nJ[j]).padStart(4)}  ${j}`);
  }

  // ---------- latency and no-shows ----------
  const commitD = [], revealD = [];
  let polledTO = 0, committedTO = 0, revReqTO = 0, revealedTO = 0, polledAll = 0, committedAll = 0;
  for (const r of rounds) {
    const committed = new Set(r.commits.map((c) => c.slot));
    // a v2 arbiter is asked at the draw, not at the request
    const asked0 = r.drawTs ?? r.reqTs;
    for (const c of r.commits) commitD.push(Math.max(c.ts - asked0, blockTime / 2));
    if (r.commitPhaseTs != null) for (const v of r.reveals) revealD.push(Math.max(v.ts - r.commitPhaseTs, blockTime / 2));
    polledAll += r.selected.length;
    committedAll += r.selected.filter((x) => committed.has(x.slot)).length;
    if (r.timedOut && r.failedPhase === "commit") {
      polledTO += r.selected.length;
      committedTO += r.selected.filter((x) => committed.has(x.slot)).length;
    }
    if (r.timedOut && r.failedPhase === "reveal") {
      const revealed = new Set(r.reveals.map((v) => v.slot));
      const asked = r.selected.filter((x) => x.flags & 4).map((x) => x.slot);          // the promoted seats
      revReqTO += asked.length;
      revealedTO += asked.filter((s) => revealed.has(s)).length;
    }
  }
  const cfit = fitLognormal(commitD), rfit = fitLognormal(revealD);
  const noShowCommitTO = polledTO ? 1 - committedTO / polledTO : NaN;
  const noShowRevealTO = revReqTO ? 1 - revealedTO / revReqTO : NaN;
  const noShowUpper = polledAll ? 1 - committedAll / polledAll : NaN;
  const noShow = Number.isFinite(noShowCommitTO) && polledTO >= 30 ? noShowCommitTO : noShowUpper;
  const outcomes = {
    finalized: rounds.filter((r) => r.fulfilled).length,
    commitTimeout: rounds.filter((r) => r.failedPhase === "commit").length,
    revealTimeout: rounds.filter((r) => r.failedPhase === "reveal").length,
  };
  log("\nRACE");
  log(`  rounds: ${outcomes.finalized} finalized, ${outcomes.commitTimeout} commit timeouts, ${outcomes.revealTimeout} reveal timeouts`);
  log(`  commit delay from the draw: median ${f(cfit.median, 1)}s, log-sd ${f(cfit.sigma)}  (n ${cfit.n}; censored once the commit phase closes)`);
  log(`  reveal delay from promotion: median ${f(rfit.median, 1)}s, log-sd ${f(rfit.sigma)}  (n ${rfit.n}; reveals after the result included)`);
  log(`  no-show: commit ${f(100 * noShowCommitTO, 1)}% in ${polledTO} slots of commit-timeout rounds; ` +
    `reveal ${f(100 * noShowRevealTO, 1)}% in reveal-timeout rounds; uncommitted overall ${f(100 * noShowUpper, 1)}% (upper bound)`);

  // ---------- pool / selection weights ----------
    const cap = Number(cfg.pointsCap ?? 1000);
  const feeCap = argv["max-fee"] != null ? ethers.parseEther(String(argv["max-fee"])) : BigInt(cfg.maxOracleFee ?? 0);
  const elig = data.registry.filter((o) => o.active && BigInt(o.fee) <= feeCap && o.classes.includes(String(argv.class)));
  const alpha = argv.alpha;
  // ReputationKeeper._weight's reputation factor: 1000 + rep x 1000 / cap, so 1000..2000. Its second
  // factor, the fee boost (1 to the request's scaling factor), depends on the request and is left out.
  const weights = elig.map((o) => 1000 + (((1000 - alpha) * Number(o.quality) + alpha * Number(o.timeliness)) / 1000) * 1000 / cap);
  const fees = elig.map((o) => Number(ethers.formatEther(o.fee)));
  log(`\nPOOL  class ${argv.class}, alpha ${alpha}, fee <= ${ethers.formatEther(feeCap)} ETH`);
  log(`  eligible arbiters ${elig.length} of ${data.registry.length} registered`);
  log(`  selection weight min ${f(Math.min(...weights), 0)} p10 ${f(quantile(weights, 0.1), 0)} median ` +
    `${f(quantile(weights, 0.5), 0)} p90 ${f(quantile(weights, 0.9), 0)} max ${f(Math.max(...weights), 0)} (1000..2000 by rule; the fee boost is not included)`);
  log(`  fee median ${f(quantile(fees, 0.5), 6)} ETH`);
  if (weights.length && quantile(weights, 0.9) - quantile(weights, 0.1) < 0.2 * (Math.max(...weights) - Math.min(...weights)))
    notes.push("selection weights are concentrated; the risk model's uniform [min,max] weight draw is a poor fit");

  // ---------- params for selection_randomness_risk.py ----------
  const params = {
    sigma_within: sigmaWithin, sigma_between: sigmaBetween, sigma_estimate: sigmaEstimate,
    eligible_oracles: elig.length,
    min_score_for_selection: weights.length ? Math.min(...weights) : undefined,
    max_score_for_selection: weights.length ? Math.max(...weights) : undefined,
    k_commit_poll: Number(cfg.k), m_reveal: Number(cfg.m), n_required: Number(cfg.n), p_cluster: Number(cfg.p),
    bonus_multiplier: Number(cfg.bonus), response_timeout_s: Number(cfg.timeout),
    shortlist_size: cfg.shortlistSize != null ? Number(cfg.shortlistSize) : undefined,
    oracle_fee_eth: fees.length ? quantile(fees, 0.5) : undefined,
    block_time_s: blockTime,
    honest_commit_median_s: cfit.median, honest_reveal_median_s: rfit.median,
    honest_latency_sigma: cfit.sigma, honest_no_show_prob: noShow,
  };
  for (const k of Object.keys(params)) if (params[k] === undefined || !Number.isFinite(params[k])) delete params[k];

  log("\nRECOMMENDED Params (selection_randomness_risk.py)");
  for (const [k, v] of Object.entries(params)) log(`  ${k.padEnd(26)} ${typeof v === "number" ? +v.toFixed(6) : v}`);
  log("  sigma_between here = sqrt(persistent lean^2 + interaction^2): the lean that applies to ONE submission.");
  log("  sigma_estimate     = sqrt(interaction^2 + typical se^2): error predicting that lean from history.");
  log("  Set --true from the SUBMISSIONS table (mu) and --threshold from the integration; they are per decision.");
  if (notes.length) { log("\nNOTES"); for (const n of notes) log(`  - ${n}`); }

  if (argv["params-out"]) {
    fs.writeFileSync(argv["params-out"], jsonSafe({
      params,
      _source: { data: argv.data, network: data.meta.network, blocks: [data.meta.fromBlock, data.meta.toBlock],
        rounds: rounds.length, reveals: obs.length, arbiters: J.length, submissions: S.length,
        class: argv.class, alpha, outcomeIndex: idx },
      _submissions: Object.fromEntries(S.map((s) => [s, { mu: mu[s], n: nS[s] }])),
      _components: { residual_sd: Math.sqrt(sResid2), replicate_sd: Math.sqrt(sRep2), interaction_sd: Math.sqrt(sInt2),
        persistent_lean_sd: Math.sqrt(sBetween2), replicate_dof: repDof, outcomes },
      _notes: notes,
    }));
    log(`\nwrote ${argv["params-out"]}`);
  }
  return { params, outcomes, notes, observations: obs.length, arbiters: J.length, submissions: S.length };
}

/* ───────────────────────────── CLI ───────────────────────────── */
if (require.main === module) yargs(hideBin(process.argv))
  .command("collect", "scan aggregator history into a JSON file", (y) => y
    .option("aggregator", { type: "string", desc: "v2 ReputationAggregator (default: AGGREGATOR_ADDRESS, else the deployment record)" })
    .option("from-block", { type: "number" })
    .option("to-block", { type: "number" })
    .option("days", { type: "number", default: 30, desc: "lookback if --from-block is not given" })
    .option("registry-from-block", { type: "number", desc: "where to start reading registrations (default: the keeper's deployment block if recorded, else 0)" })
    .option("chunk", { type: "number", default: 10000, desc: "initial getLogs block span" })
    .option("concurrency", { type: "number", default: 6 })
    .option("out", { type: "string", default: "arbiter-data.json" }),
  (a) => collect(a).catch((e) => { console.error(e); process.exit(1); }))
  .command("poll", "submit repeated identical evaluations (spends ETH)", (y) => y
    .option("aggregator", { type: "string", desc: "v2 ReputationAggregator (default: AGGREGATOR_ADDRESS, else the deployment record)" })
    .option("cid", { type: "string", demandOption: true, desc: "evaluation CID; repeat for several submissions" })
    .option("rounds", { type: "number", default: 10, desc: "requests per CID" })
    .option("class", { type: "number", default: 128 })
    .option("jury", { type: "string", default: "small", desc: "small | medium | large | jumbo | K/M/N/P[/timeout]" })
    .option("beacons", { type: "boolean", default: false, desc: "draw the jury with beacons" })
    .option("alpha", { type: "number", default: 500 })
    .option("max-fee", { type: "string", default: "0.00015", desc: "per-arbiter fee ceiling, ETH" })
    .option("min-fee", { type: "string", default: "0", desc: "fee floor, ETH" })
    .option("base-cost", { type: "string", default: "8000000000", desc: "estimated base cost, wei" })
    .option("scaling", { type: "number", default: 5 })
    .option("addendum", { type: "string", default: "" })
    .option("interval-s", { type: "number", default: 0, desc: "pause after each round, before the next request" })
    .option("out", { type: "string", default: "poll.json" })
    .option("yes", { type: "boolean", default: false, desc: "actually submit (otherwise dry run)" }),
  (a) => poll(a).catch((e) => { console.error(e); process.exit(1); }))
  .command("analyze", "fit the score / latency model and print recommended Params", (y) => y
    .option("data", { type: "string", demandOption: true })
    .option("only-poll", { type: "string", desc: "restrict to aggIds in this poll.json (repeatable)" })
    .option("class", { type: "number", default: 128 })
    .option("alpha", { type: "number", default: 500 })
    .option("max-fee", { type: "string", desc: "fee ceiling for eligibility, ETH (default: aggregator maxOracleFee)" })
    .option("outcome-index", { type: "number", default: 1, desc: "index of the 'accept' entry in the score vector" })
    .option("min-obs", { type: "number", default: 3, desc: "min reveals for an arbiter to enter sigma_between" })
    .option("min-rep-dof", { type: "number", default: 10, desc: "replicate dof needed to trust replicate sd" })
    .option("top", { type: "number", default: 15, desc: "rows to print per table" })
    .option("params-out", { type: "string" }),
  (a) => analyze(a))
  .demandCommand(1)
  .strict()
  .parse();

module.exports = { collectData, analyze };
