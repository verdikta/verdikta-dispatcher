// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "./KeeperState.sol";
import "./ReputationKeeperLens.sol";

interface IOracleOwner { function owner() external view returns (address); }
interface IAuthorizedSenders { function isAuthorizedSender(address sender) external view returns (bool); }
interface IBurnableToken { function burn(uint256 amount) external; }

/**
 * @title ReputationKeeper (example implementation of TODO items 14 and 9)
 * @notice Arbiter registry, stake, two-score reputation, blocks / bans / decay, liveness freeze and
 *         reputation-weighted selection.
 *
 *         Table 1 (points) is applied through applyOutcomes(): the aggregator reports one byte per
 *         polled slot (low nibble = timeliness event, bits 4-5 = quality class, bit 7 = the arbiter
 *         committed in this round) and the keeper maps it to points, so the point values live in one
 *         place and are owner-settable.
 *
 *         Table 2 (consequences):
 *           - scores are integers 0..cap (default 1000), start at `start` (default 500);
 *           - a score that reaches 0 blocks the arbiter for lock x 2^offenses and restarts at `start`;
 *           - one offense is forgiven per `decayPeriod` clean days (lazy, applied at the next block);
 *           - the `maxOffenses`-th block is a permanent ban;
 *           - burns: burnPerBlock x 2^offenses on a block (default 0), whole stake on a ban if burnOnBan
 *             (default off);
 *           - an unanswered hash-chain (health) call older than `callDeadline` freezes the arbiter until
 *             it answers. A frozen arbiter is not scored, unless it committed in the round: a commit
 *             proves it was up, so freezing cannot be used to dodge the penalty for going silent;
 *           - a score that reaches 0 while the arbiter is already blocked restarts at `start` but adds
 *             no offense (several in-flight rounds failing together count as one incident).
 *
 *         Item 9 (two-phase request): selection is a pure function of a seed and of the selection
 *         state as of the request block B. Everything selection reads (scores, flags, block, fee,
 *         health-call times) is checkpointed by block number in one storage word per change, and class
 *         lists have checkpointed lengths, so state changes between B and the draw cannot shift the
 *         result.
 *
 *         Lists stay dense (review 2026-11-27, item 1). A class list holds the arbiters LISTED in the
 *         class: registered, and not unlisted by an exit or an eviction. Three rules keep a draw's
 *         answer the as-of-B one while the list changes under it (no draw reads a B older than
 *         MAX_DRAW_AGE, 1 day: the aggregator stops draws then, and selection refuses an older B):
 *           - a key LEAVES a list only when it has been ineligible for every readable B: by
 *             completeExit (exiting for `unbondingPeriod` > MAX_DRAW_AGE) or by evict (paused, frozen,
 *             banned or exit-ready for `evictAfter` > MAX_DRAW_AGE). So its slot may read as the key
 *             or as a hole: the same draw either way;
 *           - a key JOINS (a registration, or the return of an evicted key when it unpauses or
 *             answers) into a hole or at the end. It was ineligible at every B before it joined, so no
 *             history is needed;
 *           - a hole is closed by MOVING the last listed key into it. That key may be eligible, so the
 *             move is recorded for MAX_DRAW_AGE: a draw from before it reads the key at its old slot
 *             (a "ghost") and a hole at the new one, a later draw the reverse. A slot with a move on
 *             record is not moved again until the record has aged out. Ghosts are then cleared and
 *             trailing holes trimmed (the length is checkpointed), so a list ends as long as its
 *             listed arbiters. Before this, an exit left a hole for good: registering junk keys and
 *             exiting them thinned every later jury of the class, with all the stake returned.
 *
 * @dev Selection visits the requested class's list (as of B) in a seed-derived random order (random
 *      positions without repeats, see _nextPos) and stops once the shortlist is full or after `maxScan`
 *      entries, so its cost does not grow with the pool. The order is a uniform random sample, so
 *      where an arbiter sits in the list does not matter: a cartel that registers back to back is drawn
 *      no more often than any other set of arbiters. Whether the stake meets the requirement is checkpointed too (F_UNDERSTAKED, updated when
 *      the stake changes), so a top-up after B cannot re-roll the draw; a new stakeRequirement applies
 *      to an arbiter at its next stake change.
 */
