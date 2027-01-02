// SPDX-License-Identifier: MIT
// Written by reputationBasedAggregator/foundry/ci/interfaces.js --write from the ABI of ReputationAggregator.
pragma solidity ^0.8.23;

library AggregatorTypes {
    struct Jury {
        uint8 K;
        uint8 M;
        uint8 N;
        uint8 P;
        uint40 timeout;
    }

    struct SlotView {
        address oracle;
        uint96 fee;
        bytes32 key;
        address payee;
        uint40 committedAt;
        uint8 flags;
        uint8 qcode;
        bytes32 commitHash;
    }
}

interface IReputationAggregator {
    error BadInput();
    error BadSelectionCount();
    error DrawExpired();
    error EnforcedPause();
    error EthTransferFailed();
    error ExpectedPause();
    error InsufficientPayment();
    error InvalidConfig();
    error KeeperNotSet();
    error NotAuthorized();
    error NotDue();
    error NothingOwed();
    error OutOfGas();
    error OwnableInvalidOwner(address owner);
    error OwnableUnauthorizedAccount(address account);
    error ReentrancyGuardReentrantCall();
    error SeedExpired();
    error TooEarly();
    error UnknownRequest();
    error WrongPhase();

    event BasePayment(bytes32 indexed aggRequestId, uint256 pollIndex, address indexed payee, uint256 amount);
    event BeaconPayment(bytes32 indexed aggRequestId, address indexed payee, uint256 amount);
    event BeaconStageStarted(bytes32 indexed aggRequestId, uint256 beacons);
    event BonusPayment(bytes32 indexed aggRequestId, uint256 pollIndex, address indexed payee, uint256 amount);
    event CommitPayment(bytes32 indexed aggRequestId, address indexed payee, uint256 amount);
    event CommitPhaseComplete(bytes32 indexed aggRequestId, uint256 promoted);
    event CommitReceived(bytes32 indexed aggRequestId, uint256 pollIndex, bytes32 commitHash);
    event CommitWindowClosed(bytes32 indexed aggRequestId, uint256 closeBlock);
    event DeclineQuorum(bytes32 indexed aggRequestId, uint8 blame, uint16 mode);
    event Declined(bytes32 indexed aggRequestId, uint256 pollIndex, uint8 blame, uint16 mode);
    event EthWithdrawn(address indexed payee, uint256 amount);
    event EvaluationFailed(bytes32 indexed aggRequestId, uint8 phase);
    event ExcludedClassesSet(address indexed requester, uint64[] classes);
    event FulfillAIEvaluation(bytes32 indexed aggRequestId, uint256[] aggregated, string justifications);
    event JuryDrawn(bytes32 indexed aggRequestId, address indexed drawer, uint256 reward);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event Paused(address account);
    event PoolPayment(bytes32 indexed aggRequestId, address indexed payee, uint256 amount);
    event RequestAIEvaluation(bytes32 indexed aggRequestId, string[] cids);
    event RequestFunded(bytes32 indexed aggRequestId, address indexed requester, uint256 fromCredit, uint256 fromValue);
    event RequesterRefunded(bytes32 indexed aggRequestId, address indexed requester, uint256 amount);
    event RevealReceived(bytes32 indexed aggRequestId, uint256 pollIndex, bool late, uint8 qcode);
    event RoundCancelled(bytes32 indexed aggRequestId, uint256 toPool);
    event RoundSettled(bytes32 indexed aggRequestId, bool failed);
    event SeedSealed(bytes32 indexed aggRequestId, bytes32 blockHash);
    event SlotSkipped(bytes32 indexed aggRequestId, uint256 pollIndex, uint8 reason);
    event Unpaused(address account);

    function MAX_REVEAL_WINDOW() external view returns (uint40);
    function beacons() external view returns (address);
    function bonusMultiplier() external view returns (uint8);
    function cancelUnsealed(bytes32 aggId) external;
    function closeCommits(bytes32 aggId) external;
    function dispatchGas() external view returns (uint32);
    function drawJury(bytes32 aggId) external;
    function drawRewardFees() external view returns (uint8);
    function ethOwed(address) external view returns (uint256);
    function excludedClasses(bytes32 aggId) external view returns (uint256);
    function excludedOf(address) external view returns (uint256);
    function fulfill(bytes32 requestId, uint256[] memory response, string memory cid) external;
    function getDecline(bytes32 aggId) external view returns (bool quorum, uint8 blame, uint16 mode);
    function getEvaluation(bytes32 aggId) external view returns (uint256[] memory, string memory, bool);
    function getJury(bytes32 aggId) external view returns (uint8 K, uint8 M, uint8 N, uint8 P, uint40 timeout);
    function getOutcomeScores(bytes32 aggId, uint256 outcome)
        external
        view
        returns (uint256[] memory scores, bool valid);
    function getResult(bytes32 aggId) external view returns (uint256[] memory, bool);
    function getRoundInfo(bytes32 aggId)
        external
        view
        returns (
            uint8 phase,
            uint256 requestBlock,
            bytes32 sealedHash,
            uint256 closeBlock,
            uint256 received,
            uint256 baseFees,
            uint256 bonuses,
            uint256 rewards,
            uint256 deadline,
            uint256 windowEnd,
            uint256 commits,
            uint256 requestTime
        );
    function getSlot(bytes32 aggId, uint256 i) external view returns (AggregatorTypes.SlotView memory v);
    function isFailed(bytes32 aggId) external view returns (bool);
    function keeper() external view returns (address);
    function maxJury() external view returns (uint8);
    function maxOracleFee() external view returns (uint256);
    function maxTimeout() external view returns (uint40);
    function maxTotalFee(uint256 maxFee, uint256 minFee, bool withBeacons, uint8 K, uint8 P)
        external
        view
        returns (uint256);
    function owner() external view returns (address);
    function pause() external;
    function paused() external view returns (bool);
    function promote(bytes32 aggId) external;
    function promoteRewardFees() external view returns (uint8);
    function renounceOwnership() external;
    function requestAIEvaluationWithApproval(
        string[] memory cids,
        string memory addendumText,
        uint256 alpha,
        uint256 maxFee,
        uint256 minFee,
        uint256 estimatedBaseCost,
        uint256 maxFeeBasedScalingFactor,
        uint64 requestedClass,
        bool withBeacons,
        AggregatorTypes.Jury memory j
    ) external payable returns (bytes32 aggId);
    function requestRef(bytes32) external view returns (uint256);
    function requesterDrawPriority() external view returns (uint40);
    function revealWindow() external view returns (uint40);
    function roundCount() external view returns (uint256);
    function sealSeed(bytes32 aggId) external;
    function setContracts(address keeper_, address beacons_) external;
    function setExcludedClasses(uint64[] memory classes) external;
    function setLimits(uint8 maxJury_, uint40 maxTimeout_, uint40 tPlus_) external;
    function setParams(
        uint8 bonusMult,
        uint8 settlePerReq,
        uint32 dispatchGas_,
        uint256 spreadFloor_,
        uint256 maxOracleFee_
    ) external;
    function setRewards(uint8 drawFees_, uint40 priority, uint8 promoteFees_, uint40 revealWindow_) external;
    function settle(bytes32 aggId) external;
    function settleHead() external view returns (uint256);
    function settlePerRequest() external view returns (uint8);
    function settleQueue(uint256) external view returns (uint256);
    function spreadFloor() external view returns (uint256);
    function tPlus() external view returns (uint40);
    function transferOwnership(address newOwner) external;
    function unpause() external;
    function withdrawEth() external;
    function withdrawEthFor(address payee) external;
}
