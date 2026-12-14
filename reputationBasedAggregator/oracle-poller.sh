#!/usr/bin/env bash
# oracle-poller.sh: every arbiter of the v2 keeper with its status, scores and health call.
#   ./oracle-poller.sh [network]
#   ORACLE_ADDR=0x… CLASS=128 ALL=1 narrow or widen the list (see scripts/oracle-poller.js)
set -euo pipefail
export NODE_NO_WARNINGS=1
npx hardhat run scripts/oracle-poller.js --network "${1:-${HARDHAT_NETWORK:-base_sepolia}}"
