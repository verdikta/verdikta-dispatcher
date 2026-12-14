#!/usr/bin/env bash
# single-query.sh: one v2 round, driven from the request to its result.
#   ./single-query.sh                         base_sepolia, class 128, Small jury, no beacons
#   ./single-query.sh base                    mainnet
#   CLASS=717 BEACONS=1 JURY=medium ./single-query.sh
#   AGG_ID=30 ./single-query.sh               no new request: take up round 30 where it stands
# Settings: scripts/single-query.js.
set -euo pipefail
npx hardhat run scripts/single-query.js --network "${1:-${HARDHAT_NETWORK:-base_sepolia}}"
