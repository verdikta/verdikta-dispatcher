// SPDX-License-Identifier: MIT
// Written by reputationBasedAggregator/foundry/ci/interfaces.js --write from the ABI of MockLinkToken.
pragma solidity ^0.8.23;

interface IMockLinkToken {
    function allowance(address, address) external view returns (uint256);
    function approve(address spender, uint256 value) external returns (bool);
    function balanceOf(address) external view returns (uint256);
    function decimals() external view returns (uint8);
    function name() external view returns (string memory);
    function symbol() external view returns (string memory);
    function totalSupply() external view returns (uint256);
    function transfer(address to, uint256 value) external returns (bool);
    function transferAndCall(address to, uint256 value, bytes memory data) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
}
