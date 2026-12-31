// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

/**
 * @title AggregatorLib
 * @notice Pure, stateless helpers extracted from ReputationAggregator to keep
 *         the main contract under the 24 KB EIP-170 limit. These functions are
 *         `public`, so the library is deployed once and reached via DELEGATECALL;
 *         the bodies live in the library's bytecode, not the aggregator's.
 * @dev    Logic is byte-for-byte equivalent to the inlined originals. The only
 *         change is that clustering takes the likelihood vectors directly
 *         (`uint256[][]`) instead of the aggregator's `Response[]`, so the
 *         library has no dependency on the contract's storage types.
 */
interface IPoolKeeper {
    function poolPayeeAt(bytes32 seed, uint256 atBlock, uint256 atTime) external view returns (address);
}

library AggregatorLib {
    /// @notice A share of the arbiter pool, paid at a draw to a random registered arbiter's payee
    event PoolPayment(bytes32 indexed aggRequestId, address indexed payee, uint256 amount);

    uint256 internal constant POOL_SHARE = 8;       // each draw pays 1/8 of the pool
    uint256 internal constant POOL_GAS = 80_000;    // keeper.poolPayee: two picks and one owner() call

    /// @notice The arbiter pool's payout at a draw (called by the aggregator, in its storage): an eighth of
    ///         ethOwed[address(0)] to a registered arbiter the keeper picks uniformly from the draw's seed.
    ///         That seed is fixed by a block hash after the request and is the same whoever draws, and a
    ///         forfeiting round never picks its own winner, so a forfeit cannot be steered back to its
    ///         requester; paying an eighth per draw makes grinding with many requests cost more than it
    ///         wins. The keeper call has capped gas, so an operator's owner() cannot make the draw fail;
    ///         with no winner the pool waits for the next draw.
    ///         The share is capped at `cap`, the drawn round's base fees: a requester sees the winner from
    ///         B+2 and may leave a losing round undrawn, so without the cap an arbiter could make near-free
    ///         rounds (a private class, a 1-wei fee) and draw only those that pay itself. With it, a skipped
    ///         round costs its whole escrow and a won draw pays at most its base fees, which are less.
    ///         The keeper picks from its registry as of the request block `atBlock` (time `atTime`): the seed
    ///         is public from B+2, so a pick from the live registry could be steered by registering keys or
    ///         completing exits until it lands on one's own.
    function payPool(
        mapping(address => uint256) storage owed,
        address keeper,
        bytes32 seed,
        bytes32 aggId,
        uint256 cap,
        uint256 atBlock,
        uint256 atTime
    ) public {
        uint256 share = owed[address(0)] / POOL_SHARE;
        if (share > cap) share = cap;
        if (share == 0) return;
        try IPoolKeeper(keeper).poolPayeeAt{gas: POOL_GAS}(keccak256(abi.encodePacked(seed, "pool")), atBlock, atTime) returns (
            address w
        ) {
            if (w != address(0)) {
                owed[address(0)] -= share;
                owed[w] += share;
                emit PoolPayment(aggId, w, share);
            }
        } catch {}
    }

    error ArrayLengthMismatch();
    error NeedMoreResponses();

    // ----------------------------------------------------------------------
    //                              CLUSTERING
    // ----------------------------------------------------------------------

    /**
     * @dev Find the best cluster among the selected responses.
     * @param likelihoodsByResp Per-response likelihood vectors, indexed the same
     *        way as the aggregator's `responses` array.
     * @param selectedResponseIndices Indices (into `likelihoodsByResp`) of the
     *        responses eligible for clustering.
     * @param P Desired cluster size.
     * @return flags Array of length `selectedResponseIndices.length` with exactly
     *         `min(P, count)` ones marking the chosen cluster members.
     */
    function findBestCluster(
        uint256[][] memory likelihoodsByResp,
        uint256[] memory selectedResponseIndices,
        uint256 P
    ) public pure returns (uint256[] memory) {
        uint256 count = selectedResponseIndices.length;
        if (count < 2) revert NeedMoreResponses();

        // Cap P to available responses
        if (P > count) P = count;

        // ---- step 1: find the closest pair ----
        uint256 bestA;
        uint256 bestB;
        uint256 bestDist = type(uint256).max;
        for (uint256 i = 0; i < count - 1; ++i) {
            for (uint256 j = i + 1; j < count; ++j) {
                uint256 d = calculateDistance(
                    likelihoodsByResp[selectedResponseIndices[i]],
                    likelihoodsByResp[selectedResponseIndices[j]]
                );
                if (d < bestDist) {
                    bestDist = d;
                    bestA = i;
                    bestB = j;
                }
            }
        }

        // flags: 1 = in cluster, 0 = out
        uint256[] memory flags = new uint256[](count);
        flags[bestA] = 1;
        flags[bestB] = 1;
        uint256 clusterSizeNow = 2;

        // ---- step 2: greedy add until clusterSizeNow == P ----
        while (clusterSizeNow < P) {
            uint256 bestCand;
            uint256 bestScore = type(uint256).max;

            for (uint256 i = 0; i < count; ++i) {
                if (flags[i] == 1) continue; // already in cluster

                // score = sum distance to current cluster members
                uint256 score = 0;
                for (uint256 k = 0; k < count; ++k) {
                    if (flags[k] == 1) {
                        score += calculateDistance(
                            likelihoodsByResp[selectedResponseIndices[i]],
                            likelihoodsByResp[selectedResponseIndices[k]]
                        );
                    }
                }
                if (score < bestScore) {
                    bestScore = score;
                    bestCand  = i;
                }
            }

            flags[bestCand] = 1;
            ++clusterSizeNow;
        }

        return flags; // length == count, with exactly P ones
    }

    /**
     * @dev Calculate the squared Euclidean distance between two arrays.
     */
    function calculateDistance(uint256[] memory a, uint256[] memory b)
        internal pure returns (uint256)
    {
        if (a.length != b.length) revert ArrayLengthMismatch();
        uint256 sum = 0;
        for (uint256 i = 0; i < a.length; i++) {
            uint256 diff = (a[i] > b[i]) ? a[i] - b[i] : b[i] - a[i];
            sum += diff * diff;
        }
        return sum;
    }

    // ----------------------------------------------------------------------
    //                       MODAL-LENGTH NORMALIZATION
    // ----------------------------------------------------------------------

    /**
     * @dev Reveal-length normalization for the aggregator's finalize step. Reveals are accepted
     *      at ANY valid length; here we pick the MODAL (plurality) length among the response
     *      vectors and coerce every vector to it - truncating the overlong tail, zero-filling the
     *      short ones. Handing the clusterer a uniform width means calculateDistance can never hit
     *      a length mismatch, and an off-length (deviant) reveal is rejected by DISTANCE like any
     *      other outlier instead of the first reveal dictating the canonical length (which let a
     *      single deviant first-reveal exclude the honest majority and brick the round).
     *
     *      Mode is the plurality by pairwise count (O(n^2); n is the small reveal fan-out, so no
     *      sort is needed). Ties break toward the SMALLER length so the result is deterministic.
     * @param vectors Per-response likelihood vectors (same indexing as the aggregator's responses).
     * @return normalized The vectors, each resized to `modalLen` (input indexing preserved).
     * @return modalLen The chosen canonical width (0 iff `vectors` is empty).
     */
    function normalizeToModal(uint256[][] memory vectors)
        public pure
        returns (uint256[][] memory normalized, uint256 modalLen)
    {
        uint256 n = vectors.length;

        // modal length: for each vector's length, count how many vectors share it. A strictly
        // greater count wins; an equal count prefers the smaller length (deterministic tie-break).
        uint256 bestCount = 0;
        for (uint256 i = 0; i < n; i++) {
            uint256 li = vectors[i].length;
            uint256 c = 0;
            for (uint256 j = 0; j < n; j++) {
                if (vectors[j].length == li) c++;
            }
            if (c > bestCount || (c == bestCount && li < modalLen)) {
                bestCount = c;
                modalLen = li;
            }
        }

        // coerce each vector to modalLen (truncate if longer, zero-fill if shorter).
        normalized = new uint256[][](n);
        for (uint256 i = 0; i < n; i++) {
            uint256[] memory src = vectors[i];
            uint256[] memory dst = new uint256[](modalLen);
            uint256 copyLen = src.length < modalLen ? src.length : modalLen;
            for (uint256 j = 0; j < copyLen; j++) {
                dst[j] = src[j];
            }
            normalized[i] = dst;
        }
    }

    // ----------------------------------------------------------------------
    //                              CID : SALT
    // ----------------------------------------------------------------------

    /// @dev Split a reveal's "cid:32hex" (a 128-bit salt, items 4 and 5) in one pass: (false, "", 0) if
    ///      malformed. The salt is the 32 chars after the last ':', so the input must end in ':' and 32 hex
    ///      digits (either case), with a CID of at least 1 char before them. The CID may hold only
    ///      [0-9A-Za-z], which every CID a node pins is (base58 "Qm…", base32 "bafy…"). The commitment does
    ///      not cover the CID, so a juror chooses it at reveal, and it goes out in the events of this
    ///      contract and of the applications that copy it: with any bytes allowed, one reveal with bytes
    ///      that are not UTF-8 made every indexer decoding those events fail on that log for good, and a
    ///      ',' forged entries in the joined list (review 2026-12-02). The CID is returned by
    ///      shortening `packed` in place (no copy): fine for this public function, whose argument is the
    ///      caller's ABI-encoded copy, but an internal caller would see its string cut.
    function parseCidSalt(string memory packed)
        public pure
        returns (bool ok, string memory cidOnly, uint256 salt)
    {
        bytes memory b = bytes(packed);
        uint256 n = b.length;
        if (n < 34 || b[n - 33] != ":") return (false, "", 0);
        assembly ("memory-safe") {
            let p := add(add(b, 32), sub(n, 32))     // the first salt char
            ok := 1
            for { let j := 0 } lt(j, 32) { j := add(j, 1) } {
                let c := byte(0, mload(add(p, j)))
                let d := sub(c, 48)                     // '0'..'9' (wraps below '0')
                if gt(d, 9) {
                    d := sub(or(c, 0x20), 97)           // 'a'..'f' / 'A'..'F' (wraps below 'a')
                    if gt(d, 5) { ok := 0 break }
                    d := add(d, 10)
                }
                salt := or(shl(4, salt), d)
            }
            let c := sub(n, 33)                         // the CID's length
            if ok {
                let q := add(b, 32)
                for { let j := 0 } lt(j, c) { j := add(j, 1) } {
                    let ch := byte(0, mload(add(q, j)))
                    // '0'..'9', or a letter in either case (both differences wrap for anything else)
                    if iszero(or(lt(sub(ch, 48), 10), lt(sub(or(ch, 0x20), 97), 26))) { ok := 0 break }
                }
            }
            if ok {
                mstore(b, c)                            // the CID: everything before the ':'
                mstore(add(add(b, 32), c), 0)           // clean padding (the ':' and salt, inside b)
            }
        }
        if (!ok) return (false, "", 0);
        cidOnly = string(b);
    }

    // ----------------------------------------------------------------------
    //                          REQUEST PAYLOAD
    // ----------------------------------------------------------------------

    error BadInput();

    /// @notice The commit-request payload "1:<cid>,<cid>...[:<addendum>]". Reverts with BadInput for no
    ///         CIDs, more than `maxCount`, a CID longer than `maxLen` or an addendum longer than `maxAdd`,
    ///         and for an empty CID or one holding ',' or ':' (the payload's delimiters): such a "CID"
    ///         would smuggle extra archives or an addendum into a request built from someone else's CID.
    function buildCommitPayload(string[] memory cids, string memory addendum, uint256 maxCount, uint256 maxLen, uint256 maxAdd)
        public
        pure
        returns (string memory)
    {
        if (cids.length == 0 || cids.length > maxCount || bytes(addendum).length > maxAdd) revert BadInput();
        bytes memory cat = "1:";
        for (uint256 i = 0; i < cids.length; i++) {
            bytes memory c = bytes(cids[i]);
            if (c.length == 0 || c.length > maxLen) revert BadInput();
            for (uint256 k = 0; k < c.length; k++) if (c[k] == "," || c[k] == ":") revert BadInput();
            cat = abi.encodePacked(cat, cids[i], i + 1 < cids.length ? "," : "");
        }
        if (bytes(addendum).length > 0) cat = abi.encodePacked(cat, ":", addendum);
        return string(cat);
    }

    // ----------------------------------------------------------------------
    //                          ORACLE REQUEST TEMPLATE
    // ----------------------------------------------------------------------

    /// @notice The LINK transferAndCall(operator, 0, operatorRequest(...)) calldata for one round's requests,
    ///         with the CBOR parameters {cid: payload, aggId: 0x<aggId>, deadline: <unix seconds>} exactly as
    ///         Chainlink's library encodes them (the deadline as a 4-byte unsigned integer, last, so the
    ///         offsets below do not move). The deadline is the round's at the time of the request: an
    ///         answer mined after it is ignored, so an arbiter can size its work to the time it really has. The operator (byte 4), job id (byte 200) and nonce (byte 264) are left zero for
    ///         the caller to patch per slot. `payload` empty means the reveal payload "2:" + 64 hex chars,
    ///         patched per slot at byte 400.
    function requestTemplate(bytes memory payload, bytes32 aggId, bytes4 callback, uint40 deadline) public pure returns (bytes memory) {
        if (payload.length == 0) payload = "2:0000000000000000000000000000000000000000000000000000000000000000";
        uint256 n = payload.length;
        bytes memory hdr = n < 24 ? abi.encodePacked(uint8(0x60 + n)) : n < 256
            ? abi.encodePacked(uint8(0x78), uint8(n)) : abi.encodePacked(uint8(0x79), uint16(n));
        bytes memory cbor = abi.encodePacked(hex"63636964", hdr, payload, hex"6561676749647842", bytes32ToHex(aggId),
            hex"68646561646c696e651a", uint32(deadline));   // "deadline", then CBOR's 4-byte unsigned integer
        return abi.encodeWithSelector(bytes4(0x4000aea0), address(0), uint256(0),          // transferAndCall(address,uint256,bytes)
            abi.encodeWithSelector(bytes4(0x3c6d41b9), address(0), uint256(0), bytes32(0), callback, uint256(0), uint256(2), cbor));
    }

    // ----------------------------------------------------------------------
    //                          HEX CONVERSIONS
    // ----------------------------------------------------------------------

    /// @dev 64 lowercase hex chars, no prefix (the reveal request's "2:<commit hash>")
    error BadJury();

    /// @dev The jury rules, per request (item 15): K >= M >= N >= P >= 1, 2M > K (more than half of the
    ///      seats are promoted: a jury that needs only a few of many commits is no jury of K, and with the
    ///      no-commit rule's 2 x commits >= K it means a round can only charge its silent seats when at
    ///      least half of all seats committed; review 2026-11-28), N <= 40 (the N-th reveal finalizes,
    ///      and at 20 outcomes clustering 40 reveals is ~8M gas), P >= 2 unless N = 1 (the cluster holds at
    ///      least the closest pair, and the escrow's bonus term, bonusFactor / 10 x K fees, is split over P bonuses), K at most maxJury and
    ///      the keeper's shortlist (a larger K would fill with repeats from a full pool), and a timeout above
    ///      T+, of at least MIN_TIMEOUT and at most maxTimeout.
    /// @dev The longest round timeout any request may have, whatever the owner's maxTimeout. The owner's
    ///      own bound is checked against the keeper's maxRound when it is set (ReputationAggregator._fitsKeeper).
    uint40 internal constant MAX_TIMEOUT = 1 days;
    /// @dev The shortest round timeout any request may have (900 s), whatever T+ is. With a timeout barely
    ///      above T+ (the mean + 2 SD of honest commit latency, 155 s) and M = K, a requester could make a
    ///      round fail on one honest seat's ordinary latency, charge the seats that had not yet committed
    ///      -400 each, and be refunded all but the base fees (review 2026-12-01). It is 900 s, not 300 s,
    ///      because an honest evaluation in the code-review classes may take 780 s (review 2026-12-04).
    ///      A round still moves on as soon as its commits are in: the timeout is only how long it waits
    ///      for seats that are slow or silent.
    uint40 internal constant MIN_TIMEOUT = 900;

    function checkJury(uint8 K, uint8 M, uint8 N, uint8 P, uint40 timeout, uint40 tPlus, uint8 maxJury, uint40 maxTimeout,
        uint256 shortlist) public pure
    {
        if (!(K >= M && 2 * uint256(M) > K && M >= N && N >= P && N >= 1 && N <= 40 && (P >= 2 || N == 1) && P >= 1) || K > maxJury
            || K > shortlist || timeout <= tPlus || timeout < MIN_TIMEOUT || timeout > maxTimeout || timeout > MAX_TIMEOUT) revert BadJury();
    }

    function bytes32ToHexLower(bytes32 data) public pure returns (string memory) {
        bytes memory s = new bytes(64);
        _hex64(data, s, 0);
        return string(s);
    }

    /// @dev "0x" + 64 lowercase hex chars (the request's aggId)
    function bytes32ToHex(bytes32 x) public pure returns (string memory) {
        bytes memory s = new bytes(66);
        s[0] = "0";
        s[1] = "x";
        _hex64(x, s, 2);
        return string(s);
    }

    /// @dev writes x as 64 lowercase hex chars into s from byte `at` (s must hold at + 64 bytes)
    function _hex64(bytes32 x, bytes memory s, uint256 at) private pure {
        assembly ("memory-safe") {
            mstore(0x0f, 0x30313233343536373839616263646566)   // "0123456789abcdef" ends at 0x2e:
            let o := add(add(s, 32), at)                       // mload(k) ends in char k
            for { let i := 0 } lt(i, 32) { i := add(i, 1) } {
                let v := byte(i, x)
                mstore8(add(o, shl(1, i)), mload(shr(4, v)))
                mstore8(add(o, add(shl(1, i), 1)), mload(and(v, 15)))
            }
        }
    }
}
