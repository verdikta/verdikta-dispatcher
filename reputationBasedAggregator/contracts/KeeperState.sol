// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

// The keeper's constants. ReputationKeeper uses them under their own names; ReputationKeeperLens serves
// them as public getters at the keeper's address.
uint8 constant K_T_NONE = 0;
uint8 constant K_T_DELIVERED = 1;      // promoted and the reveal arrived (even late)
uint8 constant K_T_MISS_FINISHED = 2;  // promoted, no reveal, round still finished
uint8 constant K_T_MISS_FAILED = 3;    // promoted, no reveal, round failed
uint8 constant K_T_NOCOMMIT_FINISHED = 5; // dispatched, no commit, round finished with a result
uint8 constant K_T_NOCOMMIT_FAILED = 4; // dispatched, no commit, round failed for lack of commits (at least half of the K seats committed)
uint8 constant K_C_COMMITTED = 0x80;   // code flag: committed in this round, so scored even if frozen
uint8 constant K_Q_NONE = 0;
uint8 constant K_Q_CLOSE = 1;
uint8 constant K_Q_OFF = 2;
uint8 constant K_Q_FAR = 3;
uint8 constant K_ROLE_GATE = 1;
uint8 constant K_ROLE_SELECT = 2;
uint8 constant K_ROLE_SCORE = 4;
// Unbonding is at least MAX_DRAW_AGE + maxRound (checked when the owner sets either): a day for
// the latest draw that can still read a B from before the exit, then the longest round (owner-set,
// `maxRound`) for that round to finish and settle, so its penalties land before the stake is
// refunded. Slot reuse also needs it to be at least MAX_DRAW_AGE.
// Shortest maxRound the owner may set (the margin MIN_EVICT_AFTER has over MAX_DRAW_AGE).
uint40 constant K_MIN_MAX_ROUND = 1 hours;
// Oldest request block a selection may read (the aggregator's DRAW_GRACE).
uint40 constant K_MAX_DRAW_AGE = 1 days;
// Shortest evictAfter: an evicted key must have been ineligible at every block a draw can
// still read (MAX_DRAW_AGE), with a margin.
uint40 constant K_MIN_EVICT_AFTER = K_MAX_DRAW_AGE + 1 hours;
address constant K_DEAD = 0x000000000000000000000000000000000000dEaD;

/**
 * @title KeeperState
 * @notice The types, storage and as-of-block read helpers ReputationKeeper and ReputationKeeperLens share.
 *         The lens runs by DELEGATECALL in the keeper's storage, so both must lay their storage out the
 *         same way: Ownable's owner first (the keeper inherits Ownable, the lens KeeperOwnerSlot), then
 *         this contract's variables, in this order. test/keeper.lens.test.js compares the two layouts.
 */
