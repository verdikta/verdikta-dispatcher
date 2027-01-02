// SPDX-License-Identifier: MIT
// Written by reputationBasedAggregator/foundry/ci/interfaces.js --write from the ABI of TestOperator.
pragma solidity ^0.8.23;

interface ITestOperator {
    event OracleRequest(
        bytes32 indexed specId,
        address requester,
        bytes32 requestId,
        uint256 payment,
        address callbackAddr,
        bytes4 callbackFunctionId,
        uint256 cancelExpiration,
        uint256 dataVersion,
        bytes data
    );
    event OracleResponse(bytes32 indexed requestId);

    function bigOwner() external view returns (bool);
    function bomb() external view returns (bool);
    function fulfillOracleRequest2(
        bytes32 requestId,
        uint256 payment,
        address callbackAddress,
        bytes4 callbackFunctionId,
        uint256 expiration,
        bytes memory data
    ) external returns (bool success);
    function gate() external view returns (address);
    function isAuthorizedSender(address s) external view returns (bool);
    function link() external view returns (address);
    function onTokenTransfer(address sender, uint256 amount, bytes memory data) external;
    function owner() external view returns (address);
    function setAuthorizedSenders(address[] memory senders) external;
    function setBigOwner(bool b) external;
    function setBomb(bool b) external;
    function setGate(address keeper) external;
    function setShortOwner(bool b) external;
    function setStrict(bool s) external;
    function shortOwner() external view returns (bool);
    function strict() external view returns (bool);
}
