#!/usr/bin/env node
// The Foundry build is the same code as the Hardhat build that deploys: after `forge build` at the root and
// `npx hardhat compile` in reputationBasedAggregator, every contract below has the same runtime code in both,
// outside each build's immutable and library-link positions (which must be at the same offsets) and solc's
// metadata trailer (it hashes source paths, which differ). Also: forge compiled with Hardhat's settings.
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const APP = path.join(ROOT, 'reputationBasedAggregator');
const CONTRACTS = ['AggregatorLib', 'JuryBeacons', 'KeeperState', 'ReputationAggregator', 'ReputationKeeper',
  'ReputationKeeperLens', 'ScoringLib'];
const TEST_CONTRACTS = ['TestOperator', 'MockLinkToken', 'MockHistory', 'TestToken', 'EvilBeacons', 'FlipQuorumBeacons'];
let bad = 0;
const fail = (m) => { console.error(`::error::${m}`); bad++; };

// Hardhat: the build info that holds each source's output, and its settings
const biDir = path.join(APP, 'artifacts/build-info');
const buildInfos = fs.readdirSync(biDir).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(biDir, f), 'utf8')));
function hardhat(name, test) {
  const src = `contracts/${test ? 'test/' : ''}${name}.sol`;
  for (const bi of buildInfos) {
    const c = bi.output.contracts && bi.output.contracts[src] && bi.output.contracts[src][name];
    if (c) return { evm: c.evm.deployedBytecode, settings: bi.input.settings, solc: bi.solcLongVersion };
  }
  throw new Error(`no Hardhat output for ${src}`);
}
function forge(name) {
  const a = JSON.parse(fs.readFileSync(path.join(APP, 'foundry/out', `${name}.sol`, `${name}.json`), 'utf8'));
  return { evm: a.deployedBytecode, metadata: a.metadata };
}

/** runtime code as a byte array, with the given [start, length] ranges zeroed and the CBOR trailer cut */
function normalize(hex, ranges) {
  const b = Buffer.from(hex.replace(/^0x/, '').replace(/__\$[0-9a-f]{34}\$__/g, '0'.repeat(40)), 'hex');
  if (b.length === 0) return b;   // no runtime code (a library of internal functions only)
  for (const [s, l] of ranges) b.fill(0, s, s + l);
  const trailer = b.readUInt16BE(b.length - 2) + 2;
  return b.subarray(0, b.length - trailer);
}
const immRanges = (refs) => Object.values(refs || {}).flat().map((r) => [r.start, r.length]);
const linkRanges = (refs) => Object.values(refs || {}).flatMap((libs) => Object.values(libs).flat()).map((r) => [r.start, r.length]);
const key = (ranges) => ranges.map(([s, l]) => `${s}:${l}`).sort().join(',');
const libNames = (refs) => Object.values(refs || {}).flatMap((libs) => Object.keys(libs)).sort().join(',');

let settingsChecked = false;
for (const [name, test] of [...CONTRACTS.map((c) => [c, false]), ...TEST_CONTRACTS.map((c) => [c, true])]) {
  let h, f;
  try { h = hardhat(name, test); f = forge(name); } catch (e) { fail(e.message); continue; }
  if (!settingsChecked) {
    settingsChecked = true;
    const m = f.metadata;
    const want = { solc: h.solc.split('+')[0], optimizer: h.settings.optimizer, viaIR: !!h.settings.viaIR, evm: h.settings.evmVersion };
    const got = { solc: m.compiler.version.split('+')[0], optimizer: { enabled: m.settings.optimizer.enabled, runs: m.settings.optimizer.runs },
      viaIR: !!m.settings.viaIR, evm: m.settings.evmVersion };
    if (want.solc !== got.solc || want.viaIR !== got.viaIR || want.evm !== got.evm ||
      want.optimizer.enabled !== got.optimizer.enabled || want.optimizer.runs !== got.optimizer.runs)
      fail(`forge's settings ${JSON.stringify(got)} are not Hardhat's ${JSON.stringify(want)}`);
    else console.log(`settings: solc ${got.solc}, optimizer ${got.optimizer.runs} runs, viaIR ${got.viaIR}, ${got.evm}`);
  }
  const hImm = immRanges(h.evm.immutableReferences), fImm = immRanges(f.evm.immutableReferences);
  const hLink = linkRanges(h.evm.linkReferences), fLink = linkRanges(f.evm.linkReferences);
  if (key(hImm) !== key(fImm)) fail(`${name}: immutable positions differ`);
  if (key(hLink) !== key(fLink) || libNames(h.evm.linkReferences) !== libNames(f.evm.linkReferences)) fail(`${name}: library links differ`);
  const a = normalize(h.evm.object, [...hImm, ...hLink]);
  const b = normalize(f.evm.object, [...fImm, ...fLink]);
  if (!a.equals(b)) fail(`${name}: runtime code differs (Hardhat ${a.length} B, forge ${b.length} B)`);
  else console.log(`${name}: same runtime code, ${a.length} B${hImm.length ? `, ${hImm.length} immutable refs` : ''}${hLink.length ? `, ${hLink.length} library links` : ''}`);
}
if (bad) { console.error(`${bad} problem(s)`); process.exit(1); }
