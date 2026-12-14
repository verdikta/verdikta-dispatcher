#!/usr/bin/env bash
# unregister-oracle.sh: requestExit, then (after the unbonding period) completeExit, for the named
# arbiters (see scripts/unregister-oracle.js). Reports only, unless SEND=1.
#   ORACLE_ADDR=0x… JOB_IDS=<id>,<id> [SEND=1] ./unregister-oracle.sh [network]
#   KEYS=0x…,0x… [SEND=1] ./unregister-oracle.sh [network]
set -euo pipefail
npx hardhat run scripts/unregister-oracle.js --network "${1:-${HARDHAT_NETWORK:-base_sepolia}}"
