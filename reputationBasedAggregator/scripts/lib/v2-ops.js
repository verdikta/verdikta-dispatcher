/*  scripts/lib/v2-ops.js
    Shared by the v2 operations scripts (single-query, simultaneous-tests, refund, register-oracle,
    unregister-oracle, monitor-contracts, oracle-poller, agg-history): where the contracts are, the
    names of the phases and flags, the arbiters of a keeper, and the steps of a round.

    A v2 round is not finished by its request. After requestAIEvaluationWithApproval somebody must
    send drawJury (from block B+2; twice with beacons), and, when the arbiters do not close the
    commit phase themselves, closeCommits and promote. settle closes a round that passed its
    deadline with no result. Each of these is open to anyone and reverts until it is due, so
    nextStep() finds the one that is due by simulating them.                                      */
const { getLogsChunked } = require("./chain-stats-utils");
const { keeperAbi } = require("./keeperAbi");

const PHASES = [
  "none", "awaiting the draw", "beacon stage", "commit", "closing (awaiting promote)", "reveal",
  "final (result on chain)", "settled", "failed", "cancelled",
];
const PH = { DRAW: 1, BEACON: 2, COMMIT: 3, CLOSING: 4, REVEAL: 5, FINAL: 6, SETTLED: 7, FAILED: 8, CANCELLED: 9 };
const phaseName = (p) => PHASES[Number(p)] || `phase ${p}`;
/** EvaluationFailed(aggId, phase): the phase the round failed in. */
const FAILED_IN = { 1: "the draw (no eligible arbiter)", 2: "the beacon stage (quorum missed)", 3: "the commit phase", 4: "promotion", 5: "the reveal phase" };

const SLOT_FLAGS = { 1: "dispatched", 2: "committed", 4: "promoted", 8: "revealed", 16: "counted", 32: "cluster", 64: "declined" };
const ARBITER_FLAGS = { 1: "registered", 2: "paused", 4: "banned", 8: "exiting", 16: "call pending", 32: "understaked", 64: "resync" };
const QCODES = ["-", "close", "off", "far"];
function flagNames(flags, table) {
  const f = Number(flags);
  return Object.entries(table).filter(([bit]) => f & Number(bit)).map(([, name]) => name);
}

/** The bounty program's jury sizes (example-bounty-program/shared/classPresets.js). */
const JURIES = {
  small: { K: 6, M: 5, N: 4, P: 3, timeout: 900 },
  medium: { K: 8, M: 5, N: 4, P: 3, timeout: 900 },
  large: { K: 21, M: 16, N: 13, P: 10, timeout: 900 },
  jumbo: { K: 50, M: 38, N: 27, P: 17, timeout: 900 },
};
/** "small" | "K/M/N/P" | "K/M/N/P/timeout" -> { K, M, N, P, timeout } */
function parseJury(s) {
  if (!s) return { ...JURIES.small };
  const preset = JURIES[String(s).toLowerCase()];
  if (preset) return { ...preset };
  const n = String(s).split("/").map(Number);
  if ((n.length !== 4 && n.length !== 5) || n.some((x) => !Number.isInteger(x) || x <= 0)) {
    throw new Error(`JURY must be small, medium, large, jumbo or K/M/N/P[/timeout]: got "${s}"`);
  }
  return { K: n[0], M: n[1], N: n[2], P: n[3], timeout: n[4] || 900 };
}

/** A request's parameters from the environment (hardhat run passes no arguments). */
function requestParams(ethers, env = process.env) {
  const jury = parseJury(env.JURY);
  // Jumbo is the size the bounty program runs with beacons
  const beacons = env.BEACONS != null ? env.BEACONS === "1" || env.BEACONS === "true" : jury.K >= JURIES.jumbo.K;
  return {
    cids: (env.CID || "Qma8vc6pEHEgFQkjS6qZbK4Ue8S7SkdhQ6eqLV2hcrDD53").split(","),   // "The sky is blue."
    addendum: env.ADDENDUM || "",
    alpha: Number(env.ALPHA || 500),
    maxFee: ethers.parseEther(env.MAX_FEE || "0.00008"),
    minFee: ethers.parseEther(env.MIN_FEE || "0"),
    baseCost: ethers.parseEther(env.BASE_COST || "0.000000008"),
    scale: Number(env.SCALE || 5),
    cls: BigInt(env.CLASS || 128),
    beacons,
    jury,
  };
}

