// SPDX-License-Identifier: MIT
// Written by reputationBasedAggregator/foundry/ci/interfaces.js --write from the ABI of JuryBeacons.
pragma solidity ^0.8.23;

interface IJuryBeacons {
    error AlreadyStarted();
    error InvalidConfig();
    error NotApproved();
    error OutOfGas();
    error OwnableInvalidOwner(address owner);
    error OwnableUnauthorizedAccount(address account);

    event Approval(address indexed aggregator, bool ok);
    event BeaconCalled(
        address indexed aggregator, bytes32 indexed aggId, uint256 index, bytes32 indexed key, uint256 deadline
    );
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event SilentCharged(address indexed aggregator, bytes32 indexed aggId);

    function ST_EXPIRED() external view returns (uint8);
    function ST_NONE() external view returns (uint8);
    function ST_PENDING() external view returns (uint8);
    function ST_READY() external view returns (uint8);
    function approved(address) external view returns (bool);
    function chargeSilent(address aggregator, bytes32 aggId) external;
    function getBeacons(address aggregator, bytes32 aggId)
        external
        view
        returns (bytes32[] memory keys, uint256 atBlock, uint256 deadline);
    function keeper() external view returns (address);
    function owner() external view returns (address);
    function polled() external view returns (uint8);
    function quorum() external view returns (uint8);
    function renounceOwnership() external;
    function result(address aggregator, bytes32 aggId)
        external
        view
        returns (uint8 state, bytes32 mix, uint256 readyAt, address[] memory payees);
    function setApproved(address aggregator, bool ok) external;
    function setParams(uint8 polled_, uint8 quorum_, uint40 timeout_) external;
    function start(
        bytes32 aggId,
        bytes32 seed,
        uint64 cls,
        uint256 atBlock,
        uint256 atTime,
        uint8 quorum_,
        uint256 maxFee
    ) external returns (uint256 picked);
    function timeout() external view returns (uint40);
    function transferOwnership(address newOwner) external;
}
