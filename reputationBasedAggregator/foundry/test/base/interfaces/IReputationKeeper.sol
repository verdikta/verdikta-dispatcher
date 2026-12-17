// SPDX-License-Identifier: MIT
// Written by reputationBasedAggregator/foundry/ci/interfaces.js --write from the ABI of ReputationKeeper + ReputationKeeperLens.
pragma solidity ^0.8.23;

library KeeperTypes {
    struct Points {
        uint16 gain;
        uint16 minor;
        uint16 major;
        uint16 fail;
        uint16 nocommit;
        uint16 start;
        uint16 cap;
        uint16 idle;
    }

    struct SelectParams {
        uint256 count;
        uint256 alpha;
        uint256 maxFee;
        uint256 minFee;
        uint256 estimatedBaseCost;
        uint256 maxFeeBasedScalingFactor;
        uint64 requestedClass;
        uint256 excluded;
    }

    struct Selected {
        address oracle;
        bytes32 key;
        uint256 fee;
        bytes32 jobId;
    }
}

library KeeperLensTypes {
    struct ArbiterView {
        address oracle;
        uint256 quality;
        uint256 timeliness;
        uint256 offenses;
        uint256 flags;
        uint256 blockedUntil;
        uint256 fee;
        uint256 callSentAt;
        uint256 callAnsweredAt;
        uint256 stake;
        uint256 checkpoints;
        uint256 exitAt;
    }
}

interface IReputationKeeper {
    error AlreadyExiting();
    error AlreadyRegistered();
    error BadClasses();
    error BadParams();
    error BadPreimage();
    error Blocked();
    error FutureBlock();
    error NoEligibleArbiters();
    error NotApproved();
    error NotArbiterOwner();
    error NotAuthorizedResponder();
    error NotEvictable();
    error NotRegistered();
    error OwnableInvalidOwner(address owner);
    error OwnableUnauthorizedAccount(address account);
    error StaleAnswer();
    error StaleBlock();
    error StillBonded();
    error TransferFailed();

    event ArbiterBanned(bytes32 indexed key, uint256 burned);
    event ArbiterBlocked(bytes32 indexed key, uint256 until, uint256 offenses, uint256 burned);
    event ArbiterListed(bytes32 indexed key);
    event ArbiterRegistered(bytes32 indexed key, address indexed oracle, bytes32 jobId, uint256 fee);
    event ArbiterRemoved(bytes32 indexed key, uint256 refunded);
    event ArbiterUnlisted(bytes32 indexed key);
    event ChainResynced(bytes32 indexed key);
    event ContractApproval(address indexed aggregator, bool approved);
    event ExitRequested(bytes32 indexed key, uint256 exitAt);
    event HealthAnswered(bytes32 indexed key, uint256 answeredAt);
    event HealthCall(bytes32 indexed key, uint256 sentAt);
    event OutcomeSkippedFrozen(bytes32 indexed key);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event RolesSet(address indexed account, uint8 roles);
    event ScoresUpdated(bytes32 indexed key, uint256 quality, uint256 timeliness);

    fallback() external;