/**
 * The deployed contracts. The aggregator comes from `aggregator`, AGGREGATOR_ADDRESS / AGG, or the
 * hardhat-deploy record of the network; the keeper and JuryBeacons are read from it (or the keeper
 * from `keeper` / KEEPER_ADDRESS when there is no aggregator to ask). `fromBlock` is where a log
 * scan may start: FROM_BLOCK, else the keeper's or aggregator's deployment block, else 0.
 */
async function connect(hre, { signer, aggregator, keeper: keeperAddr, env = process.env } = {}) {
  const { ethers } = hre;
  const runner = signer || ethers.provider;
  let aggAddr = aggregator || env.AGGREGATOR_ADDRESS || env.AGG;
  let fromBlock = env.FROM_BLOCK != null && env.FROM_BLOCK !== "" ? Number(env.FROM_BLOCK) : null;
  const record = async (name) => (hre.deployments ? hre.deployments.getOrNull(name) : null);
  if (!aggAddr) {
    const d = await record("ReputationAggregator");
    if (d) aggAddr = d.address;
  }
  keeperAddr = keeperAddr || env.KEEPER_ADDRESS;
  let agg = null, beacons = null;
  if (aggAddr) {
    if (!ethers.isAddress(aggAddr)) throw new Error(`Not an address: ${aggAddr}`);
    if ((await ethers.provider.getCode(aggAddr)) === "0x") throw new Error(`No contract at aggregator ${aggAddr} on ${hre.network.name}`);
    agg = new ethers.Contract(aggAddr, hre.artifacts.readArtifactSync("ReputationAggregator").abi, runner);
    if (!keeperAddr) keeperAddr = await agg.keeper();
    const b = await agg.beacons();
    if (b !== ethers.ZeroAddress) beacons = new ethers.Contract(b, hre.artifacts.readArtifactSync("JuryBeacons").abi, runner);
  }
  if (!keeperAddr) {
    const d = await record("ReputationKeeper");
    if (d) keeperAddr = d.address;
  }
  if (!keeperAddr || keeperAddr === ethers.ZeroAddress) {
    throw new Error(`No v2 contracts known for ${hre.network.name}: set AGGREGATOR_ADDRESS (or KEEPER_ADDRESS), or deploy first`);
  }
  const keeper = new ethers.Contract(keeperAddr, keeperAbi(hre), runner);
  if (fromBlock == null) {
    for (const name of ["ReputationKeeper", "ReputationAggregator"]) {
      const d = await record(name);
      const same = d && d.address.toLowerCase() === (name === "ReputationKeeper" ? keeperAddr : aggAddr || "").toLowerCase();
      if (same && d.receipt?.blockNumber) { fromBlock = d.receipt.blockNumber; break; }
    }
  }
  return { agg, keeper, beacons, fromBlock: fromBlock ?? 0, provider: ethers.provider };
}

/** A bytes32 round id from "8", 8n or "0x…08". */
function toAggId(ethers, v) {
  const s = String(v).trim();
  if (/^0x[0-9a-fA-F]{64}$/.test(s)) return s.toLowerCase();
  if (/^\d+$/.test(s)) return ethers.zeroPadValue(ethers.toBeHex(BigInt(s)), 32);
  throw new Error(`Not a round id (a number or 32 bytes of hex): ${v}`);
}

/** A Chainlink job id as the keeper stores it: 32 hex characters as ASCII, or 32 bytes of hex. */
function toJobId(ethers, s) {
  const t = String(s).trim().replace(/-/g, "");
  if (/^0x[0-9a-fA-F]{64}$/.test(t)) return t.toLowerCase();
  if (/^[0-9a-fA-F]{32}$/.test(t)) return ethers.hexlify(ethers.toUtf8Bytes(t.toLowerCase()));
  throw new Error(`Not a job id (32 hex characters, dashes allowed, or 0x + 64 hex): ${s}`);
}
function jobIdText(ethers, jobId) {
  try {
    const t = ethers.toUtf8String(jobId);
    return /^[0-9a-f]{32}$/.test(t) ? t : jobId;
  } catch { return jobId; }
}

