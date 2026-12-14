#!/usr/bin/env bash
# simultaneous-tests.sh: several v2 rounds at once, each driven to its result.
#   ./simultaneous-tests.sh [network]         default base_sepolia; NUM_QUERIES=3
#   NUM_QUERIES=5 BEACONS=1 ./simultaneous-tests.sh
# Settings: scripts/simultaneous-tests.js and scripts/single-query.js.
set -euo pipefail
npx hardhat run scripts/simultaneous-tests.js --network "${1:-${HARDHAT_NETWORK:-base_sepolia}}"