abstract contract KeeperState {
    // ------------------------------------------------------------------ types
    uint8 internal constant F_REGISTERED = 1;
    uint8 internal constant F_PAUSED = 2;
    uint8 internal constant F_BANNED = 4;
    uint8 internal constant F_EXITING = 8;
    uint8 internal constant F_CALL_PENDING = 16;   // a health call is outstanding
    uint8 internal constant F_UNDERSTAKED = 32;    // stake below the requirement (checkpointed, item 9)
    uint8 internal constant F_RESYNC = 64;         // chain re-synced: frozen until a call sent after it is answered


    /// @dev selection state, one word per change (checkpointed by block number)
    struct Ck {
        uint32 fromBlock;
        uint16 quality;
        uint16 timeliness;
        uint8 flags;
        uint40 blockedUntil;
        uint64 fee;
        uint40 callSentAt;
        uint40 callAnsweredAt;
    }

    /// @dev state selection never reads
    struct Meta {
        address oracle;
        uint8 offenses;
        uint40 cleanFrom;       // decay anchor: end of the last block (or registration)
        uint40 exitAt;          // unbonding release time (0 = not exiting)
        bool listed;            // in its class lists (see the contract notes; evict, _list)
        uint96 stake;
        uint40 pausedAt;        // when it was last paused (eviction counts from it)
        bool nodePaused;        // the pause in force was set by a node key, so a node key may lift it (setPaused)
        bytes32 jobId;
    }

    /// @dev hash-chain head, one entry per change (never overwritten): the next answer must hash to the
    ///      latest one. An answer's entry holds the revealed value, so the first entry after a block B
    ///      is the arbiter's next value as of B and when it was revealed (item 9's beacons read it)
    struct HeadCk {
        uint32 fromBlock;
        uint40 at;
        bytes32 head;
    }

    struct LenCk {
        uint32 fromBlock;
        uint224 len;
    }

    /// @dev a slot's last move, kept for MAX_DRAW_AGE: ARRIVED = the key was moved INTO this slot at
    ///      sinceBlock (a draw from before reads a hole); GHOST = the key was moved OUT at sinceBlock and
    ///      is still stored here (a draw from before reads it, a later one a hole)
    struct SlotMeta {
        uint32 sinceBlock;
        uint40 sinceTime;
        uint8 kind;
    }

    struct Cool {
        uint32 pos;
        uint40 at;
    }

    /// @dev a dense list of keys with as-of-block reads (a class list, or the registry)
    struct SlotList {
        bytes32[] slots;                      // 0 = a hole; trailing holes are trimmed
        LenCk[] len;                          // slots.length, checkpointed
        uint32[] free;                        // holes, checked when taken (an entry may be stale)
        mapping(uint256 => SlotMeta) meta;
        Cool[] cooling;                       // ghosts, oldest first, from coolHead on
        mapping(bytes32 => uint32) posOf;     // slot index + 1 (0 = not in the list)
        // one word, read once per draw:
        uint40 dirtyUntil;                    // a move is on record until then (reads check meta)
        uint32 live;                          // keys in the list
        uint32 coolHead;
        uint32 ghosts;                        // ghosts not cleared yet
        uint32 freeAt;                        // where _compact's pass over `free` resumes
    }
    uint8 internal constant ARRIVED = 1;
    uint8 internal constant GHOST = 2;

    struct Points {
        uint16 gain;   // +20  delivered / close
        uint16 minor;  // -50  off
        uint16 major;  // -200 far / promoted miss in a finished round
        uint16 fail;   // -500 promoted, no reveal, round failed
        uint16 nocommit; // -400 dispatched, no commit, round failed for lack of commits, at least half of K committed
        uint16 start;  // 500
        uint16 cap;    // 1000
        uint16 idle;   // -20  dispatched, no commit, round finished with a result
    }

    struct Selected {
        address oracle;
        bytes32 key;
        uint256 fee;
        bytes32 jobId;
    }

    struct SelectParams {
        uint256 count;
        uint256 alpha;
        uint256 maxFee;
        uint256 minFee;               // the round's fee floor (item 8): fees below it score as the floor
        uint256 estimatedBaseCost;
        uint256 maxFeeBasedScalingFactor;
        uint64 requestedClass;
        uint256 excluded;             // class ids (the aggregator allows three), 64 bits each from the low end (0 = none):
                                      // an arbiter registered in any of them is not drawn
    }

    // ------------------------------------------------------------------ storage

    mapping(bytes32 => Ck[]) internal cks;
    mapping(bytes32 => Meta) internal metas;
    mapping(bytes32 => HeadCk[]) internal heads;
    mapping(uint64 => SlotList) internal lists;          // the listed arbiters of each class
    mapping(bytes32 => uint64[]) internal classesOf;     // kept while evicted; cleared by completeExit
    /// @notice What each contract may do (least privilege): ROLE_GATE answers ArbiterOperator's
    ///         isContractApproved, ROLE_SELECT draws juries and beacons (and sends their health calls),
    ///         ROLE_SCORE reports outcomes (rewrites scores, blocks, bans, burns). The aggregator needs all
    ///         three, JuryBeacons only ROLE_SELECT, a contract that only sends requests to operators only
    ///         ROLE_GATE.
    mapping(address => uint8) public roles;
    uint8 internal constant ROLE_ALL = 7;
    /// @dev beacon picks awaiting their stage's end: keccak256(caller, keys, atBlock, time picked) -> count.
    ///      Only a pick recorded here can be charged for silent beacons (missedBeacons), once.
    mapping(bytes32 => uint256) internal beaconPicks;
    /// @dev every registered arbiter once (the arbiter pool's draw), a list like the class lists: the
    ///      pool pick reads it as of the request block
    SlotList internal reg;

    Points public points = Points(20, 50, 200, 500, 400, 500, 1000, 20);
    uint256 public stakeRequirement = 100e18;
    uint40 public lockDuration = 24 hours;
    uint40 public decayPeriod = 90 days;
    uint40 public callDeadline = 60;          // D, seconds
    uint40 public unbondingPeriod = 2 days;   // owner-set, at least MAX_DRAW_AGE + maxRound
    /// @notice The longest time from a round's draw to its settlement that unbonding covers (owner-set,
    ///         setMaxRound; at least MIN_MAX_ROUND). An aggregator's owner cannot set a round timeout,
    ///         with its promote grace and reveal window, above it. A silent beacon is charged within
    ///         this time of its pick.
    uint40 public maxRound = 1 days;
    /// @dev when maxRound was last raised: an exit requested before then waits for MAX_DRAW_AGE +
    ///      maxRound from it, as an exit requested then would (completeExit)
    uint40 internal maxRoundRaisedAt;
    uint8 public maxOffenses = 3;
    uint96 public burnPerBlock = 0;           // VDKA wei, doubled per earlier offense
    bool public burnOnBan = false;
    uint16 public shortlistSize = 60;
    uint16 public maxScan = 350;              // bound on entries walked per selection
    uint8 public liveRandom = 3;              // extra random health calls per selection
    /// @notice How long an arbiter must have been paused, frozen, banned (past its block) before anyone
    ///         may evict it from its class lists (owner-set, above MIN_EVICT_AFTER). An exiting arbiter
    ///         is evictable from its exitAt.
    uint40 public evictAfter = 2 days;
    /// @dev the arbiter's last three outages, newest in the low 80 bits: each is (frozen from, answered
    ///      at), two uint40. Written when a health call is answered after its deadline, and never by a
    ///      later call, so a round that ended inside an outage is judged as it was however late it
    ///      settles (see _frozenWhen, which knows the latest call only)
    mapping(bytes32 => uint256) internal outages;
    /// @dev One word of class tags per arbiter, for the exclusion check of a draw (_excluded): the
    ///      arbiter's k-th class has its tag in bits [51k, 51k + 51), an unused lane is 0, bit 255 is
    ///      unused. Written with classesOf at registration and cleared with it by completeExit. Five
    ///      lanes is the most classes an arbiter registers (MAX_CLASSES); more would need narrower tags.
    mapping(bytes32 => uint256) internal classTags;
    uint256 internal constant MAX_CLASSES = 5;
    uint256 internal constant TAG_BITS = 51;
    /// @dev bit 0 of each of the five lanes; times a tag it repeats the tag in every lane
    uint256 internal constant TAG_LOW = 1 | (1 << 51) | (1 << 102) | (1 << 153) | (1 << 204);
    /// @dev the top bit of each lane
    uint256 internal constant TAG_HIGH = TAG_LOW << 50;

    /// @dev The tag of class `cl` for arbiter `key`: 50 bits of a hash over both, and bit 0 set so that
    ///      no tag equals an unused lane. Keyed by the arbiter, whose owner alone chooses its classes,
    ///      so nobody can make another's arbiter carry the tag of a class it is not in.
    function _tag(bytes32 key, uint64 cl) internal pure returns (uint256) {
        return (uint256(keccak256(abi.encode(key, cl))) & ((1 << TAG_BITS) - 1)) | 1;
    }

    // ------------------------------------------------------------------ read helpers
    function _cur(bytes32 key) internal view returns (Ck memory c) {
        Ck[] storage a = cks[key];
        uint256 n = a.length;
        if (n > 0) c = a[n - 1];
    }

    /// @dev the key at `pos` as of block `b` (0 = a hole). `dirty`: a move is on record (_dirty)
    function _slot(SlotList storage L, uint256 pos, uint256 b, bool dirty) internal view returns (bytes32 k) {
        if (pos >= L.slots.length) return bytes32(0);     // trimmed since b: it was a hole
        k = L.slots[pos];
        if (dirty && k != bytes32(0)) {
            SlotMeta memory m = L.meta[pos];
            if (m.kind == ARRIVED ? b < m.sinceBlock : (m.kind == GHOST && b >= m.sinceBlock)) return bytes32(0);
        }
    }

    /// @dev whether reads must check the slots' move records: a move is younger than MAX_DRAW_AGE, or a
    ///      ghost has not been cleared yet (it still holds its key, which now lives in another slot)
    function _dirty(SlotList storage L) internal view returns (bool) {
        return block.timestamp <= L.dirtyUntil || L.ghosts != 0;
    }

    function _lenAtOf(LenCk[] storage a, uint256 b) internal view returns (uint256) {
        uint256 hi = a.length;
        if (hi == 0) return 0;
        if (a[hi - 1].fromBlock <= b) return a[hi - 1].len;
        uint256 lo = 0;
        while (lo < hi) {
            uint256 mid = (lo + hi) / 2;
            if (a[mid].fromBlock > b) hi = mid;
            else lo = mid + 1;
        }
        return lo > 0 ? a[lo - 1].len : 0;
    }

    /// @dev frozen at a past time t: a call sent more than D before t and not answered by t. Knows the
    ///      latest call only: a later call replaces it (the arbiter was selectable when that one was
    ///      sent, which says nothing about t), so a past outage is read from _outageAt.
    function _frozenWhen(Ck memory c, uint256 t) internal view returns (bool) {
        if (uint256(c.callSentAt) + callDeadline >= t) return false;
        return c.flags & F_CALL_PENDING != 0 || c.callAnsweredAt > t;
    }

    /// @dev t lies inside one of the recorded outages: frozen from `from` (exclusive, as _frozenWhen),
    ///      answered at `to` (exclusive: answered by t is not frozen at t)
    function _outageAt(bytes32 key, uint256 t) internal view returns (bool) {
        for (uint256 w = outages[key]; w != 0; w >>= 80) {
            if (uint40(w >> 40) < t && t < uint40(w)) return true;
        }
        return false;
    }

    function _frozenAt(Ck memory c, uint256 t) internal view returns (bool) {
        return c.flags & F_CALL_PENDING != 0 && t > uint256(c.callSentAt) + callDeadline;
    }

    function _eligibleAt(Ck memory c, uint256 maxFee, uint256 t) internal view returns (bool) {
        uint8 f = c.flags;
        if (f & (F_PAUSED | F_BANNED | F_EXITING) != 0 || f & F_REGISTERED == 0) return false;
        if (f & F_UNDERSTAKED != 0 || c.blockedUntil > t || c.fee > maxFee) return false;
        return !_frozenAt(c, t);
    }
}