/** Every arbiter ever registered with the keeper, from its ArbiterRegistered events. */
async function arbiterKeys(keeper, provider, fromBlock = 0, chunk = 10_000) {
  const head = await provider.getBlockNumber();
  const topic = keeper.interface.getEvent("ArbiterRegistered").topicHash;
  const logs = await getLogsChunked(provider, { address: await keeper.getAddress(), topics: [topic] }, fromBlock, head, chunk, "registrations");
  const seen = new Map();
  for (const l of logs) {
    const e = keeper.interface.parseLog(l);
    seen.set(e.args.key, { key: e.args.key, oracle: e.args.oracle, jobId: e.args.jobId });
  }
  return [...seen.values()];
}

/** One arbiter as the keeper has it now, with a one-word status. */
async function readArbiter(keeper, entry, now) {
  const key = entry.key || entry;
  const [a, classes, frozen, listed, health] = await Promise.all([
    keeper.getArbiter(key), keeper.arbiterClasses(key), keeper.isFrozen(key), keeper.isListed(key), keeper.healthState(key),
  ]);
  const f = Number(a.flags);
  const status =
    !(f & 1) ? "removed"
    : f & 4 ? "banned"
    : f & 8 ? "exiting"
    : f & 2 ? "paused"
    : a.blockedUntil > BigInt(now) ? "blocked"
    : f & 32 ? "understaked"
    : frozen ? (f & 64 ? "frozen (resync)" : "frozen")
    : "active";
  let jobId = entry.jobId;
  if (!jobId) jobId = (await keeper.oracleJob(key))[1];
  return {
    key, oracle: a.oracle, jobId, classes: classes.map(String), status, frozen, listed, flags: f,
    quality: Number(a.quality), timeliness: Number(a.timeliness), offenses: Number(a.offenses),
    fee: a.fee, stake: a.stake, blockedUntil: Number(a.blockedUntil), exitAt: Number(a.exitAt),
    callSentAt: Number(a.callSentAt), callAnsweredAt: Number(a.callAnsweredAt),
    callPending: health.pending, head: health.head,
  };
}

/**
 * Send contract[fn](...args) and wait for it, with the nonce counted here. A load-balanced RPC can
 * answer getTransactionCount from a node that has not seen the caller's last transaction, so a
 * script that sends several in a row gets "nonce too low" if it asks the chain each time.
 */
const nonces = new WeakMap();
async function send(contract, fn, args = [], overrides = {}) {
  const signer = contract.runner;
  const chain = await signer.getNonce("pending");
  const nonce = Math.max(chain, nonces.get(signer) ?? 0);
  const tx = await contract[fn](...args, { ...overrides, nonce });
  nonces.set(signer, nonce + 1);
  const receipt = await tx.wait();
  return { tx, receipt };
}

/** The prepayment a request must cover. */
const quote = (agg, p) => agg.maxTotalFee(p.maxFee, p.minFee, p.beacons, p.jury.K, p.jury.P);

/** Send one request. Draws on the caller's ethOwed credit first unless `value` is given. */
async function sendRequest(agg, p, { value, overrides = {} } = {}) {
  if (value == null) {
    const required = await quote(agg, p);
    const credit = await agg.ethOwed(await agg.runner.getAddress());
    value = required - (credit < required ? credit : required);
  }
  const args = [p.cids, p.addendum, p.alpha, p.maxFee, p.minFee, p.baseCost, p.scale, p.cls, p.beacons, p.jury];
  const { tx, receipt } = await send(agg, "requestAIEvaluationWithApproval", args, { value, ...overrides });
  let aggId = null;
  for (const l of receipt.logs) {
    try {
      const e = agg.interface.parseLog(l);
      if (e && e.name === "RequestAIEvaluation") aggId = e.args.aggRequestId;
    } catch { /* another contract's log */ }
  }
  if (!aggId) throw new Error(`No RequestAIEvaluation event in ${tx.hash}`);
  return { aggId, tx, receipt, value };
}

const STEPS = ["drawJury", "closeCommits", "promote", "settle"];
/** The step of the round that would succeed now, or null. settle only while there is no result. */
async function nextStep(agg, aggId) {
  const phase = Number((await agg.getRoundInfo(aggId)).phase);
  if (phase >= PH.FINAL || phase === 0) return null;
  for (const fn of STEPS) {
    try {
      await agg[fn].staticCall(aggId);
      return fn;
    } catch { /* not due */ }
  }
  return null;
}

