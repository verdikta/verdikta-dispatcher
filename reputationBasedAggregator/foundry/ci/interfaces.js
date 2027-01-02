#!/usr/bin/env node
// The test base reaches the contracts through interfaces (test/base/interfaces/), never through their
// sources, so a proof's new test file compiles alone (README, "Tests reach the contracts through
// interfaces"). This script holds each interface to its contract's ABI, as forge built both:
//
//   node reputationBasedAggregator/foundry/ci/interfaces.js           check (CI): run after `forge build`
//   node reputationBasedAggregator/foundry/ci/interfaces.js --write   write the interfaces with `cast interface`
//
// The check compares every function, event and error (name, input and output types with struct fields in
// order, `indexed`, state mutability) of the interface's artifact with its contract's ABI; for the keeper,
// the ABI is ReputationKeeper's own plus ReputationKeeperLens's views, which the keeper serves at its own
// address through its fallback. The interfaces folder must hold exactly the files this script writes.
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '../../..');
const OUT = path.join(ROOT, 'reputationBasedAggregator/foundry/out');
const DIR = path.join(ROOT, 'reputationBasedAggregator/foundry/test/base/interfaces');

// interface name -> the contracts whose ABIs it carries, and the struct library cast writes renamed
const SPECS = [
  { name: 'IReputationAggregator', contracts: ['ReputationAggregator'], libs: { ReputationAggregator: 'AggregatorTypes' } },
  { name: 'IReputationKeeper', contracts: ['ReputationKeeper', 'ReputationKeeperLens'],
    libs: { KeeperState: 'KeeperTypes', ReputationKeeperLens: 'KeeperLensTypes' } },
  { name: 'IJuryBeacons', contracts: ['JuryBeacons'], libs: {} },
  { name: 'ITestOperator', contracts: ['TestOperator'], libs: {} },
  { name: 'IMockHistory', contracts: ['MockHistory'], libs: {} },
  { name: 'IMockLinkToken', contracts: ['MockLinkToken'], libs: {} },
  { name: 'ITestToken', contracts: ['TestToken'], libs: {} },
];

const artifact = (file, name) => JSON.parse(fs.readFileSync(path.join(OUT, `${file}.sol`, `${name}.json`), 'utf8'));
const sig = (f) => `${f.type}:${f.name || ''}(${(f.inputs || []).map((i) => i.type).join(',')})`;

/** The ABI an interface stands for: the first contract's, then the others' entries it lacks. */
function contractAbi(spec) {
  const own = artifact(spec.contracts[0], spec.contracts[0]).abi;
  const seen = new Set(own.map(sig));
  const rest = spec.contracts.slice(1).flatMap((c) => artifact(c, c).abi)
    .filter((f) => f.type !== 'constructor' && !seen.has(sig(f)));
  return [...own, ...rest];
}

/** What a call site sees of an entry: no constructor, fallback or receive (an interface has none). */
function canonical(abi) {
  const param = (p) => ({ name: p.name, type: p.type, indexed: !!p.indexed,
    components: p.components ? p.components.map(param) : undefined });
  return abi.filter((f) => ['function', 'event', 'error'].includes(f.type))
    .map((f) => JSON.stringify({ type: f.type, name: f.name, inputs: (f.inputs || []).map(param),
      outputs: (f.outputs || []).map(param), stateMutability: f.stateMutability || null, anonymous: !!f.anonymous }))
    .sort();
}

function write() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ifc-'));
  fs.rmSync(DIR, { recursive: true, force: true });
  fs.mkdirSync(DIR, { recursive: true });
  for (const spec of SPECS) {
    const abiFile = path.join(tmp, `${spec.name}.json`);
    fs.writeFileSync(abiFile, JSON.stringify(contractAbi(spec)));
    const outFile = path.join(tmp, `${spec.name}.sol`);
    execFileSync('cast', ['interface', '-n', spec.name, '--pragma', '^0.8.23', abiFile, '-o', outFile], { stdio: 'pipe' });
    let src = fs.readFileSync(outFile, 'utf8');
    for (const [from, to] of Object.entries(spec.libs)) {
      src = src.replace(new RegExp(`\\blibrary ${from}\\b`, 'g'), `library ${to}`)
        .replace(new RegExp(`\\b${from}\\.`, 'g'), `${to}.`);
    }
    src = src.replace('// SPDX-License-Identifier: UNLICENSED',
      `// SPDX-License-Identifier: MIT\n// Written by reputationBasedAggregator/foundry/ci/interfaces.js --write from the ABI of ${spec.contracts.join(' + ')}.`);
    fs.writeFileSync(path.join(DIR, `${spec.name}.sol`), src);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`wrote ${SPECS.length} interfaces in ${path.relative(ROOT, DIR)}; run forge build, then this script without --write`);
}

function check() {
  let bad = 0;
  const expected = new Set(SPECS.map((s) => `${s.name}.sol`));
  for (const f of fs.readdirSync(DIR)) {
    if (!expected.has(f)) { console.error(`::error::${f} in the interfaces folder is not an interface this script writes`); bad++; }
  }
  for (const spec of SPECS) {
    let got;
    try { got = canonical(artifact(spec.name, spec.name).abi); } catch (e) {
      console.error(`::error::no artifact for ${spec.name}: run forge build first`); bad++; continue;
    }
    const want = canonical(contractAbi(spec));
    const missing = want.filter((x) => !got.includes(x));
    const extra = got.filter((x) => !want.includes(x));
    if (missing.length || extra.length) {
      bad++;
      console.error(`::error::${spec.name} differs from the ABI of ${spec.contracts.join(' + ')}`);
      for (const m of missing) console.error(`  missing: ${m}`);
      for (const x of extra) console.error(`  extra:   ${x}`);
    } else console.log(`${spec.name}: ${want.length} entries, equal to the ABI`);
  }
  if (bad) { console.error(`${bad} problem(s); node ${path.relative(ROOT, __filename)} --write rewrites the interfaces`); process.exit(1); }
}

if (process.argv.includes('--write')) write(); else check();
