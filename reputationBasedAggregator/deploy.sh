#!/usr/bin/env bash
# deploy.sh: deploy the v2 contracts with hardhat-deploy (deploy/).
# ----------------------------------------------------------
# Deploy sequence:
#   1. aggregator  AggregatorLib, ScoringLib and ReputationAggregator
#   2. keeper      ReputationKeeper (which creates its lens) and JuryBeacons, then the wiring:
#                  the keeper approves the aggregator, JuryBeacons gets its role, and the
#                  aggregator is pointed at both
#   3. config      the aggregator's limits and parameters, once per network
# A contract already recorded in deployments/<network>/ is kept, and the keeper step refuses to
# rewire a live aggregator (ALLOW_REWIRE=1 only where nothing is live).
#
# Run with:
#   ./deploy.sh
#   # or explicitly:
#   NET=base_sepolia ./deploy.sh
# ----------------------------------------------------------

set -euo pipefail

# Load HARDHAT_NETWORK from .env if it exists
if [ -f .env ]; then
  set -a; source .env; set +a
fi

NET=${NET:-${HARDHAT_NETWORK:-base_sepolia}}

echo "=== Verdikta Deployment Script (Hardhat) ==="
echo "Deploying aggregator + keeper + beacons + config to ${NET}..."

# Use --reset to force redeployment even when compiled bytecode is the same
# npx hardhat deploy --network "${NET}" --tags aggregator,keeper,config --reset
npx hardhat deploy --network "${NET}" --tags aggregator,keeper,config

echo "All deployments finished."