contract ReputationKeeper is Ownable, KeeperState {
    // ------------------------------------------------------------------ constants (KeeperState.sol holds the
    // values; ReputationKeeperLens serves them as getters at this address)
    uint8 internal constant T_NONE = K_T_NONE;
    uint8 internal constant T_DELIVERED = K_T_DELIVERED;
    uint8 internal constant T_MISS_FINISHED = K_T_MISS_FINISHED;
    uint8 internal constant T_MISS_FAILED = K_T_MISS_FAILED;
    uint8 internal constant T_NOCOMMIT_FINISHED = K_T_NOCOMMIT_FINISHED;
    uint8 internal constant T_NOCOMMIT_FAILED = K_T_NOCOMMIT_FAILED;
    uint8 internal constant C_COMMITTED = K_C_COMMITTED;
    uint8 internal constant Q_NONE = K_Q_NONE;
    uint8 internal constant Q_CLOSE = K_Q_CLOSE;
    uint8 internal constant Q_OFF = K_Q_OFF;
    uint8 internal constant Q_FAR = K_Q_FAR;
    uint8 internal constant ROLE_GATE = K_ROLE_GATE;
    uint8 internal constant ROLE_SELECT = K_ROLE_SELECT;
    uint8 internal constant ROLE_SCORE = K_ROLE_SCORE;
    uint40 internal constant MIN_MAX_ROUND = K_MIN_MAX_ROUND;
    uint40 internal constant MAX_DRAW_AGE = K_MAX_DRAW_AGE;
    uint40 internal constant MIN_EVICT_AFTER = K_MIN_EVICT_AFTER;
    address internal constant DEAD = K_DEAD;

    // ------------------------------------------------------------------ errors
    error NotApproved();
    error NotArbiterOwner();
    error AlreadyRegistered();
    error AlreadyExiting();
    error NotRegistered();
    error BadClasses();
    error BadParams();
    error NoEligibleArbiters();
    error BadPreimage();
    error NotAuthorizedResponder();
    error StillBonded();
    error Blocked();
    error TransferFailed();
    error FutureBlock();
    error StaleBlock();
    error StaleAnswer();
    error NotEvictable();

    // ------------------------------------------------------------------ events
    event ArbiterRegistered(bytes32 indexed key, address indexed oracle, bytes32 jobId, uint256 fee);
    event ArbiterRemoved(bytes32 indexed key, uint256 refunded);
    event HealthCall(bytes32 indexed key, uint256 sentAt);
    event HealthAnswered(bytes32 indexed key, uint256 answeredAt);
    event ChainResynced(bytes32 indexed key);
    event ScoresUpdated(bytes32 indexed key, uint256 quality, uint256 timeliness);
    event ArbiterBlocked(bytes32 indexed key, uint256 until, uint256 offenses, uint256 burned);
    event ArbiterBanned(bytes32 indexed key, uint256 burned);
    event OutcomeSkippedFrozen(bytes32 indexed key);
    event ExitRequested(bytes32 indexed key, uint256 exitAt);
    /// @notice setPaused was called: `paused` is the state it left, `by` the caller, `byNode` whether the
    ///         pause in force is one a node key set (and so may lift). A deliberate stop, as opposed to
    ///         an outage (a freeze: HealthCall with no HealthAnswered).
    event ArbiterPaused(bytes32 indexed key, bool paused, address indexed by, bool byNode);
    /// @notice The arbiter joined its class lists (a registration, or the return of an evicted key)
    event ArbiterListed(bytes32 indexed key);
    /// @notice The arbiter left its class lists: evicted after `evictAfter` idle, or by completeExit
    event ArbiterUnlisted(bytes32 indexed key);
    event ContractApproval(address indexed aggregator, bool approved);
    event RolesSet(address indexed account, uint8 roles);

    IERC20 public immutable verdiktaToken;
    /// @notice The read-only extension (ReputationKeeperLens): views and constants served at this
    ///         address through the fallback. Created once, in the constructor; no setter.
    address public immutable lens;

    constructor(address token) Ownable(msg.sender) {
        verdiktaToken = IERC20(token);
        lens = address(new ReputationKeeperLens());
    }

    // ================================================================== read-only extension (the lens)
    /// @dev Any selector this contract does not implement is answered by the lens AT THIS ADDRESS, so
    ///      callers keep one address and one merged ABI. A STATICCALL into lensDelegate(), which
    ///      delegatecalls the lens: the static frame makes the EVM reject any state change inside the
    ///      lens, so this is never a write path. Not a proxy: `lens` is an immutable with no setter.
    fallback() external {
        (bool ok, bytes memory ret) = address(this).staticcall(
            abi.encodeWithSelector(this.lensDelegate.selector, msg.data)
        );
        // memory-safe: only reads `ret` (Solidity-allocated) and terminates.
        assembly ("memory-safe") {
            let p := add(ret, 32)
            let n := mload(ret)
            if iszero(ok) { revert(p, n) }
            return(p, n)
        }
    }

    /// @notice Plumbing for the fallback, not for external use: refuses every caller but this contract,
    ///         and is reached only inside a static frame, so it cannot change state.
    function lensDelegate(bytes calldata data) external {
        if (msg.sender != address(this)) revert NotApproved();
        address target = lens;
        // memory-safe: scratch at the free memory pointer, and the block terminates.
        assembly ("memory-safe") {
            let p := mload(0x40)
            calldatacopy(p, data.offset, data.length)
            let ok := delegatecall(gas(), target, p, data.length, 0, 0)
            returndatacopy(p, 0, returndatasize())
            if iszero(ok) { revert(p, returndatasize()) }
            return(p, returndatasize())
        }
    }

    modifier onlyRole(uint8 r) {
        if (roles[msg.sender] & r == 0) revert NotApproved();
        _;
    }

    function keyOf(address oracle, bytes32 jobId) public pure returns (bytes32) {
        return keccak256(abi.encodePacked(oracle, jobId));
    }

    // ================================================================== checkpoints

    /// @dev write the current state: overwrite this block's checkpoint, or append a new one
    function _write(bytes32 key, Ck memory c) internal {
        Ck[] storage a = cks[key];
        uint256 n = a.length;
        c.fromBlock = uint32(block.number);
        if (n > 0 && a[n - 1].fromBlock == block.number) a[n - 1] = c;
        else a.push(c);
    }

    /// @dev state as of the end of block `b` (latest checkpoint with fromBlock <= b)
    ///      Searches back from the end in doubling steps, then bisects: the cost grows with the log of the
    ///      checkpoints written since `b` (a recent request block), not of the whole history, so a key
    ///      with a long history (many answers, or setFee spam) costs a draw little more than any other.
    function _at(bytes32 key, uint256 b) internal view returns (Ck memory c) {
        Ck[] storage a = cks[key];
        uint256 hi = a.length;
        uint256 lo;
        for (uint256 step = 1; step <= hi; step <<= 1) {
            uint256 p = hi - step;
            if (a[p].fromBlock <= b) { lo = p + 1; break; }
            hi = p;
        }
        while (lo < hi) {
            uint256 mid = (lo + hi) / 2;
            if (a[mid].fromBlock > b) hi = mid;
            else lo = mid + 1;
        }
        if (lo > 0) c = a[lo - 1];
    }

    function _lenAt(uint64 cls, uint256 b) internal view returns (uint256) {
        return _lenAtOf(lists[cls].len, b);
    }

    // ================================================================== dense lists (see the contract notes)

    /// @dev add `key`: into a hole if one is waiting, else at the end. The caller guarantees the key was
    ///      ineligible at every block before this one.
    function _join(SlotList storage L, bytes32 key) internal {
        _tidy(L, 2);
        uint256 n = L.slots.length;
        uint256 pos = n;
        for (uint256 tries = 0; tries < 8 && L.free.length > 0; tries++) {
            uint256 f = L.free[L.free.length - 1];
            L.free.pop();
            if (f < n && L.slots[f] == bytes32(0)) {      // else stale: trimmed, or filled since
                pos = f;
                break;
            }
        }
        if (pos == n) {
            L.slots.push(key);
            _pushLen(L.len, n + 1);
        } else {
            L.slots[pos] = key;
        }
        L.posOf[key] = uint32(pos + 1);
        L.live++;
    }

    /// @dev remove `key` (no-op if absent). The caller guarantees the key has been ineligible at every
    ///      block a draw can still read. The hole is closed at once when the last key can be moved.
    function _leave(SlotList storage L, bytes32 key) internal {
        uint256 p = L.posOf[key];
        if (p == 0) return;
        p -= 1;
        delete L.posOf[key];
        L.live--;
        L.slots[p] = bytes32(0);
        _tidy(L, 2);
        if (p < L.slots.length) {
            // only a hole among the first `live` slots is worth a move: a dense list ends there, so a
            // key moved further back would have to move again
            bool moved;
            if (p < L.live) (moved, ) = _fill(L, p, L.slots.length, 6);
            if (!moved) L.free.push(uint32(p));
        }
    }

    /// @dev move the last key of the list into the hole `p`: the last one below slot `i` that is after
    ///      `p`, found within `steps` slots, and whose slot has no move on record. Both slots record the
    ///      move (SlotMeta). Returns whether it moved one, and where the search stopped (for the next hole).
    function _fill(SlotList storage L, uint256 p, uint256 i, uint256 steps) internal returns (bool, uint256) {
        for (; steps > 0 && i > p + 1; steps--) {
            i--;
            bytes32 k = L.slots[i];
            if (k == bytes32(0)) continue;
            SlotMeta memory m = L.meta[i];
            if (m.kind == GHOST) continue;                                   // a ghost: its key is elsewhere
            if (uint256(m.sinceTime) + MAX_DRAW_AGE >= block.timestamp) return (false, i + 1);   // moved within a day
            L.slots[p] = k;
            L.posOf[k] = uint32(p + 1);
            L.meta[p] = SlotMeta(uint32(block.number), uint40(block.timestamp), ARRIVED);
            L.meta[i] = SlotMeta(uint32(block.number), uint40(block.timestamp), GHOST);
            L.cooling.push(Cool(uint32(i), uint40(block.timestamp)));
            L.ghosts++;
            L.dirtyUntil = uint40(block.timestamp) + MAX_DRAW_AGE;
            return (true, i);
        }
        return (false, i);
    }

    /// @dev clear up to `budget` ghosts whose move has aged out, then trim up to 4 x budget trailing holes
    function _tidy(SlotList storage L, uint256 budget) internal {
        uint256 h = L.coolHead;
        uint256 n = L.cooling.length;
        for (uint256 k = 0; k < budget && h < n; k++) {
            Cool memory c = L.cooling[h];
            if (uint256(c.at) + MAX_DRAW_AGE >= block.timestamp) break;
            L.slots[c.pos] = bytes32(0);
            delete L.meta[c.pos];
            L.free.push(c.pos);
            delete L.cooling[h];
            h++;
        }
        if (h != L.coolHead) {
            L.ghosts -= uint32(h - L.coolHead);
            L.coolHead = uint32(h);
        }
        uint256 len = L.slots.length;
        uint256 t;
        while (len > 0 && t < 4 * budget && L.slots[len - 1] == bytes32(0)) {
            L.slots.pop();
            len--;
            t++;
        }
        if (t > 0) _pushLen(L.len, len);
    }

    /// @dev close up to `budget` holes by moving keys from the end (and tidy with the same budget). Only
    ///      holes among the first `live` slots are filled (a dense list ends there); a hole further back
    ///      stays in `free` until the trim takes it. The pass over `free` RESUMES where the last call
    ///      stopped (freeAt) and wraps, so every call makes progress whatever the order of `free`: each
    ///      entry looked at is taken (a move), dropped (stale) or stepped over. Starting at 0 every time
    ///      let holes that must wait fill the front of `free` and stall compaction for good (exits in
    ///      descending slot order put them there; review 2026-11-28).
    function _compact(SlotList storage L, uint256 budget) internal {
        _tidy(L, budget);
        uint256 i = L.slots.length;
        uint256 steps = 8 * budget;
        uint256 n = L.free.length;
        uint256 at = L.freeAt;
        uint256 looks = 8 * budget;
        for (uint256 moved = 0; n > 0 && moved < budget && steps > 0 && looks > 0; looks--) {
            if (at >= n) at = 0;
            uint256 f = L.free[at];
            bool drop = f >= L.slots.length || L.slots[f] != bytes32(0);     // stale: trimmed, or filled since
            if (!drop && f < L.live) {
                uint256 before = i;
                (drop, i) = _fill(L, f, i, steps);
                steps -= before - i < steps ? before - i : steps;
                if (drop) moved++;
            }
            if (drop) {
                L.free[at] = L.free[n - 1];
                L.free.pop();
                n--;
            } else {
                at++;
            }
        }
        L.freeAt = uint32(at);
    }

    /// @notice Close holes in a class list (anyone; `budget` bounds the work). Exits and evictions close
    ///         their own hole when they can; this does the rest after many of them.
    function compact(uint64 cls, uint256 budget) external {
        _compact(lists[cls], budget);
    }

    /// @notice As compact, for the registry the arbiter pool's pick reads.
    function compactRegistry(uint256 budget) external {
        _compact(reg, budget);
    }

    /// @dev put a registered key into its class lists
    function _list(bytes32 key, Meta storage m) internal {
        if (m.listed) return;
        m.listed = true;
        uint64[] storage cs = classesOf[key];
        for (uint256 i = 0; i < cs.length; i++) _join(lists[cs[i]], key);
        emit ArbiterListed(key);
    }

    function _unlist(bytes32 key, Meta storage m) internal {
        if (!m.listed) return;
        m.listed = false;
        uint64[] storage cs = classesOf[key];
        for (uint256 i = 0; i < cs.length; i++) _leave(lists[cs[i]], key);
        emit ArbiterUnlisted(key);
    }

    /// @dev an evicted (or never listed) key returns once it can be selected again
    function _relist(bytes32 key, Meta storage m, Ck memory c) internal {
        if (m.listed || c.flags & (F_REGISTERED | F_PAUSED | F_BANNED | F_EXITING) != F_REGISTERED) return;
        if (_frozenAt(c, block.timestamp)) return;
        _list(key, m);
    }

    /**
     * @notice Take an idle arbiter out of its class lists (anyone). Not a penalty: the registration,
     *         stake and scores stay, and the arbiter returns by itself when it unpauses or answers a
     *         health call. Evictable: paused for `evictAfter`; frozen (an unanswered health call) for
     *         `evictAfter`; banned, `evictAfter` after its block ended; or exiting, from its exitAt.
     *         Each means the key has been ineligible at every block a draw can still read, so taking
     *         it out changes no draw. An idle key in a list costs every draw of the class a visit.
     */
    function evict(bytes32 key) external {
        Meta storage m = metas[key];
        Ck memory c = _cur(key);
        uint256 ea = evictAfter;
        bool ok = (c.flags & F_EXITING != 0 && m.exitAt != 0 && block.timestamp >= m.exitAt)
            || (c.flags & F_PAUSED != 0 && block.timestamp > uint256(m.pausedAt) + ea)
            || (c.flags & F_BANNED != 0 && block.timestamp > uint256(c.blockedUntil) + ea)
            || (c.flags & F_CALL_PENDING != 0 && block.timestamp > uint256(c.callSentAt) + callDeadline + ea);
        if (!m.listed || !ok) revert NotEvictable();
        _unlist(key, m);
    }

    function _onlyArbiterOwner(bytes32 key) internal view returns (Meta storage m) {
        m = metas[key];
        if (_cur(key).flags & F_REGISTERED == 0) revert NotRegistered();
        if (msg.sender != owner() && msg.sender != IOracleOwner(m.oracle).owner()) revert NotArbiterOwner();
    }

    // ================================================================== registration, stake, exit
    /// @param chainHead hash-chain head H^n(seed); health answers reveal successive preimages.
    /// @dev A returning key (after completeExit) starts anew, like a new key: both scores at `start` and
    ///      no offenses. Its owner could get the same by registering under another job id, so keeping
    ///      the old record bound only those who did not; and a key cannot carry scores out of the classes
    ///      it earned them in, which is what lets a request exclude a class (SelectParams.excluded). A
    ///      banned key never returns, and a blocked one cannot complete its exit until the block ends.
    ///      Its slots were freed at the exit, so `classes` sets its classes afresh, each taking a
    ///      freed slot if one is waiting (see the contract notes on slot reuse).
    function registerArbiter(address oracle, bytes32 jobId, uint64 fee, uint64[] calldata classes, bytes32 chainHead)
        external
    {
        if (oracle.code.length == 0 || fee == 0) revert BadParams();
        if (classes.length == 0 || classes.length > MAX_CLASSES) revert BadClasses();
        if (msg.sender != owner() && msg.sender != IOracleOwner(oracle).owner()) revert NotArbiterOwner();
        bytes32 key = keyOf(oracle, jobId);
        Ck memory c = _cur(key);
        if (c.flags & F_REGISTERED != 0) revert AlreadyRegistered();

        uint256 req = stakeRequirement;
        if (!verdiktaToken.transferFrom(msg.sender, address(this), req)) revert TransferFailed();

        Meta storage m = metas[key];
        m.oracle = oracle;
        m.cleanFrom = uint40(block.timestamp);
        m.offenses = 0;
        m.exitAt = 0;
        m.nodePaused = false;
        m.stake = uint96(req);
        m.jobId = jobId;
        _setHead(key, chainHead);
        c.quality = c.timeliness = points.start;
        c.flags = F_REGISTERED;
        c.fee = fee;
        c.callSentAt = 0;
        c.callAnsweredAt = 0;
        // head 0: the node sets its chain with its first answer (a re-sync); frozen until then
        if (chainHead == bytes32(0)) _resyncFreeze(c);
        _write(key, c);
        _join(reg, key);
        // A returning arbiter's classes were cleared at its exit, so it takes them from this
        // registration like a new one (a class named twice counts once)
        uint64[] storage cs = classesOf[key];
        uint256 tags;
        for (uint256 i = 0; i < classes.length; i++) {
            uint64 cl = classes[i];
            bool dup;
            for (uint256 j = 0; j < cs.length; j++) if (cs[j] == cl) dup = true;
            if (!dup) {
                tags |= _tag(key, cl) << (TAG_BITS * cs.length);
                cs.push(cl);
            }
        }
        classTags[key] = tags;                        // what a draw's exclusion check reads (_excluded)
        emit ArbiterRegistered(key, oracle, jobId, fee);
        // listed now, unless it starts frozen (head 0): then at its first answer to a call (_answer)
        if (chainHead != bytes32(0)) _list(key, m);
    }

    function _pushLen(LenCk[] storage lc, uint256 len) internal {
        uint256 n = lc.length;
        if (n > 0 && lc[n - 1].fromBlock == block.number) lc[n - 1].len = uint224(len);
        else lc.push(LenCk(uint32(block.number), uint224(len)));
    }

    /// @notice Take an arbiter out of selection for later requests, or put it back. Paused, it is not
    ///         drawn; seats it already holds are scored as ever (a pause protects no score: only a
    ///         freeze does, see OutcomeSkippedFrozen).
    /// @dev Callers: the arbiter's owner (the operator's owner) and the keeper's owner, for either
    ///      direction; and the operator's authorized senders (the node's own keys, as for health
    ///      answers), so that software which finds it cannot evaluate stops at once, without the owner's
    ///      key on the server. A node key lifts only a pause that a node key set: one the owner set,
    ///      or took over by pausing again, stays until the owner lifts it. So a stolen node key gains
    ///      nothing here: it could already take the arbiter out by not answering its health calls, and
    ///      it cannot put back an arbiter its owner stopped.
    function setPaused(bytes32 key, bool paused) external {
        Meta storage m = metas[key];
        Ck memory c = _cur(key);
        if (c.flags & F_REGISTERED == 0) revert NotRegistered();
        bool own = msg.sender == owner() || msg.sender == IOracleOwner(m.oracle).owner();
        if (!own) {
            bool sender;
            try IAuthorizedSenders(m.oracle).isAuthorizedSender(msg.sender) returns (bool ok) { sender = ok; } catch {}
            if (!sender || (!paused && !m.nodePaused)) revert NotArbiterOwner();
        }
        bool was = c.flags & F_PAUSED != 0;
        if (paused && !was) m.pausedAt = uint40(block.timestamp);   // eviction counts from here
        // whose pause it is: the owner's when the owner sets it (also over a node's); a node's only
        // when a node paused an arbiter that was not paused
        if (!paused || own) m.nodePaused = false;
        else if (!was) m.nodePaused = true;
        c.flags = paused ? (c.flags | F_PAUSED) : (c.flags & ~F_PAUSED);
        _write(key, c);
        if (!paused) _relist(key, m, c);       // an evicted key returns
        emit ArbiterPaused(key, paused, msg.sender, m.nodePaused);
    }

    function setFee(bytes32 key, uint64 fee) external {
        _onlyArbiterOwner(key);
        if (fee == 0) revert BadParams();
        Ck memory c = _cur(key);
        c.fee = fee;
        _write(key, c);
    }

    /// @dev arbiter owner only: a top-up re-applies the current stakeRequirement, which nobody else
    ///      should be able to trigger
    function topUpStake(bytes32 key, uint96 amount) external {
        _onlyArbiterOwner(key);
        Ck memory c = _cur(key);
        if (c.flags & F_BANNED != 0) revert Blocked();   // a banned key's tombstone could never refund it
        if (!verdiktaToken.transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
        uint96 st = metas[key].stake + amount;
        metas[key].stake = st;
        _stakeFlag(c, st);
        _write(key, c);
    }

    function _stakeFlag(Ck memory c, uint256 st) internal view {
        if (st < stakeRequirement) c.flags |= F_UNDERSTAKED;
        else c.flags &= ~F_UNDERSTAKED;
    }

    /// @notice Start unbonding. The arbiter is no longer selected but blocks and bans still apply.
    function requestExit(bytes32 key) external {
        Meta storage m = _onlyArbiterOwner(key);
        Ck memory c = _cur(key);
        if (c.flags & F_EXITING != 0) revert AlreadyExiting();   // a second request would restart the clock
        c.flags |= F_EXITING;
        _write(key, c);
        m.exitAt = uint40(block.timestamp) + unbondingPeriod;
        emit ExitRequested(key, m.exitAt);
    }

    /// @notice Finish unbonding: refund the remaining stake to the arbiter's owner. A banned key keeps
    ///         its record (a tombstone), so it can never register again. Frees the arbiter's slot in each
    ///         of its classes for the next registration (see the contract notes). The operator owner or
    ///         the keeper owner can do it, also for a frozen arbiter: a freeze exists to get a broken
    ///         arbiter fixed or removed. An outstanding call is dropped, which cannot matter: unbonding is
    ///         at least MAX_DRAW_AGE + maxRound, and every round or beacon stage that could have called
    ///         the arbiter read a B from before its requestExit, so it ended before. An exit requested
    ///         before maxRound was raised waits as one requested at the raise would (a round in flight
    ///         may be promoted with a longer reveal window).
    function completeExit(bytes32 key) external {
        Meta storage m = _onlyArbiterOwner(key);
        Ck memory c = _cur(key);
        if (c.flags & F_EXITING == 0 || block.timestamp < m.exitAt
            || block.timestamp < uint256(maxRoundRaisedAt) + MAX_DRAW_AGE + maxRound) revert StillBonded();
        if (c.blockedUntil > block.timestamp) revert Blocked();
        if (reg.posOf[key] == 0) revert NotRegistered();   // a banned key's tombstone has exited already
        uint256 refund = m.stake;
        address to = IOracleOwner(m.oracle).owner();
        m.stake = 0;
        if (c.flags & F_BANNED == 0) c.flags = 0;     // unregistered; may register again later
        _write(key, c);
        _unlist(key, m);                              // if an eviction has not taken it out already
        delete classesOf[key];
        delete classTags[key];
        _leave(reg, key);
        if (refund > 0 && !verdiktaToken.transfer(to, refund)) revert TransferFailed();
        emit ArbiterRemoved(key, refund);
    }

    // ================================================================== liveness (items 6, 7)
    /// @notice Answer the outstanding health call by revealing the next hash-chain preimage (exactly one
    ///         step). Sent by the node (an authorized sender of its operator) or the arbiter's owner.
    ///         Answering at any time after a freeze unfreezes the arbiter.
    ///         A value that does not hash to the head re-syncs the chain instead (see _answer): a node
    ///         whose chain does not match the head (registered with head 0, or its chain files lost)
    ///         sends the head of a fresh chain and is frozen until it answers a call sent after that.
    function answerHealthCall(bytes32 key, bytes32 preimage) external {
        _answer(key, preimage, preimage, msg.sender);
    }

    /// @notice Answer (as above) and replace the hash chain in the same transaction, before the current
    ///         one runs out. The answer comes from the old chain; the new head applies to later calls
    ///         only, so a rotation cannot choose the value of a call already sent.
    ///         With newHead == preimage it is exactly answerHealthCall (the node's health job always sends
    ///         rotateChain), re-sync included. A rotation to a different head needs a valid preimage.
    function rotateChain(bytes32 key, bytes32 preimage, bytes32 newHead) external {
        _answer(key, preimage, newHead, msg.sender);
    }

    /// @notice Item 7's self-service health call: the arbiter's owner or node asks for a call, to end a
    ///         re-sync or after a restart, so recovery does not wait for selection or the keeper owner.
    function requestHealthCall(bytes32 key) external {
        Meta storage m = metas[key];
        if (_cur(key).flags & F_REGISTERED == 0) revert NotRegistered();
        _onlyResponder(m.oracle, msg.sender);
        _call(key);
    }

    function _onlyResponder(address oracle, address responder) internal view {
        if (responder == IOracleOwner(oracle).owner()) return;
        try IAuthorizedSenders(oracle).isAuthorizedSender(responder) returns (bool ok) {
            if (!ok) revert NotAuthorizedResponder();
        } catch {
            revert NotAuthorizedResponder();
        }
    }

    /**
     * @dev An answer. A preimage of the head is revealed (readable by revealAfter) and ends an outstanding
     *      call. A value that is not one re-syncs the chain (a rotation to another head reverts instead):
     *      it becomes the new head and the arbiter is frozen until it answers a call sent after the
     *      re-sync. That call comes from selection, the owner, requestHealthCall, or the arbiter's first
     *      valid answer after the re-sync, which sends it (so a node needs no other transaction).
     *      A re-synced value is never a beacon value: revealAfter takes only a value that hashes to the head
     *      before it, so a beacon that re-syncs after B+1 counts as having withheld. The next value was
     *      fixed at the re-sync, as at a rotation, and the freeze is one the arbiter could get by not
     *      answering. So a re-sync gives no choice of beacon value and no dodge it does not have already.
     */
    function _answer(bytes32 key, bytes32 preimage, bytes32 nextHead, address responder) internal {
        Meta storage m = metas[key];
        Ck memory c = _cur(key);
        if (c.flags & F_REGISTERED == 0) revert NotRegistered();
        _onlyResponder(m.oracle, responder);
        if (keccak256(abi.encodePacked(preimage)) != _headAt(key, block.number)) {
            if (nextHead != preimage) revert BadPreimage();
            // a value this chain already holds is a stale answer (a re-sent transaction, or a lagging RPC's
            // head), not a fresh chain: re-syncing onto it would freeze a live arbiter and make its next
            // values public. Refuse it; the node's next run reads the current head
            HeadCk[] storage hs = heads[key];
            uint256 hn = hs.length;
            for (uint256 j = 0; j < 4 && j < hn; j++) if (hs[hn - 1 - j].head == preimage) revert StaleAnswer();
            _setHead(key, preimage);                     // not a reveal: revealAfter's keccak check skips it
            _resyncFreeze(c);
            _write(key, c);
            emit ChainResynced(key);
            return;
        }
        _setHead(key, preimage);                         // the revealed value, readable by revealAfter
        if (nextHead != preimage) _setHead(key, nextHead);   // a rotation: the new chain applies from here
        if (c.flags & F_RESYNC != 0) {
            // the first valid answer after a re-sync sends the call it waits for; still frozen until answered
            c.flags &= ~F_RESYNC;
            _write(key, c);
            emit HealthCall(key, block.timestamp);
        } else if (c.flags & F_CALL_PENDING != 0) {
            // only an answer to an outstanding call moves callAnsweredAt (round-end freeze checks rely on it)
            c.callAnsweredAt = uint40(block.timestamp);
            // answered late: the arbiter was frozen from the call's deadline until now. Kept apart from
            // the call's own fields, which the next call overwrites (the last three; the oldest drops out)
            uint256 from = uint256(c.callSentAt) + callDeadline;
            if (block.timestamp > from) outages[key] = (uint256(uint160(outages[key])) << 80) | (from << 40) | block.timestamp;
            c.flags &= ~F_CALL_PENDING;
            _write(key, c);
            _relist(key, m, c);                          // a key registered with head 0, or evicted, joins its lists
        }
        emit HealthAnswered(key, block.timestamp);
    }

    /// @dev frozen from now on (not before: callSentAt + D is moved to now - 1 at the latest, so a past
    ///      round end is judged as it was), with a call pending that only a later call can be answered for
    function _resyncFreeze(Ck memory c) internal view {
        uint256 d = uint256(callDeadline) + 1;
        uint256 back = block.timestamp > d ? block.timestamp - d : 0;
        if (c.flags & F_CALL_PENDING == 0 || c.callSentAt > back) c.callSentAt = uint40(back);
        c.flags |= F_CALL_PENDING | F_RESYNC;
    }

    function _setHead(bytes32 key, bytes32 h) internal {
        heads[key].push(HeadCk(uint32(block.number), uint40(block.timestamp), h));
    }

    /// @dev index of the first head entry after block `b` (the array length if none)
    function _headIdxAfter(HeadCk[] storage a, uint256 b) internal view returns (uint256 lo) {
        uint256 hi = a.length;
        for (uint256 step = 1; step <= hi; step <<= 1) {    // back from the end, as _at
            uint256 p = hi - step;
            if (a[p].fromBlock <= b) { lo = p + 1; break; }
            hi = p;
        }
        while (lo < hi) {
            uint256 mid = (lo + hi) / 2;
            if (a[mid].fromBlock > b) hi = mid;
            else lo = mid + 1;
        }
    }

    /// @dev head as of the end of block `b` (0 if the key had none yet)
    function _headAt(bytes32 key, uint256 b) internal view returns (bytes32) {
        HeadCk[] storage a = heads[key];
        uint256 i = _headIdxAfter(a, b);
        return i > 0 ? a[i - 1].head : bytes32(0);
    }

    /**
     * @notice The arbiter's first hash-chain value revealed after block `b` (by any answer to a health
     *         call, or a rotation), with the block and time of the reveal; zeros if none yet. The value
     *         is the preimage of the head as of `b`, so it was fixed at `b` and only its timing is the
     *         arbiter's choice. Item 9's beacons use it as the beacon value, with `b` = B+1.
     */
    function revealAfter(bytes32 key, uint256 b)
        public
        view
        returns (bytes32 value, uint256 blk, uint256 at, address oracle)
    {
        HeadCk[] storage a = heads[key];
        uint256 i = _headIdxAfter(a, b);
        oracle = metas[key].oracle;
        // the keccak check skips a re-registration's new head (no reveal)
        if (i == 0 || i == a.length || keccak256(abi.encodePacked(a[i].head)) != a[i - 1].head) return (0, 0, 0, oracle);
        return (a[i].head, a[i].fromBlock, a[i].at, oracle);
    }

    /// @notice Owner: send health calls to many arbiters at once (e.g. after a wide outage).
    function sendHealthCalls(bytes32[] calldata keys) external onlyOwner {
        // registered keys only: a checkpoint for a key not yet registered would make its registration a
        // returning one, with scores 0 instead of `start`
        for (uint256 i = 0; i < keys.length; i++) if (_cur(keys[i]).flags & F_REGISTERED != 0) _call(keys[i]);
    }

    function _call(bytes32 key) internal {
        Ck memory c = _cur(key);
        // keep the earlier deadline if a call is already outstanding. A pending flag, not a time
        // comparison: Base timestamps are whole seconds, so a call sent in the same second as the last
        // answer would otherwise look answered.
        if (c.flags & F_CALL_PENDING == 0) {
            c.callSentAt = uint40(block.timestamp);
            c.flags |= F_CALL_PENDING;
            _write(key, c);
            emit HealthCall(key, block.timestamp);
        } else if (c.flags & F_RESYNC != 0) {
            // the call a re-sync waits for: answerable now; the arbiter stays frozen until it is answered
            c.flags &= ~F_RESYNC;
            _write(key, c);
            emit HealthCall(key, block.timestamp);
        }
    }

    // ================================================================== selection

    function _weight(Ck memory c, SelectParams calldata sp) internal view returns (uint256) {
        uint256 rep = ((1000 - sp.alpha) * c.quality + sp.alpha * c.timeliness) / 1000;  // 0..cap
        uint256 w = 1000 + rep * 1000 / points.cap;                                       // 1000..2000
        // Score the fee the requester pays: below the floor every arbiter costs the same, so a near-zero
        // posted fee wins no weight (item 8). A fee at or below the base cost gets the full boost (v1 gave
        // it none, while a fee just above the base cost got nearly the full boost).
        uint256 fee = c.fee < sp.minFee ? sp.minFee : c.fee;
        uint256 maxScaling = sp.maxFeeBasedScalingFactor * 1e18;
        uint256 ratio = fee > sp.estimatedBaseCost
            ? (sp.maxFee - sp.estimatedBaseCost) * 1e18 / (fee - sp.estimatedBaseCost)
            : maxScaling;
        if (ratio > maxScaling) ratio = maxScaling;
        if (ratio > 1e18) w = w * ratio / 1e18;
        return w;
    }

    /// @dev Whether `key` is registered in one of the classes packed in `ex` (SelectParams.excluded).
    ///      Its classes are read as they are now, which is as they were at the draw's block B: they
    ///      change only by completeExit and a new registration, a key eligible at B was not exiting,
    ///      unbonding is longer than MAX_DRAW_AGE and a draw reads a B at most MAX_DRAW_AGE old.
    ///
    ///      One storage read whatever the number of classes: the arbiter's word of class tags
    ///      (classTags), against the tag of each excluded id, all five lanes at once. `x` is the word
    ///      with the tag XORed into every lane, so a lane is 0 exactly where the arbiter holds that
    ///      tag, and (x - TAG_LOW) & ~x & TAG_HIGH is non-zero exactly when some lane of x is 0 (a
    ///      borrow can only set a wrong bit above a lane that is 0 itself). Reading the class list
    ///      instead cost a storage read per class for every arbiter visited, which put a Jumbo draw
    ///      over the per-transaction gas cap when most of the scan was excluded (TODO, next iteration,
    ///      item 5).
    ///
    ///      A tag is 50 bits of a hash, so an arbiter that is in none of the excluded classes is
    ///      taken for excluded with probability about 2e-14 per draw that visits it (five classes,
    ///      three excluded ids). It is then left out of that draw and nothing else; an arbiter in an
    ///      excluded class is always excluded. A requester can search for an id that collides with
    ///      one arbiter's tag and so leave that arbiter out of its own draws: accepted (owner,
    ///      2026-12-31), since the ids are public and any id may be excluded anyway.
    function _excluded(bytes32 key, uint256 ex) internal view returns (bool) {
        if (ex == 0) return false;
        uint256 tags = classTags[key];
        unchecked {
            for (uint256 e = ex; e != 0; e >>= 64) {
                uint256 x = tags ^ (_tag(key, uint64(e)) * TAG_LOW);
                if ((x - TAG_LOW) & ~x & TAG_HIGH != 0) return true;
            }
        }
        return false;
    }

    /**
     * @notice Select `count` arbiters from the state as of block `atBlock` (timestamp `atTime`), using
     *         only `seed` for randomness, then send health calls to the jurors and `liveRandom` other
     *         shortlisted arbiters.
     * @dev With fewer eligible (shortlisted) arbiters than `count`, all of them are drawn and the remaining
     *      slots repeat them in draw order (slot k holds pick k mod m), so a thin pool (testing, start-up, a
     *      niche class) still gets an answer from what is there. A repeated arbiter answers, is paid and is
     *      scored once per slot. With hundreds of arbiters per class this never happens; the aggregator caps
     *      `count` at the shortlist size, so repeats only come from a pool that has fewer eligible.
     */
    function selectArbiters(SelectParams calldata sp, bytes32 seed, uint256 atBlock, uint256 atTime)
        external
        onlyRole(ROLE_SELECT)
        returns (Selected[] memory sel)
    {
        if (sp.alpha > 1000 || sp.count == 0 || sp.estimatedBaseCost >= sp.maxFee || sp.maxFeeBasedScalingFactor < 1)
            revert BadParams();
        if (atBlock >= block.number) revert FutureBlock();
        if (atTime + MAX_DRAW_AGE < block.timestamp) revert StaleBlock();
        SlotList storage list = lists[sp.requestedClass];
        uint256 n = _lenAtOf(list.len, atBlock);
        if (n == 0) revert NoEligibleArbiters();
        bool dirty = _dirty(list);

        uint256 s = uint256(seed);
        uint256 cap = shortlistSize;
        uint256 scanLimit = maxScan < n ? maxScan : n;
        Walk memory wk = _walk(seed, n, scanLimit);
        bytes32[] memory sk = new bytes32[](cap);
        uint256[] memory w = new uint256[](cap);
        uint256[] memory fees = new uint256[](cap);   // fee as of B: a later fee change cannot break the draw
        uint256 m;
        uint256 total;
        for (uint256 i = 0; i < scanLimit && m < cap; i++) {
            bytes32 key = _slot(list, _nextPos(wk), atBlock, dirty);
            if (key == bytes32(0)) continue;          // a hole (counts as a visit)
            Ck memory c = _at(key, atBlock);
            if (_eligibleAt(c, sp.maxFee, atTime) && !_excluded(key, sp.excluded)) {
                sk[m] = key;
                fees[m] = c.fee;
                uint256 wi = _weight(c, sp);
                w[m] = wi;
                total += wi;
                m++;
            }
        }
        if (m == 0) revert NoEligibleArbiters();

        sel = new Selected[](sp.count);
        bool[] memory taken = new bool[](m);
        uint256 remaining = total;
        for (uint256 k = 0; k < sp.count; k++) {
            if (k >= m) {
                sel[k] = sel[k % m];                   // a thin pool: repeat in draw order
                continue;
            }
            uint256 pick;
            uint256 pivot = uint256(keccak256(abi.encodePacked(seed, k))) % remaining;
            uint256 acc;
            for (pick = 0; pick < m; pick++) {
                if (taken[pick]) continue;
                acc += w[pick];
                if (acc > pivot) break;
            }
            taken[pick] = true;
            remaining -= w[pick];
            Meta storage mt = metas[sk[pick]];
            sel[k] = Selected(mt.oracle, sk[pick], fees[pick], mt.jobId);
            _call(sk[pick]);                       // every juror gets a health call
        }
        uint256 probes = liveRandom;
        uint256 p0 = (s >> 8) % m;
        for (uint256 j = 0; j < m && probes > 0; j++) {
            uint256 p = (p0 + j) % m;
            if (!taken[p]) {
                _call(sk[p]);
                probes--;
            }
        }
    }

    /**
     * @notice Pick up to `count` beacons for a draw (item 9's beacon flag) from `cls`, entirely from the
     *         state as of block `atBlock` (time `atTime`): eligible as for selection (registered, and not
     *         paused, banned, exiting, under-staked, blocked or frozen, with a posted fee at most the
     *         round's ceiling `maxFee`), so a key priced out of every jury cannot hold a beacon seat
     *         (where it could only withhold). Each beacon gets a health call, and its beacon value is
     *         its next hash-chain value as of block B+1 (revealAfter): its answer to that call, or to
     *         an earlier one if it answered after B+1. The value was fixed by the end of B+1, so
     *         nothing later (who starts the stage, when, or a chain rotation) changes the pick or the
     *         values.
     * @dev Visits the class list in a seed-derived random order (as selection does), at most `maxScan`
     *      entries. Fewer than `count` are returned only if the walk finds fewer. The pick is recorded
     *      for missedBeacons.
     */
    function pickBeacons(bytes32 seed, uint64 cls, uint256 atBlock, uint256 atTime, uint256 count, uint256 maxFee)
        external
        onlyRole(ROLE_SELECT)
        returns (bytes32[] memory keys)
    {
        if (atBlock >= block.number) revert FutureBlock();
        if (atTime + MAX_DRAW_AGE < block.timestamp) revert StaleBlock();
        keys = new bytes32[](count);
        uint256 n = _lenAt(cls, atBlock);
        uint256 m;
        if (n > 0) {
            SlotList storage list = lists[cls];
            bool dirty = _dirty(list);
            uint256 scanLimit = maxScan < n ? maxScan : n;
            Walk memory wk = _walk(seed, n, scanLimit);
            for (uint256 i = 0; i < scanLimit && m < count; i++) {
                bytes32 key = _slot(list, _nextPos(wk), atBlock, dirty);
                if (key == bytes32(0)) continue;      // a hole (counts as a visit)
                Ck memory c = _at(key, atBlock);
                if (_eligibleAt(c, maxFee, atTime)) {
                    keys[m] = key;
                    m++;
                    _call(key);
                }
            }
        }
        assembly ("memory-safe") {   // shrink in place (lengths only decrease)
            mstore(keys, m)
        }
        beaconPicks[keccak256(abi.encode(msg.sender, keys, atBlock, block.timestamp))]++;
    }

    /**
     * @notice Charge the beacons of a pick by the caller (`keys`, from block `atBlock`, picked at
     *         `pickedAt`) that revealed no value after B+1 by `deadline`: each loses the no-commit points
     *         (timeliness), as a juror that did not commit in a failed round. Withholding a beacon value
     *         (to void a round, or to choose among seeds) then costs score, and a repeat blocks the key.
     *         Unlike a juror's miss it is charged even if the beacon is frozen by then: a beacon was live
     *         at B, and withholding means not answering, which freezes. Once per pick; `deadline` must
     *         have passed and give at least the call deadline D, so a caller cannot charge an honest
     *         beacon for an impossibly short stage. And at most maxRound after the pick: a picked key
     *         was not exiting at B and the pick is at most MAX_DRAW_AGE after B, so the key cannot complete
     *         an exit (unbonding is at least MAX_DRAW_AGE + maxRound) and register again as a fresh
     *         arbiter before then: an old stage is never charged to a later registration.
     */
    function missedBeacons(bytes32[] calldata keys, uint256 atBlock, uint256 pickedAt, uint256 deadline)
        external
        onlyRole(ROLE_SELECT)
    {
        bytes32 h = keccak256(abi.encode(msg.sender, keys, atBlock, pickedAt));
        if (beaconPicks[h] == 0 || deadline < pickedAt + callDeadline || deadline >= block.timestamp
            || block.timestamp > pickedAt + maxRound) revert BadParams();
        beaconPicks[h]--;
        uint256 burnTotal;
        for (uint256 i = 0; i < keys.length; i++) {
            (, uint256 blk, uint256 at,) = revealAfter(keys[i], atBlock + 1);
            if (blk == 0 || at > deadline) burnTotal += _outcome(keys[i], C_COMMITTED | T_NOCOMMIT_FAILED, 0, points);
        }
        if (burnTotal > 0) _burn(burnTotal);
    }

    /// @dev The visiting order of a selection walk: random positions in [0, n) without repeats.
    struct Walk {
        uint256 seen;    // memory pointer to a bitmap of visited positions, one bit per list entry
        uint256 n;
        bytes32 key;     // keccak256(seed, "walk"): separate from the seed's other uses (the weighted picks)
        uint256 ctr;     // keccak counter
        uint256 pool;    // unused random bits
        uint256 left;    // 32-bit draws left in pool
        uint256 draws;   // random draws left before the sweep
        uint256 sweep;   // next position of the sweep
    }

    /// @dev A walk that visits up to `limit` (<= n) positions of a list of length n.
    function _walk(bytes32 seed, uint256 n, uint256 limit) internal pure returns (Walk memory w) {
        uint256[] memory seen = new uint256[]((n + 255) >> 8);   // zeroed; n / 256 words
        uint256 ptr;
        assembly ("memory-safe") {
            ptr := add(seen, 32)
        }
        bytes32 key = keccak256(abi.encodePacked(seed, "walk"));
        w = Walk(ptr, n, key, 0, 0, 0, 2 * limit, uint256(key) % n);
    }

    /**
     * @dev The next unvisited position: a uniform random sample without replacement. Each keccak gives
     *      eight 32-bit draws, each taken mod n (a relative bias below n / 2^32), and a draw that hits a
     *      visited position is discarded. Random draws find the last unvisited positions slowly, so
     *      after 2 x limit draws the walk finishes with a sweep from a random start over the unvisited
     *      positions: the cost stays bounded, every position can still be reached (so `scansAll` holds),
     *      and the sweep only runs once most of the list has been visited without filling the
     *      shortlist, when nearly every eligible entry is taken anyway. The caller visits at most n.
     */
    function _nextPos(Walk memory w) internal pure returns (uint256 y) {
        uint256 seen = w.seen;
        uint256 n = w.n;
        unchecked {
            while (w.draws != 0) {
                w.draws--;
                if (w.left == 0) {
                    w.pool = uint256(keccak256(abi.encodePacked(w.key, w.ctr++)));
                    w.left = 8;
                }
                y = (w.pool & 0xffffffff) % n;
                w.pool >>= 32;
                w.left--;
                if (_mark(seen, y)) return y;
            }
            while (true) {
                y = w.sweep;
                w.sweep = y + 1 == n ? 0 : y + 1;
                if (_mark(seen, y)) return y;
            }
        }
    }

    /// @dev set bit y of the bitmap at `seen`; false if it was already set
    function _mark(uint256 seen, uint256 y) private pure returns (bool fresh) {
        assembly ("memory-safe") {
            let slot := add(seen, shl(5, shr(8, y)))
            let word := mload(slot)
            let bit := shl(and(y, 255), 1)
            fresh := iszero(and(word, bit))
            if fresh { mstore(slot, or(word, bit)) }
        }
    }

    // ================================================================== scoring (Table 1 -> Table 2)
    /**
     * @notice Apply one round's outcomes. codes[i]: low nibble timeliness event, bits 4-5 quality
     *         class, bit 7 committed. Frozen arbiters that did not commit are skipped (being down is
     *         handled by the freeze, never by points); a commit proves the arbiter was up.
     */
    /// @param roundEnd the round's deadline: being frozen is judged then, not at settlement, so an arbiter
    ///        that recovers before settlement is not charged for the outage, and one that stays frozen
    ///        past settlement gains nothing it would not have had at round end. A recovered arbiter's
    ///        outage is on record (`outages`, its last three), so a health call sent to it between its
    ///        recovery and the settlement does not change this
    function applyOutcomes(bytes32[] calldata keys, uint8[] calldata codes, uint256 roundEnd) external onlyRole(ROLE_SCORE) {
        if (keys.length != codes.length) revert BadParams();
        Points memory pt = points;
        uint256 burnTotal;
        for (uint256 i = 0; i < keys.length; i++) burnTotal += _outcome(keys[i], codes[i], roundEnd, pt);
        if (burnTotal > 0) _burn(burnTotal);
    }

    /// @dev one outcome (see applyOutcomes); returns the VDKA to burn
    function _outcome(bytes32 key, uint8 code, uint256 roundEnd, Points memory pt) internal returns (uint256 burned) {
        if (code == 0) return 0;
        Ck memory c = _cur(key);
        if (c.flags & F_REGISTERED == 0 || c.flags & F_BANNED != 0) return 0;
        if (code & C_COMMITTED == 0 && (_frozenWhen(c, roundEnd) || _outageAt(key, roundEnd))) {
            emit OutcomeSkippedFrozen(key);
            return 0;
        }
        int256 t = int256(uint256(c.timeliness));
        int256 q = int256(uint256(c.quality));
        uint8 te = code & 0x0F;
        uint8 qe = (code >> 4) & 0x03;
        if (te == T_DELIVERED) t += int256(uint256(pt.gain));
        else if (te == T_MISS_FINISHED) t -= int256(uint256(pt.major));
        else if (te == T_MISS_FAILED) t -= int256(uint256(pt.fail));
        else if (te == T_NOCOMMIT_FAILED) t -= int256(uint256(pt.nocommit));
        else if (te == T_NOCOMMIT_FINISHED) t -= int256(uint256(pt.idle));
        if (qe == Q_CLOSE) q += int256(uint256(pt.gain));
        else if (qe == Q_OFF) q -= int256(uint256(pt.minor));
        else if (qe == Q_FAR) q -= int256(uint256(pt.major));
        int256 capI = int256(uint256(pt.cap));
        if (t > capI) t = capI;
        if (q > capI) q = capI;
        bool hit = false;
        if (t <= 0) { t = int256(uint256(pt.start)); hit = true; }
        if (q <= 0) { q = int256(uint256(pt.start)); hit = true; }
        c.timeliness = uint16(uint256(t));
        c.quality = uint16(uint256(q));
        if (hit) burned = _block(key, c);
        _write(key, c);
        emit ScoresUpdated(key, uint256(q), uint256(t));
    }

    /// @dev Block with lazy offense decay (updates `c` in memory); returns the VDKA to burn. A hit while
    ///      already blocked (another in-flight round settling) adds no offense and no burn.
    function _block(bytes32 key, Ck memory c) internal returns (uint256 burned) {
        if (c.blockedUntil > block.timestamp) return 0;
        Meta storage m = metas[key];
        uint256 offenses = m.offenses;
        if (offenses > 0 && block.timestamp > m.cleanFrom) {
            uint256 forgiven = (block.timestamp - m.cleanFrom) / decayPeriod;
            offenses = forgiven >= offenses ? 0 : offenses - forgiven;
        }
        uint256 dur = uint256(lockDuration) << offenses;
        uint40 until = uint40(block.timestamp + dur);
        c.blockedUntil = until;
        m.cleanFrom = until;
        uint256 b = uint256(burnPerBlock) << offenses;
        offenses += 1;
        m.offenses = uint8(offenses);
        bool ban = offenses >= maxOffenses;
        if (ban) {
            c.flags |= F_BANNED;
            if (burnOnBan) b = m.stake;
        }
        if (b > m.stake) b = m.stake;
        m.stake -= uint96(b);
        _stakeFlag(c, m.stake);
        burned = b;
        emit ArbiterBlocked(key, until, offenses, b);
        if (ban) emit ArbiterBanned(key, b);
    }

    function _burn(uint256 amount) internal {
        try IBurnableToken(address(verdiktaToken)).burn(amount) {} catch {
            if (!verdiktaToken.transfer(DEAD, amount)) revert TransferFailed();
        }
    }

    // ================================================================== views

    /// @notice The operator and job of `key` (the aggregator's reveal dispatch)
    function oracleJob(bytes32 key) external view returns (address, bytes32) {
        Meta storage m = metas[key];
        return (m.oracle, m.jobId);
    }

    /// @notice Whether a selection as of block `atBlock` walks the whole class list, so that whether it
    ///         finds enough eligible arbiters does not depend on the seed. As of the request block, since
    ///         a list can shrink after it.
    function scansAllAt(uint64 cls, uint256 atBlock) external view returns (bool) {
        return _lenAt(cls, atBlock) <= maxScan;
    }

    /// @notice The arbiter pool's draw (the aggregator's forfeits, paid out a share per draw): a registered
    ///         arbiter picked uniformly from `seed`, returned as its payee (its operator's owner). At most
    ///         two picks, to keep the draw cheap: if neither is available, it returns address(0) and the
    ///         pool waits for the next draw.
    ///         Reads the registry and the arbiters' state as of the request block `atBlock` (time `atTime`),
    ///         like selection: the seed is public from block B+2, so a pick from the live state could be
    ///         steered after it is known (registering keys or completing exits until the pick lands on
    ///         one's own key, or pausing and unpausing). Available = registered and not paused, banned,
    ///         exiting, under-staked, blocked or frozen at B (the beacon pick's rule). A B older than
    ///         MAX_DRAW_AGE, or not yet complete, gives address(0).
    function poolPayeeAt(bytes32 seed, uint256 atBlock, uint256 atTime) external view returns (address) {
        if (atBlock >= block.number || atTime + MAX_DRAW_AGE < block.timestamp) return address(0);
        uint256 n = _lenAtOf(reg.len, atBlock);
        bool dirty = _dirty(reg);
        for (uint256 t = 0; t < 2 && n != 0; t++) {
            bytes32 key = _slot(reg, uint256(keccak256(abi.encodePacked(seed, t))) % n, atBlock, dirty);
            if (key == bytes32(0)) continue;          // a hole
            Ck memory c = _at(key, atBlock);
            if (c.flags & (F_REGISTERED | F_PAUSED | F_BANNED | F_EXITING | F_UNDERSTAKED) == F_REGISTERED
                && c.blockedUntil <= atTime && !_frozenAt(c, atTime)) return IOracleOwner(metas[key].oracle).owner();
        }
        return address(0);
    }

    // ================================================================== owner configuration
    /// @notice v1 name for approvedContracts, kept because every deployed ArbiterOperator gates requests
    ///         with rk.isContractApproved(requester) for each keeper on its list (and checks the function
    ///         exists when the keeper is added). Without it every dispatch to a real operator reverts.
    function isContractApproved(address c) external view returns (bool) {
        return roles[c] & ROLE_GATE != 0;
    }

    /// @notice Grant or revoke every role (an aggregator). Use setRoles for less.
    function setApproved(address aggregator, bool ok) external onlyOwner {
        roles[aggregator] = ok ? ROLE_ALL : 0;
        emit ContractApproval(aggregator, ok);
    }

    function setRoles(address account, uint8 r) external onlyOwner {
        if (r > ROLE_ALL) revert BadParams();
        roles[account] = r;
        emit RolesSet(account, r);
    }

    function setPoints(Points calldata p) external onlyOwner {
        if (p.cap == 0 || p.start == 0 || p.start > p.cap) revert BadParams();
        points = p;
    }

    /// @dev `unbonding` applies to exits requested from now on, and must be at least MAX_DRAW_AGE +
    ///      maxRound: to shorten it below that, lower maxRound first
    function setTiming(uint40 lock, uint40 decay, uint40 deadline, uint40 unbonding) external onlyOwner {
        if (decay == 0 || unbonding < MAX_DRAW_AGE + maxRound) revert BadParams();
        lockDuration = lock;
        decayPeriod = decay;
        callDeadline = deadline;
        unbondingPeriod = unbonding;
    }

    /// @notice The longest round unbonding covers (see maxRound): at least MIN_MAX_ROUND, and unbonding
    ///         must cover MAX_DRAW_AGE plus it already, so raise unbonding first. An aggregator checks
    ///         its own round length against it when ITS owner sets that (setLimits, setRewards,
    ///         setContracts); the keeper cannot see an aggregator's settings, so before lowering it
    ///         here, lower them on every aggregator that uses this keeper.
    function setMaxRound(uint40 round) external onlyOwner {
        if (round < MIN_MAX_ROUND || unbondingPeriod < MAX_DRAW_AGE + round) revert BadParams();
        if (round > maxRound) maxRoundRaisedAt = uint40(block.timestamp);
        maxRound = round;
    }

    function setPenalties(uint8 _maxOffenses, uint96 _burnPerBlock, bool _burnOnBan) external onlyOwner {
        if (_maxOffenses == 0 || _maxOffenses > 16) revert BadParams();
        maxOffenses = _maxOffenses;
        burnPerBlock = _burnPerBlock;
        burnOnBan = _burnOnBan;
    }

    /// @notice How long an arbiter must be idle before anyone may evict it (at least MIN_EVICT_AFTER).
    function setEvictAfter(uint40 t) external onlyOwner {
        if (t < MIN_EVICT_AFTER) revert BadParams();
        evictAfter = t;
    }

    function setSelection(uint16 _shortlist, uint16 _maxScan, uint8 _liveRandom) external onlyOwner {
        if (_shortlist == 0 || _maxScan < _shortlist) revert BadParams();
        shortlistSize = _shortlist;
        maxScan = _maxScan;
        liveRandom = _liveRandom;
    }

    function setStakeRequirement(uint256 s) external onlyOwner {
        stakeRequirement = s;
    }
}
