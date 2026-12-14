#!/usr/bin/env bash
# single-query.sh: one v2 round, driven from the request to its result.
#   ./single-query.sh                         base_sepolia, class 128, Small jury, no beacons
#   ./single-query.sh base                    mainnet
#   CLASS=717 BEACONS=1 JURY=medium ./single-query.sh
# Settings: scripts/single-query.js.
set -euo pipefail
npx hardhat run scripts/single-query.js --network "${1:-${HARDHAT_NETWORK:-base_sepolia}}"
