// SPDX-License-Identifier: MIT
// Written by reputationBasedAggregator/foundry/ci/interfaces.js --write from the ABI of MockHistory.
pragma solidity ^0.8.23;

interface IMockHistory {
    fallback() external;

    function set(uint256 n, bytes32 h) external;
}
