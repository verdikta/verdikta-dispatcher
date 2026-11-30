// SPDX-License-Identifier: MIT
pragma solidity ^0.8.21;

/// @dev Test only: a beacon contract whose quorum() answers 0 the first time it is read in a transaction and
///      30 every later time (it tells them apart by the storage read's cold or warm gas cost). The
///      aggregator must size a request's escrow and store its beacon count from ONE read (liveness audit
///      2026-11-30): with two reads this contract made a round credit more than it held.
contract FlipQuorumBeacons {
    uint256 private marker = 1;

    function quorum() external view returns (uint8) {
        uint256 g = gasleft();
        uint256 m = marker;
        g -= gasleft();
        return g > 1000 ? 0 : uint8(29 + m);
    }
}