/** Send `fn` with a gas limit from its estimate: a draw dispatches the whole jury, so it grows with K. */
async function sendStep(agg, fn, aggId) {
  let gasLimit;
  try { gasLimit = ((await agg[fn].estimateGas(aggId)) * 14n) / 10n + 100_000n; } catch { gasLimit = 12_000_000n; }
  return send(agg, fn, [aggId], { gasLimit });
}

/** A parsed aggregator (or JuryBeacons) event of the round as one line. */
function eventLine(e) {
  const a = e.args;
  switch (e.name) {
    case "CommitReceived": return `commit, slot ${a.pollIndex}`;
    // an on-time reveal is classed when the round finalizes, a later one as it arrives
    case "RevealReceived": return `reveal, slot ${a.pollIndex}${a.late ? ` (after the result: ${QCODES[Number(a.qcode)] || a.qcode})` : ""}`;
    case "CommitPhaseComplete": return `commit phase complete: ${a.promoted} promoted`;
    case "CommitWindowClosed": return `commit window closed at block ${a.closeBlock}`;
    case "BeaconStageStarted": return `beacon stage started: ${a.beacons} beacons called`;
    case "BeaconCalled": return `beacon ${a.index} called: ${a.key}`;
    case "JuryDrawn": return `jury drawn by ${a.drawer} (reward ${a.reward} wei)`;
    case "SeedSealed": return "seed sealed";
    case "EvaluationFailed": return `FAILED in ${FAILED_IN[Number(a.phase)] || "phase " + a.phase}`;
    case "FulfillAIEvaluation": return `RESULT ${a.aggregated.map(String).join(", ")} | ${a.justifications}`;
    case "RoundSettled": return `settled${a.failed ? " (failed)" : ""}`;
    case "RoundCancelled": return `cancelled: ${a.toPool} wei to the arbiter pool`;
    case "RequesterRefunded": return `refund ${a.amount} wei to ${a.requester}`;
    case "SlotSkipped": return `slot ${a.pollIndex} skipped (reason ${a.reason})`;
    case "Declined": return `slot ${a.pollIndex} declined (blame ${a.blame}, mode ${a.mode})`;
    case "DeclineQuorum": return `decline quorum (blame ${a.blame}, mode ${a.mode})`;
    case "RequestFunded": return `funded by ${a.requester}: ${a.fromCredit} wei from credit, ${a.fromValue} wei sent`;
    case "RequestAIEvaluation": return `request: ${a.cids.join(", ")}`;
    case "BasePayment": case "BonusPayment": case "BeaconPayment": case "CommitPayment": case "PoolPayment":
      return `${e.name}${a.pollIndex != null ? " slot " + a.pollIndex : ""}: ${a.amount} wei to ${a.payee}`;
    default: return `${e.name} ${a.slice(1).map(String).join(" ")}`;
  }
}

