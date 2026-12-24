#!/usr/bin/env node
// The vendored dependencies under reputationBasedAggregator/foundry/lib are the bytes vendored.json records,
// and those bytes are their upstream release's:
//
//   node reputationBasedAggregator/foundry/ci/check-vendored.js              every file and its SHA-256, no more, no less
//   node reputationBasedAggregator/foundry/ci/check-vendored.js --upstream   and each file is its source's file: the npm
//        tarball (fetched, held to the integrity package-lock.json locks) or the git commit its tag names
//   node reputationBasedAggregator/foundry/ci/check-vendored.js --installed  and the OpenZeppelin files are the ones
//        Hardhat reads from node_modules after `npm ci` (so both builds compile the same dependency)
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '../../..');
const APP = path.join(ROOT, 'reputationBasedAggregator');
const LIB = path.join(APP, 'foundry/lib');
const manifest = JSON.parse(fs.readFileSync(path.join(LIB, 'vendored.json'), 'utf8'));
const sources = Object.fromEntries(manifest.sources.map((s) => [s.id, s]));
const sha256 = (buf) => '0x' + crypto.createHash('sha256').update(buf).digest('hex');
let bad = 0;
const fail = (msg) => { console.error(`::error::${msg}`); bad++; };

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) fail(`a symbolic link: ${path.relative(LIB, p)}`);
    else if (e.isDirectory()) out.push(...walk(p));
    else out.push(path.relative(LIB, p).split(path.sep).join('/'));
  }
  return out;
}

// 1. the files and their hashes
const listed = new Map(manifest.files.map((f) => [f.path, f]));
const present = walk(LIB).filter((p) => p !== 'vendored.json');
for (const p of present) if (!listed.has(p)) fail(`${p} is vendored but vendored.json does not list it`);
for (const f of manifest.files) {
  const abs = path.join(LIB, f.path);
  if (!fs.existsSync(abs)) { fail(`${f.path} is listed but missing`); continue; }
  if (sha256(fs.readFileSync(abs)) !== f.sha256) fail(`${f.path} is not its recorded bytes`);
  if (!sources[f.source]) fail(`${f.path} names an unknown source ${f.source}`);
  const folder = f.path.startsWith('@openzeppelin/contracts/') ? 'openzeppelin' : f.path.startsWith('forge-std/') ? 'forge-std' : null;
  const want = f.path === '@openzeppelin/contracts/LICENSE' ? 'openzeppelin-license' : folder;
  if (f.source !== want) fail(`${f.path} is listed under ${f.source}, its folder's source is ${want}`);
}
console.log(`${manifest.files.length} vendored files match their recorded SHA-256`);

// 2. the sources
if (process.argv.includes('--upstream')) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vendored-'));
  for (const s of manifest.sources) {
    if (s.kind === 'npm') {
      const lock = JSON.parse(fs.readFileSync(path.join(APP, 'package-lock.json'), 'utf8')).packages[`node_modules/${s.package}`];
      if (!lock || lock.version !== s.version || lock.integrity !== s.integrity || lock.resolved !== s.tarball)
        fail(`${s.package} ${s.version} is not what package-lock.json locks (${lock && lock.version})`);
      const tgz = path.join(tmp, `${s.id}.tgz`);
      execFileSync('curl', ['-fsSL', '-o', tgz, s.tarball]);
      const [alg, b64] = s.integrity.split('-');
      if (crypto.createHash(alg).update(fs.readFileSync(tgz)).digest('base64') !== b64) { fail(`${s.tarball} does not match its integrity`); continue; }
      const dir = path.join(tmp, s.id);
      fs.mkdirSync(dir);
      execFileSync('tar', ['-xzf', tgz, '-C', dir]);
      for (const f of manifest.files.filter((x) => x.source === s.id)) {
        const up = path.join(dir, f.from);
        if (!fs.existsSync(up) || sha256(fs.readFileSync(up)) !== f.sha256) fail(`${f.path} is not ${s.package}@${s.version}'s ${f.from}`);
      }
    } else if (s.kind === 'git') {
      const refs = execFileSync('git', ['ls-remote', s.repository, `refs/tags/${s.tag}`, `refs/tags/${s.tag}^{}`], { encoding: 'utf8' });
      const lines = refs.trim().split('\n').filter(Boolean).map((l) => l.split('\t'));
      const peeled = lines.find(([, r]) => r.endsWith('^{}')) || lines[0];
      if (!peeled || peeled[0] !== s.commit) fail(`${s.repository} tag ${s.tag} names ${peeled && peeled[0]}, not ${s.commit}`);
      const slug = s.repository.replace('https://github.com/', '');
      for (const f of manifest.files.filter((x) => x.source === s.id)) {
        const buf = execFileSync('curl', ['-fsSL', `https://raw.githubusercontent.com/${slug}/${s.commit}/${f.from}`]);
        if (sha256(buf) !== f.sha256) fail(`${f.path} is not ${s.repository}@${s.tag}'s ${f.from}`);
      }
    } else fail(`unknown source kind ${s.kind}`);
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('every vendored file is its source\'s file');
}

// 3. what Hardhat reads
if (process.argv.includes('--installed')) {
  const oz = sources.openzeppelin;
  const pkg = path.join(APP, 'node_modules', oz.package);
  const version = JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')).version;
  if (version !== oz.version) fail(`node_modules has ${oz.package} ${version}, vendored.json ${oz.version}`);
  for (const f of manifest.files.filter((x) => x.source === 'openzeppelin')) {
    const inst = path.join(pkg, f.path.slice(`${oz.package}/`.length));
    if (!fs.existsSync(inst) || sha256(fs.readFileSync(inst)) !== f.sha256) fail(`${f.path} differs from the installed ${oz.package}`);
  }
  console.log('the vendored OpenZeppelin files are the files Hardhat reads');
}

if (bad) { console.error(`${bad} problem(s)`); process.exit(1); }
