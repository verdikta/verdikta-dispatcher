#!/usr/bin/env node
// scripts/deployment-record.js (TODO item 12)
// -----------------------------------------------------------------------------
// Makes a deployment findable and usable with no website:
//
//   record  for each deployed contract, checks that the code at its address ends with the IPFS
//           hash of the build's metadata JSON, and writes that JSON (which holds the full ABI
//           and the sources' hashes) with a record of address, runtime code hash and metadata
//           CID. With --pin it also adds each metadata file to an IPFS node (kubo's HTTP API)
//           and holds the node's answer to the CID.
//   check   reads a record back against the chain: the code hash and the hash in the bytecode.
//   abi     from an address alone: reads the code, takes the metadata CID from its end, fetches
//           the metadata from an IPFS gateway, checks the bytes against the CID, prints the ABI.
//
// Works on any hardhat project (this folder and both applications): --project names it.
//
//   node scripts/deployment-record.js record --rpc <url> --out records/base_sepolia \
//        [--project <dir>] [--deployments deployments/base_sepolia] [--contract Name=0x…]… \
//        [--pin <kubo api url>]          (a bearer token, if any: IPFS_PIN_TOKEN)
//   node scripts/deployment-record.js check --rpc <url> --record records/base_sepolia/record.json
//   node scripts/deployment-record.js abi --rpc <url> --address 0x… --gateway https://ipfs.io
//
// A contract made by another's constructor (the keeper's lens, the applications' lenses) is given
// like any other, with --contract and the address its maker reports (lens()).
// Exit 0: done, every check passed. 1: a check failed, each one named. 2: usage.
// Nothing here sends a transaction or needs a key.
// -----------------------------------------------------------------------------
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { keccak256 } = require("ethers");

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function b58(buf) {
  let n = BigInt("0x" + (buf.toString("hex") || "0")), s = "";
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of buf) { if (b === 0) s = "1" + s; else break; }
  return s;
}
const varint = (n) => { const o = []; while (n >= 0x80) { o.push((n & 0x7f) | 0x80); n >>>= 7; } o.push(n); return Buffer.from(o); };

/** One chunk of an IPFS file: kubo's default, and the largest file whose CID is one node's hash. */
const MAX_SINGLE_CHUNK = 262144;

/**
 * CIDv0 of a file of at most 256 KiB as `ipfs add` gives it, and as solc writes it into the
 * bytecode: one dag-pb node holding one UnixFS file chunk.
 */
function cidV0(bytes) {
  if (bytes.length > MAX_SINGLE_CHUNK) throw new Error(`${bytes.length} bytes: a file over ${MAX_SINGLE_CHUNK} bytes has a CID this script does not compute`);
  const unixfs = Buffer.concat([Buffer.from([0x08, 0x02, 0x12]), varint(bytes.length), bytes, Buffer.from([0x18]), varint(bytes.length)]);
  const node = Buffer.concat([Buffer.from([0x0a]), varint(unixfs.length), unixfs]);
  return b58(Buffer.concat([Buffer.from([0x12, 0x20]), crypto.createHash("sha256").update(node).digest()]));
}

/** The IPFS hash in the CBOR map solc appends to runtime code (hex), or null when there is none. */
function metadataCidInCode(hex) {
  const code = Buffer.from(String(hex).replace(/^0x/, ""), "hex");
  if (code.length < 2) return null;
  const len = code.readUInt16BE(code.length - 2);
  if (len + 2 > code.length) return null;
  const cbor = code.subarray(code.length - 2 - len, code.length - 2);
  const at = cbor.indexOf(Buffer.from("64697066735822", "hex"));   // text(4) "ipfs", bytes(34)
  return at < 0 || at + 7 + 34 > cbor.length ? null : b58(cbor.subarray(at + 7, at + 7 + 34));
}

/** Every build's metadata JSON for a contract name, from a hardhat project's build-info. */
function metadataFromProject(project, name) {
  const dir = path.join(project, "artifacts", "build-info");
  const found = [];
  if (!fs.existsSync(dir)) return found;
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".json"))) {
    let info;
    try { info = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")); } catch { continue; }
    for (const [source, contracts] of Object.entries(info.output?.contracts ?? {})) {
      const meta = contracts[name]?.metadata;
      if (typeof meta === "string" && meta) found.push({ source, metadata: meta });
    }
  }
  return found;
}

/** Contracts of a hardhat-deploy folder: name, address and the metadata recorded at deployment, if it was. */
function fromDeployments(dir) {
  const out = [];
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".json") && !f.startsWith("."))) {
    let d;
    try { d = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8")); } catch { continue; }
    // a deployment recorded without its metadata (one deployed from a custom artifact) is held to the project's builds
    if (typeof d.address === "string") out.push({ name: path.basename(file, ".json"), address: d.address, metadata: typeof d.metadata === "string" ? d.metadata : null });
  }
  return out;
}

