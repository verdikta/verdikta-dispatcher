#!/usr/bin/env bash
# size-contracts.sh: the size of every deployable contract against the limits (24,576 bytes of
# runtime code, 49,152 of initcode). Compiles first. test/size.test.js asserts the same limits.
set -euo pipefail
npx hardhat compile --quiet
node -e '
const names = ["ReputationAggregator", "ReputationKeeper", "ReputationKeeperLens", "JuryBeacons", "ScoringLib", "AggregatorLib"];
let over = false;
for (const n of names) {
  const a = require(`./artifacts/contracts/${n}.sol/${n}.json`);
  const runtime = (a.deployedBytecode.length - 2) / 2, init = (a.bytecode.length - 2) / 2;
  if (runtime >= 24576 || init >= 49152) over = true;
  console.log(`${n.padEnd(22)} runtime ${String(runtime).padStart(6)} B (${(100 * runtime / 24576).toFixed(1)}%, ${24576 - runtime} B left)   initcode ${String(init).padStart(6)} B`);
}
if (over) { console.error("OVER A LIMIT"); process.exit(1); }
'
