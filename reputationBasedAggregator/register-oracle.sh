#!/usr/bin/env bash
# register-oracle.sh: register arbiters with the v2 keeper (see scripts/register-oracle.js).
# An arbiter's node normally registers itself with the arbiter repository's installer, which also
# keeps the hash chains; this registers with a head of 0 unless CHAIN_HEADS is given.
#   ORACLE_ADDR=0x… JOB_IDS=<id>,<id> [CLASSES=128] [FEE=0.00002] ./register-oracle.sh [network]
set -euo pipefail
npx hardhat run scripts/register-oracle.js --network "${1:-${HARDHAT_NETWORK:-base_sepolia}}"
