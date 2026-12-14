#!/usr/bin/env bash
# test.sh: the contract test suite, on Hardhat's in-process network. It deploys its own contracts
# and moves the clock, so it never runs against a live network.
#   ./test.sh                         the whole suite
#   ./test.sh test/beacons.test.js    one file
set -euo pipefail
npx hardhat test --network hardhat "$@"
