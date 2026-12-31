// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

import "./KeeperState.sol";
import "./Version.sol";

/// @dev holds the slot Ownable's owner takes in ReputationKeeper, so KeeperState's variables sit in the
///      same slots in both contracts
abstract contract KeeperOwnerSlot {
    address private _ownerSlot;
}

/**
 * @title ReputationKeeperLens
 * @notice ReputationKeeper's read-only extension: the views no other contract calls, and the keeper's
 *         constants as getters. Never called at its own address: the keeper's fallback runs it by
 *         DELEGATECALL inside a static frame, so every function here reads the KEEPER's storage and none
 *         can change it. Call these functions at the keeper's address, with the merged ABI
 *         (scripts/keeperAbi.js). Size (EIP-170): everything here is code the keeper does not carry.
 */
contract ReputationKeeperLens is KeeperOwnerSlot, KeeperState {
    uint8 public constant T_NONE = K_T_NONE;
    uint8 public constant T_DELIVERED = K_T_DELIVERED;
    uint8 public constant T_MISS_FINISHED = K_T_MISS_FINISHED;
    uint8 public constant T_MISS_FAILED = K_T_MISS_FAILED;
    uint8 public constant T_NOCOMMIT_FINISHED = K_T_NOCOMMIT_FINISHED;
    uint8 public constant T_NOCOMMIT_FAILED = K_T_NOCOMMIT_FAILED;
    uint8 public constant C_COMMITTED = K_C_COMMITTED;
    uint8 public constant Q_NONE = K_Q_NONE;
    uint8 public constant Q_CLOSE = K_Q_CLOSE;
    uint8 public constant Q_OFF = K_Q_OFF;
    uint8 public constant Q_FAR = K_Q_FAR;
    uint8 public constant ROLE_GATE = K_ROLE_GATE;
    uint8 public constant ROLE_SELECT = K_ROLE_SELECT;
    uint8 public constant ROLE_SCORE = K_ROLE_SCORE;
    uint40 public constant MIN_MAX_ROUND = K_MIN_MAX_ROUND;
    uint40 public constant MAX_DRAW_AGE = K_MAX_DRAW_AGE;
    uint40 public constant MIN_EVICT_AFTER = K_MIN_EVICT_AFTER;
    address public constant DEAD = K_DEAD;
    /// @notice The version of this set of contracts (Version.sol), answered at the keeper's address.
    string public constant version = VERDIKTA_VERSION;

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
        uint256 exitAt;          // when completeExit is allowed (0 = not exiting)
    }

    function getArbiter(bytes32 key) external view returns (ArbiterView memory v) {
        Ck memory c = _cur(key);
        Meta storage m = metas[key];
        // an exit requested before maxRound was raised waits as one requested at the raise (completeExit)
        uint256 exitAt = m.exitAt;
        uint256 held = uint256(maxRoundRaisedAt) + K_MAX_DRAW_AGE + maxRound;
        if (exitAt != 0 && maxRoundRaisedAt != 0 && held > exitAt) exitAt = held;
        v = ArbiterView(m.oracle, c.quality, c.timeliness, m.offenses, c.flags, c.blockedUntil, c.fee,
            c.callSentAt, c.callAnsweredAt, m.stake, cks[key].length, exitAt);
    }

    /// @notice An arbiter's pause: whether it is paused, since when (the last time it was paused, also
    ///         after the pause was lifted), and whether the pause in force was set by a node key, which
    ///         a node key may then lift (setPaused).
    function pauseOf(bytes32 key) external view returns (bool paused, uint40 since, bool byNode) {
        Meta storage m = metas[key];
        return (_cur(key).flags & F_PAUSED != 0, m.pausedAt, m.nodePaused);
    }

    /// @notice The arbiter's last three outages, newest first: frozen from `from[i]` until its answer at
    ///         `to[i]` (0, 0 = none). A round whose deadline lies strictly between the two does not
    ///         score a seat of this arbiter that did not commit.
    function getOutages(bytes32 key) external view returns (uint40[3] memory from, uint40[3] memory to) {
        uint256 w = outages[key];
        for (uint256 i = 0; i < 3; i++) {
            from[i] = uint40(w >> (80 * i + 40));
            to[i] = uint40(w >> (80 * i));
        }
    }

    function jobIdOf(bytes32 key) external view returns (bytes32) {
        return metas[key].jobId;
    }

    /// @notice The classes the arbiter is registered in (emptied by completeExit; its slots are freed).
    function arbiterClasses(bytes32 key) external view returns (uint64[] memory) {
        return classesOf[key];
    }

    function isFrozen(bytes32 key) external view returns (bool) {
        return _frozenAt(_cur(key), block.timestamp);
    }

    /// @notice What an arbiter's node needs to answer its health calls: whether a call is outstanding,
    ///         when it was sent, and the current hash-chain head (the next answer is its preimage).
    ///         One call, so a Chainlink job can read it with a single ethcall (TODO item 16).
    function healthState(bytes32 key) external view returns (bool pending, uint256 sentAt, bytes32 head) {
        Ck memory c = _cur(key);
        pending = c.flags & F_CALL_PENDING != 0;         // also while re-syncing: the next answer sends the call
        sentAt = c.callSentAt;
        HeadCk[] storage a = heads[key];
        if (a.length > 0) head = a[a.length - 1].head;
    }

    function isEligible(bytes32 key, uint256 maxFee) external view returns (bool) {
        return _eligibleAt(_cur(key), maxFee, block.timestamp);
    }

    /// @notice Number of arbiters currently eligible for `cls` at fee ceiling `maxFee` (off-chain view).
    function eligibleCount(uint64 cls, uint256 maxFee) external view returns (uint256 c) {
        SlotList storage list = lists[cls];
        bool dirty = _dirty(list);
        for (uint256 i = 0; i < list.slots.length; i++) {
            bytes32 k = _slot(list, i, block.number, dirty);
            if (k != bytes32(0) && _eligibleAt(_cur(k), maxFee, block.timestamp)) c++;
        }
    }

    /// @notice Slots in the class list, holes included (what a selection walks)
    function classSize(uint64 cls) external view returns (uint256) {
        return lists[cls].slots.length;
    }

    /// @notice Slots of `cls` that hold no listed arbiter: holes, and ghosts waiting out their day
    function freeSlotCount(uint64 cls) external view returns (uint256) {
        return lists[cls].slots.length - lists[cls].live;
    }

    /// @notice A class list's health: its slots (what a selection walks, against maxScan), the arbiters
    ///         listed in it, and the ghosts still waiting out their day. slots - listed is what a draw
    ///         wastes visits on; it falls to 0 as holes are closed (compact) and ghosts age out. Listed
    ///         arbiters that are paused, frozen or priced out also cost visits: see eligibleCount, evict.
    function classStats(uint64 cls) external view returns (uint256 slots, uint256 listed, uint256 ghosts) {
        SlotList storage L = lists[cls];
        return (L.slots.length, L.live, L.ghosts);
    }

    /// @notice The arbiters in the class list now, a page of its slots: the keys in slots [offset,
    ///         offset + limit) of `cls`, holes and ghosts left out, so fewer than `limit` may come
    ///         back from a page that is not the last. Page until offset reaches classSize(cls). An
    ///         off-chain view: with getArbiter(key) and isEligible(key, maxFee) it answers who can
    ///         be drawn for a class without reading the keeper's logs.
    function classKeys(uint64 cls, uint256 offset, uint256 limit) external view returns (bytes32[] memory keys) {
        SlotList storage list = lists[cls];
        uint256 n = list.slots.length;
        uint256 end = offset >= n ? offset : (limit > n - offset ? n : offset + limit);
        bool dirty = _dirty(list);
        keys = new bytes32[](end - offset);
        uint256 c;
        for (uint256 i = offset; i < end; i++) {
            bytes32 k = _slot(list, i, block.number, dirty);
            if (k != bytes32(0)) keys[c++] = k;
        }
        assembly ("memory-safe") { mstore(keys, c) }
    }

    /// @notice The arbiter's slot index in `cls` plus one (0 = not in the list)
    function slotIn(bytes32 key, uint64 cls) external view returns (uint256) {
        return lists[cls].posOf[key];
    }

    /// @notice Whether the arbiter is in its class lists (false while evicted, or before its first answer
    ///         when registered with head 0)
    function isListed(bytes32 key) external view returns (bool) {
        return metas[key].listed;
    }

    /// @notice Whether a selection walks the whole class list now (see scansAllAt)
    function scansAll(uint64 cls) external view returns (bool) {
        return lists[cls].slots.length <= maxScan;
    }

    /// @notice Registered arbiters (exited ones are removed; banned ones stay until they complete their exit)
    function registryLength() external view returns (uint256) {
        return reg.live;
    }

    /// @notice Registry slots, holes included (what the pool pick draws from)
    function registrySlots() external view returns (uint256) {
        return reg.slots.length;
    }

    /// @notice Whether `c` holds every role (what setApproved grants; the deploy scripts read it)
    function approvedContracts(address c) external view returns (bool) {
        return roles[c] == ROLE_ALL;
    }
}