/** The round's logs in [from, to]: the aggregator's, and JuryBeacons' BeaconCalled. */
async function roundLogs({ agg, beacons, provider }, aggId, from, to, chunk = 10_000) {
  const out = [];
  const aggAddr = await agg.getAddress();
  for (const l of await getLogsChunked(provider, { address: aggAddr, topics: [null, aggId] }, from, to, chunk, "round")) {
    try { out.push({ log: l, e: agg.interface.parseLog(l) }); } catch { /* not in the ABI */ }
  }
  if (beacons) {
    const topic = beacons.interface.getEvent("BeaconCalled").topicHash;
    const aggTopic = "0x" + aggAddr.slice(2).toLowerCase().padStart(64, "0");
    const bl = await getLogsChunked(provider, { address: await beacons.getAddress(), topics: [topic, aggTopic, aggId] }, from, to, chunk, "beacons");
    for (const l of bl) out.push({ log: l, e: beacons.interface.parseLog(l) });
  }
  const pos = (l) => l.index ?? l.logIndex ?? 0;
  return out.filter((x) => x.e).sort((x, y) => x.log.blockNumber - y.log.blockNumber || pos(x.log) - pos(y.log));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Drive rounds to their end: print their events, and send each step as it falls due. Rounds are
 * { aggId, fromBlock, label }. Steps are sent one at a time, so one signer can drive many rounds.
 * Returns, per aggId: { phase, ok, failed, timedOut, scores, justifications, seconds, steps }.
 */
async function driveRounds(ctx, rounds, { pollMs = 5000, maxMs, log = console.log, send = true } = {}) {
  const { agg, provider } = ctx;
  const t0 = Date.now();
  const at = () => `+${String(Math.round((Date.now() - t0) / 1000)).padStart(3)}s`;
  const state = new Map(rounds.map((r) => [r.aggId, { ...r, from: r.fromBlock, seen: new Set(), done: false, steps: [], result: null }]));
  if (maxMs == null) {
    // the longest a round can take: the beacon stage, its timeout from the draw, and a margin for the settle
    let longest = 0;
    for (const r of rounds) longest = Math.max(longest, Number((await agg.getJury(r.aggId)).timeout));
    maxMs = (longest + 420) * 1000;
  }
  const open = () => [...state.values()].filter((s) => !s.done);
  while (open().length && Date.now() - t0 < maxMs) {
    for (const s of open()) {
      try {
        const head = await provider.getBlockNumber();
        for (const { log: l, e } of await roundLogs(ctx, s.aggId, s.from, head)) {
          const id = `${l.transactionHash}:${l.index ?? l.logIndex}`;
          if (s.seen.has(id)) continue;
          s.seen.add(id);
          if (!/Payment$/.test(e.name)) log(`${at()} ${s.label || ""}${eventLine(e)}`);
        }
        s.from = Math.max(s.from, head - 20);   // overlap: a load-balanced RPC can lag a few blocks
        const info = await agg.getRoundInfo(s.aggId);
        const phase = Number(info.phase);
        if (phase >= PH.FINAL) {
          s.done = true;
          s.result = { phase, seconds: Math.round((Date.now() - t0) / 1000) };
          continue;
        }
        if (!send) continue;
        const fn = await nextStep(agg, s.aggId);
        if (fn) {
          const { tx, receipt } = await sendStep(agg, fn, s.aggId);
          s.steps.push(fn);
          log(`${at()} ${s.label || ""}sent ${fn}: ${tx.hash} (gas ${receipt.gasUsed})`);
        }
      } catch (e) {
        log(`${at()} ${s.label || ""}poll error: ${(e.shortMessage || e.message || String(e)).slice(0, 160)}`);
      }
    }
    if (open().length) await sleep(pollMs);
  }
  const out = new Map();
  for (const s of state.values()) {
    const phase = s.result ? s.result.phase : Number((await agg.getRoundInfo(s.aggId)).phase);
    const r = { phase, ok: false, failed: phase === PH.FAILED || phase === PH.CANCELLED, timedOut: !s.done, scores: [], justifications: "", seconds: s.result?.seconds ?? null, steps: s.steps };
    if (phase === PH.FINAL || phase === PH.SETTLED) {
      const [scores, justifications, has] = await agg.getEvaluation(s.aggId);
      r.scores = scores.map(String);
      r.justifications = justifications;
      r.ok = Boolean(has) && scores.length > 0;
    }
    out.set(s.aggId, r);
  }
  return out;
}

/** Commit and reveal counts and the silent slots of a round, from its slots. */
async function slotSummary(agg, aggId) {
  const jury = await agg.getJury(aggId);
  const slots = [];
  for (let i = 0; i < Number(jury.K); i++) {
    const v = await agg.getSlot(aggId, i);
    slots.push({ i, oracle: v.oracle, key: v.key, fee: v.fee, payee: v.payee, flags: Number(v.flags), qcode: Number(v.qcode), names: flagNames(v.flags, SLOT_FLAGS) });
  }
  const has = (s, bit) => (s.flags & bit) !== 0;
  return {
    jury: { K: Number(jury.K), M: Number(jury.M), N: Number(jury.N), P: Number(jury.P), timeout: Number(jury.timeout) },
    slots,
    dispatched: slots.filter((s) => has(s, 1)).length,
    committed: slots.filter((s) => has(s, 2)).length,
    promoted: slots.filter((s) => has(s, 4)).length,
    revealed: slots.filter((s) => has(s, 8)).length,
    noCommit: slots.filter((s) => has(s, 1) && !has(s, 2) && !has(s, 64)),
    noReveal: slots.filter((s) => has(s, 4) && !has(s, 8)),
  };
}

module.exports = {
  PHASES, PH, phaseName, FAILED_IN, SLOT_FLAGS, ARBITER_FLAGS, QCODES, flagNames, JURIES, parseJury, requestParams,
  connect, send, toAggId, toJobId, jobIdText, arbiterKeys, readArbiter, quote, sendRequest, nextStep, sendStep,
  eventLine, roundLogs, driveRounds, slotSummary, sleep,
};
