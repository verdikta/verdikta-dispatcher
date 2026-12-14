#!/usr/bin/env bash
# agg-history.sh: the history of one v2 round (events, slots, beacons, result).
#   ./agg-history.sh <round number or bytes32 id> [network]
# The aggregator is AGGREGATOR_ADDRESS, else the deployment record of the network.
set -euo pipefail
[ -n "${1:-}" ] || { echo "usage: $0 <round number or bytes32 id> [network]" >&2; exit 1; }
HARDHAT_NETWORK="${2:-${HARDHAT_NETWORK:-base_sepolia}}" node scripts/agg-history.js --aggid "$1"
