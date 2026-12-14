#!/usr/bin/env bash
# verify.sh: verify every contract of the v2 deployment on the block explorer (the two libraries,
# the aggregator, the keeper and its lens, JuryBeacons), from the hardhat-deploy records.
#   ./verify.sh [network]        default: HARDHAT_NETWORK, else base_sepolia
# Needs ETHERSCAN_API_KEY or BASESCAN_API_KEY (../../secrets/.env.secrets or .env).
set -euo pipefail
npx hardhat run scripts/verify-all.js --network "${1:-${HARDHAT_NETWORK:-base_sepolia}}"
