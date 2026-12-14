#!/usr/bin/env bash
# monitor.sh: the state of the v2 deployment (parameters, wiring, arbiters by status, class lists).
#   ./monitor.sh [network]
set -euo pipefail
export NODE_NO_WARNINGS=1
npx hardhat run scripts/monitor-contracts.js --network "${1:-${HARDHAT_NETWORK:-base_sepolia}}"