/** A JSON-RPC caller over fetch: the two reads this script needs. */
function rpcOf(url, fetchImpl = globalThis.fetch) {
  let id = 0;
  const call = async (method, params) => {
    const res = await fetchImpl(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`the RPC answered HTTP ${res.status}`);
    const json = await res.json();
    if (json.error) throw new Error(`the RPC refused ${method}`);
    return json.result;
  };
  return { getCode: (address) => call("eth_getCode", [address, "latest"]), chainId: async () => Number(BigInt(await call("eth_chainId", []))) };
}

/**
 * The record of one contract: the code at its address must end with the CID of one of the
 * candidate metadata files. `reader` has getCode(address).
 * @returns {{ ok: boolean, row?: object, metadata?: string, problem?: string }}
 */
async function recordOne(reader, { name, address, candidates }) {
  const code = await reader.getCode(address);
  if (!code || code === "0x") return { ok: false, problem: `${name}: no code at ${address}` };
  const inCode = metadataCidInCode(code);
  if (!inCode) return { ok: false, problem: `${name}: the code at ${address} carries no IPFS metadata hash` };
  for (const metadata of candidates) {
    const bytes = Buffer.from(metadata, "utf8");
    if (bytes.length <= MAX_SINGLE_CHUNK && cidV0(bytes) === inCode) {
      const meta = JSON.parse(metadata);
      return { ok: true, metadata, row: { address, codeHash: keccak256(code), codeBytes: (code.length - 2) / 2, metadataCid: inCode, metadataBytes: bytes.length, compiler: meta.compiler?.version ?? null, abiEntries: meta.output?.abi?.length ?? 0 } };
    }
  }
  return { ok: false, problem: `${name}: the code at ${address} names metadata ${inCode}, which is none of the ${candidates.length} build(s) given: it was built from other sources or settings` };
}

/** Adds a file to an IPFS node over kubo's HTTP API with the settings that give solc's CID; returns the node's hash. */
async function pinToKubo(api, bytes, name, { token = null, fetchImpl = globalThis.fetch } = {}) {
  const url = new URL("/api/v0/add", api);
  for (const [k, v] of Object.entries({ pin: "true", "cid-version": "0", "raw-leaves": "false", chunker: "size-262144", quieter: "true" })) url.searchParams.set(k, v);
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: "application/octet-stream" }), name);
  const res = await fetchImpl(url, { method: "POST", body: form, headers: token ? { authorization: `Bearer ${token}` } : {}, redirect: "error", signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`the IPFS node answered HTTP ${res.status}`);   // the body is never quoted: it may echo the token
  const text = await res.text();
  return JSON.parse(text.trim().split("\n").filter(Boolean).pop()).Hash;
}

/** record: see the head of this file. Returns { record, problems }. */
async function makeRecord({ reader, chainId, contracts, project, out, pin = null, pinToken = null, fetchImpl }) {
  const problems = [];
  const record = { version: 1, chainId, madeAt: new Date().toISOString(), contracts: {} };
  if (out) fs.mkdirSync(out, { recursive: true });
  for (const c of contracts) {
    const candidates = [...(c.metadata ? [c.metadata] : []), ...(project ? metadataFromProject(project, c.name).map((m) => m.metadata) : [])];
    if (candidates.length === 0) { problems.push(`${c.name}: no build of it under ${project ?? "(no --project)"}: compile first`); continue; }
    const got = await recordOne(reader, { name: c.name, address: c.address, candidates: [...new Set(candidates)] });
    if (!got.ok) { problems.push(got.problem); continue; }
    record.contracts[c.name] = got.row;
    if (out) fs.writeFileSync(path.join(out, `${c.name}.metadata.json`), got.metadata);
    if (pin) {
      try {
        const hash = await pinToKubo(pin, Buffer.from(got.metadata, "utf8"), `${c.name}.metadata.json`, { token: pinToken, fetchImpl });
        if (hash !== got.row.metadataCid) problems.push(`${c.name}: the IPFS node answered ${/^[A-Za-z0-9]{1,100}$/.test(String(hash)) ? hash : "another answer"}, not ${got.row.metadataCid}`);
        else record.contracts[c.name].pinned = true;
      } catch (err) {
        problems.push(`${c.name}: not pinned: ${err.message}`);
      }
    }
  }
  if (out) fs.writeFileSync(path.join(out, "record.json"), JSON.stringify(record, null, 2) + "\n");
  return { record, problems };
}

/** check: a record against the chain. Returns the problems, none when it holds. */
async function checkRecord({ reader, chainId, record }) {
  const problems = [];
  if (record.chainId !== chainId) problems.push(`the record is of chain ${record.chainId}; the RPC serves chain ${chainId}`);
  for (const [name, row] of Object.entries(record.contracts ?? {})) {
    const code = await reader.getCode(row.address);
    if (!code || code === "0x") { problems.push(`${name}: no code at ${row.address}`); continue; }
    if (keccak256(code) !== row.codeHash) problems.push(`${name}: the code at ${row.address} is not the code recorded`);
    if (metadataCidInCode(code) !== row.metadataCid) problems.push(`${name}: the code at ${row.address} names other metadata than the record`);
  }
  return problems;
}

