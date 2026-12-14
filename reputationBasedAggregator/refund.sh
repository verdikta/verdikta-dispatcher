#!/usr/bin/env bash
# refund.sh: settle a round that is past its deadline (optional), then withdraw your ETH credit.
#   ./refund.sh                    withdraw your credit on base_sepolia
#   ./refund.sh 12                 settle round 12 if it is due, then withdraw
#   ./refund.sh 12 base            the same on mainnet
#   ./refund.sh "" base            only withdraw, on mainnet
# Keys load through hardhat.config (../../secrets/.env.secrets).
set -euo pipefail
[ -n "${1:-}" ] && export AGG_ID="$1"
npx hardhat run scripts/refund.js --network "${2:-${HARDHAT_NETWORK:-base_sepolia}}"
