#!/usr/bin/env bash
# A listing's image is built in one folder and the arbiters' runner runs every claim in another, on the out/
# and cache/ the image holds, with no network. This holds the committed tree to that: run it after
# `forge build` at the root. It copies the built tree to a scratch folder, checks that forge builds nothing
# again there, adds the proof probe as a claim's new test file, times its build against the listing's limit,
# and runs it and the suite with the runner's fuzz seed.
set -euo pipefail
root=$(cd "$(dirname "$0")/../../.." && pwd)
limit=${CLAIM_BUILD_LIMIT_SECONDS:-30}
seed=${FORGE_FUZZ_SEED:-0x76657264696b7461}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
moved="$work/moved"
mkdir "$moved"
(cd "$root" && tar --exclude=.git --exclude=node_modules -cf - .) | (cd "$moved" && tar -xf -)
cd "$moved"

out=$(forge build 2>&1)
echo "$out"
if ! grep -q "No files changed, compilation skipped" <<<"$out"; then
  echo "::error::the moved tree compiled again: a claim's build would start cold"; exit 1
fi

mkdir -p reputationBasedAggregator/foundry/test/poc
cp reputationBasedAggregator/foundry/ci/probe/ProofProbe.t.sol reputationBasedAggregator/foundry/test/poc/
start=$(date +%s.%N)
forge build
secs=$(awk -v a="$start" -v b="$(date +%s.%N)" 'BEGIN { printf "%.2f", b - a }')
echo "a claim's build (one new test file): ${secs} s (limit here ${limit} s; the listing allows its buildSeconds)"
if awk -v s="$secs" -v l="$limit" 'BEGIN { exit !(s > l) }'; then echo "::error::a claim's build took ${secs} s"; exit 1; fi

forge test --fuzz-seed "$seed" --match-path 'reputationBasedAggregator/foundry/test/poc/*'
for i in 1 2 3; do forge test --fuzz-seed "$seed" > "$work/run$i.txt" 2>&1 || { cat "$work/run$i.txt"; exit 1; }; tail -1 "$work/run$i.txt"; done
