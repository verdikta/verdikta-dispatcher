#!/usr/bin/env bash
# flatten.sh: one flattened source file per deployable contract, in flat/ (for a manual
# verification or a review). The braces of each file are counted: the two numbers should match.
#   ./flatten.sh                       all six contracts
#   ./flatten.sh ReputationKeeper      only that one
set -euo pipefail
names=("$@")
[ ${#names[@]} -gt 0 ] || names=(ReputationAggregator ReputationKeeper ReputationKeeperLens JuryBeacons ScoringLib AggregatorLib)
mkdir -p flat
for n in "${names[@]}"; do
  [ -f "contracts/$n.sol" ] || { echo "no contracts/$n.sol" >&2; exit 1; }
  npx hardhat flatten "contracts/$n.sol" > "flat/$n.sol"
  echo "flat/$n.sol: $(grep -o '{' "flat/$n.sol" | wc -l) opening, $(grep -o '}' "flat/$n.sol" | wc -l) closing braces"
done