    function C_COMMITTED() external view returns (uint8);
    function DEAD() external view returns (address);
    function MAX_DRAW_AGE() external view returns (uint40);
    function MIN_EVICT_AFTER() external view returns (uint40);
    function MIN_UNBONDING() external view returns (uint40);
    function Q_CLOSE() external view returns (uint8);
    function Q_FAR() external view returns (uint8);
    function Q_NONE() external view returns (uint8);
    function Q_OFF() external view returns (uint8);
    function ROLE_GATE() external view returns (uint8);
    function ROLE_SCORE() external view returns (uint8);
    function ROLE_SELECT() external view returns (uint8);
    function T_DELIVERED() external view returns (uint8);
    function T_MISS_FAILED() external view returns (uint8);
    function T_MISS_FINISHED() external view returns (uint8);
    function T_NOCOMMIT_FAILED() external view returns (uint8);
    function T_NOCOMMIT_FINISHED() external view returns (uint8);
    function T_NONE() external view returns (uint8);
    function answerHealthCall(bytes32 key, bytes32 preimage) external;
    function applyOutcomes(bytes32[] memory keys, uint8[] memory codes, uint256 roundEnd) external;
    function approvedContracts(address c) external view returns (bool);
    function arbiterClasses(bytes32 key) external view returns (uint64[] memory);
    function burnOnBan() external view returns (bool);
    function burnPerBlock() external view returns (uint96);
    function callDeadline() external view returns (uint40);
    function classSize(uint64 cls) external view returns (uint256);
    function classStats(uint64 cls) external view returns (uint256 slots, uint256 listed, uint256 ghosts);
    function compact(uint64 cls, uint256 budget) external;
    function compactRegistry(uint256 budget) external;
    function completeExit(bytes32 key) external;
    function decayPeriod() external view returns (uint40);
    function eligibleCount(uint64 cls, uint256 maxFee) external view returns (uint256 c);
    function evict(bytes32 key) external;
    function evictAfter() external view returns (uint40);
    function freeSlotCount(uint64 cls) external view returns (uint256);
    function getArbiter(bytes32 key) external view returns (KeeperLensTypes.ArbiterView memory v);
    function healthState(bytes32 key) external view returns (bool pending, uint256 sentAt, bytes32 head);
    function isContractApproved(address c) external view returns (bool);
    function isEligible(bytes32 key, uint256 maxFee) external view returns (bool);
    function isFrozen(bytes32 key) external view returns (bool);
    function isListed(bytes32 key) external view returns (bool);
    function jobIdOf(bytes32 key) external view returns (bytes32);
    function keyOf(address oracle, bytes32 jobId) external pure returns (bytes32);
    function lens() external view returns (address);
    function lensDelegate(bytes memory data) external;
    function liveRandom() external view returns (uint8);
    function lockDuration() external view returns (uint40);
    function maxOffenses() external view returns (uint8);
    function maxScan() external view returns (uint16);
    function missedBeacons(bytes32[] memory keys, uint256 atBlock, uint256 pickedAt, uint256 deadline) external;
    function oracleJob(bytes32 key) external view returns (address, bytes32);
    function owner() external view returns (address);
    function pickBeacons(bytes32 seed, uint64 cls, uint256 atBlock, uint256 atTime, uint256 count, uint256 maxFee)
        external
        returns (bytes32[] memory keys);
    function points()
        external
        view
        returns (
            uint16 gain,
            uint16 minor,
            uint16 major,
            uint16 fail,
            uint16 nocommit,
            uint16 start,
            uint16 cap,
            uint16 idle
        );
    function poolPayeeAt(bytes32 seed, uint256 atBlock, uint256 atTime) external view returns (address);
    function registerArbiter(address oracle, bytes32 jobId, uint64 fee, uint64[] memory classes, bytes32 chainHead)
        external;
    function registryLength() external view returns (uint256);
    function registrySlots() external view returns (uint256);
    function renounceOwnership() external;
    function requestExit(bytes32 key) external;
    function requestHealthCall(bytes32 key) external;
    function revealAfter(bytes32 key, uint256 b)
        external
        view
        returns (bytes32 value, uint256 blk, uint256 at, address oracle);
    function roles(address) external view returns (uint8);
    function rotateChain(bytes32 key, bytes32 preimage, bytes32 newHead) external;
    function scansAll(uint64 cls) external view returns (bool);
    function scansAllAt(uint64 cls, uint256 atBlock) external view returns (bool);
    function selectArbiters(KeeperTypes.SelectParams memory sp, bytes32 seed, uint256 atBlock, uint256 atTime)
        external
        returns (KeeperTypes.Selected[] memory sel);
    function sendHealthCalls(bytes32[] memory keys) external;
    function setApproved(address aggregator, bool ok) external;
    function setEvictAfter(uint40 t) external;
    function setFee(bytes32 key, uint64 fee) external;
    function setPaused(bytes32 key, bool paused) external;
    function setPenalties(uint8 _maxOffenses, uint96 _burnPerBlock, bool _burnOnBan) external;
    function setPoints(KeeperTypes.Points memory p) external;
    function setRoles(address account, uint8 r) external;
    function setSelection(uint16 _shortlist, uint16 _maxScan, uint8 _liveRandom) external;
    function setStakeRequirement(uint256 s) external;
    function setTiming(uint40 lock, uint40 decay, uint40 deadline, uint40 unbonding) external;
    function shortlistSize() external view returns (uint16);
    function slotIn(bytes32 key, uint64 cls) external view returns (uint256);
    function stakeRequirement() external view returns (uint256);
    function topUpStake(bytes32 key, uint96 amount) external;
    function transferOwnership(address newOwner) external;
    function unbondingPeriod() external view returns (uint40);
    function verdiktaToken() external view returns (address);
}
