#!/usr/bin/env bash
# simultaneous-tests-loop.sh: ./simultaneous-tests.sh five times, 30 s apart, into test_results.log.
for i in {1..5}; do echo "=== Test Run $i at $(date) ==="; ./simultaneous-tests.sh "$@"; echo ""; sleep 30; done > test_results.log 2>&1