/** abi: from an address alone. `gateway` serves /ipfs/<cid>. */
async function abiFromAddress({ reader, address, gateway, fetchImpl = globalThis.fetch }) {
  const code = await reader.getCode(address);
  if (!code || code === "0x") throw new Error(`no code at ${address}`);
  const cid = metadataCidInCode(code);
  if (!cid) throw new Error(`the code at ${address} carries no IPFS metadata hash`);
  const res = await fetchImpl(new URL(`/ipfs/${cid}`, gateway), { redirect: "follow", signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`the gateway answered HTTP ${res.status} for ${cid}: the metadata is not pinned where it can reach it`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > MAX_SINGLE_CHUNK || cidV0(bytes) !== cid) throw new Error(`the gateway's bytes are not those ${cid} names`);
  const meta = JSON.parse(bytes.toString("utf8"));
  return { cid, compiler: meta.compiler?.version ?? null, abi: meta.output.abi, sources: Object.keys(meta.sources ?? {}) };
}

function usage(message) {
  console.error(`${message}\nusage: node scripts/deployment-record.js record|check|abi … (the head of the file has each form)`);
  process.exit(2);
}

function parse(argv) {
  const [command, ...rest] = argv;
  const o = { command, contract: [] };
  for (let i = 0; i < rest.length; i += 1) {
    const name = rest[i];
    if (!["--rpc", "--out", "--project", "--deployments", "--contract", "--pin", "--record", "--address", "--gateway"].includes(name)) usage(`unknown argument ${name}`);
    const value = rest[i += 1];
    if (value === undefined) usage(`${name} needs a value`);
    if (name === "--contract") o.contract.push(value);
    else o[name.slice(2)] = value;
  }
  return o;
}

async function main() {
  const o = parse(process.argv.slice(2));
  if (!["record", "check", "abi"].includes(o.command)) usage("the command is record, check or abi");
  if (!o.rpc) usage("--rpc is needed");
  const reader = rpcOf(o.rpc);
  const chainId = await reader.chainId();
  const isAddress = (a) => /^0x[0-9a-fA-F]{40}$/.test(a);
  if (o.command === "record") {
    if (!o.out) usage("record needs --out <folder>");
    const project = path.resolve(o.project ?? path.join(__dirname, ".."));
    const contracts = o.deployments ? fromDeployments(path.resolve(o.deployments)) : [];
    for (const pair of o.contract) {
      const [name, address] = pair.split("=");
      if (!name || !isAddress(address ?? "")) usage(`--contract is Name=0xaddress, not ${pair}`);
      contracts.push({ name, address });
    }
    if (contracts.length === 0) usage("record needs --deployments <folder> or --contract Name=0x…");
    const { record, problems } = await makeRecord({ reader, chainId, contracts, project, out: path.resolve(o.out), pin: o.pin ?? null, pinToken: process.env.IPFS_PIN_TOKEN || null });
    console.table(Object.fromEntries(Object.entries(record.contracts).map(([n, r]) => [n, { address: r.address, metadataCid: r.metadataCid, codeBytes: r.codeBytes, pinned: r.pinned === true }])));
    for (const p of problems) console.error(`PROBLEM ${p}`);
    console.log(`${Object.keys(record.contracts).length} contract(s) recorded in ${path.join(o.out, "record.json")}`);
    process.exit(problems.length ? 1 : 0);
  }
  if (o.command === "check") {
    if (!o.record) usage("check needs --record <record.json>");
    const problems = await checkRecord({ reader, chainId, record: JSON.parse(fs.readFileSync(o.record, "utf8")) });
    for (const p of problems) console.error(`PROBLEM ${p}`);
    if (!problems.length) console.log("The record holds: every address has the code and the metadata hash recorded.");
    process.exit(problems.length ? 1 : 0);
  }
  if (!isAddress(o.address ?? "")) usage("abi needs --address 0x…");
  if (!o.gateway) usage("abi needs --gateway <url>");
  const got = await abiFromAddress({ reader, address: o.address, gateway: o.gateway });
  console.log(JSON.stringify(got.abi, null, 2));
  console.error(`metadata ${got.cid}, compiler ${got.compiler}, ${got.abi.length} ABI entries`);
}

module.exports = { cidV0, metadataCidInCode, metadataFromProject, fromDeployments, recordOne, makeRecord, checkRecord, abiFromAddress, pinToKubo, MAX_SINGLE_CHUNK };

if (require.main === module) {
  main().catch((err) => {
    console.error(`deployment-record: ${err.message}`);
    process.exit(1);
  });
}
