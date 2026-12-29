// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

import "./Version.sol";

interface IGuidedAggregator {
    function getRoundInfo(bytes32 aggId)
        external
        view
        returns (uint8 phase, uint256 requestBlock, bytes32 sealedHash, uint256 closeBlock,
                 uint256 received, uint256 baseFees, uint256 bonuses, uint256 rewards,
                 uint256 deadline, uint256 windowEnd, uint256 commits, uint256 requestTime);
    function getJury(bytes32 aggId) external view returns (uint8 K, uint8 M, uint8 N, uint8 P, uint40 timeout);
    function beacons() external view returns (address);
    function drawJury(bytes32 aggId) external;
    function closeCommits(bytes32 aggId) external;
    function promote(bytes32 aggId) external;
    function settle(bytes32 aggId) external;
    function cancelUnsealed(bytes32 aggId) external;
}

interface IGuidedBeacons {
    function result(address aggregator, bytes32 aggId)
        external view returns (uint8 state, bytes32 mix, uint256 readyAt, address[] memory payees);
}

/**
 * @title RoundGuide: what to send next on a round
 * @notice One view for a requester, a keeper or a person with nothing but an RPC: the call that
 *         moves a round of a ReputationAggregator forward now and that anyone may send, as a
 *         transaction (its calldata, to send to the aggregator), or what the round waits for.
 *         A round requested through an application (the bounty escrow, stake attestation) is
 *         better followed there: its own view names the application's calls, which pay the
 *         round's funder (BountyEscrowLens.nextStep, StakeAttestationGuide.nextStep).
 * @dev Stateless and view-only: it holds nothing, reads only the aggregator's public views, and
 *      serves any aggregator of this interface, so one deployment is enough and anyone can
 *      deploy another. It mirrors the aggregator's conditions; where they differ the aggregator
 *      decides, so dry-run the call (eth_call) before sending it.
 */
contract RoundGuide {
    string public constant version = VERDIKTA_VERSION;

    uint8 private constant PH_DRAW = 1;
    uint8 private constant PH_BEACON = 2;
    uint8 private constant PH_COMMIT = 3;
    uint8 private constant PH_CLOSING = 4;
    uint8 private constant PH_SETTLED = 7;
    uint256 private constant HISTORY_WINDOW = 8191;   // the aggregator's block-hash history (EIP-2935)
    uint256 private constant DRAW_GRACE = 1 days;     // the aggregator's limit on an undrawn round

    /**
     * @notice The step due on round `aggId` of `aggregator` now.
     * @return action one of:
     *   "DRAW"          drawJury(aggId): the round is undrawn (from two blocks after its request),
     *                   or its beacon stage has ended. With beacons the first call starts the
     *                   stage and a second draws. The draw's reward is the requester's alone for
     *                   its first 30 s: anyone else may draw then, unrewarded
     *   "CLOSE_COMMITS" closeCommits(aggId): T+ has passed with at least M commits. Unrewarded
     *   "PROMOTE"       promote(aggId): the commit phase is closed (from two blocks on, while its
     *                   block hash is readable). The caller is paid
     *   "SETTLE"        settle(aggId): the round is past its deadline: it is scored, and failed if
     *                   it never finished. Any later request settles due rounds too
     *   "CANCEL"        cancelUnsealed(aggId): the round can never be drawn (unsealed past the
     *                   block-hash history, or undrawn for a day); its prepay goes to the
     *                   arbiter pool
     *   "AWAIT_ORACLE"  in progress (blocks to the seed, beacons, commits, reveals), or finished
     *                   and not yet due for settlement; `deadline` is when SETTLE is due (0 before
     *                   the draw)
     *   "DONE"          settled, failed or cancelled: nothing left to send
     *   "UNKNOWN"       the aggregator has no such round
     * @return data     the call, to send to `aggregator` with no ETH; empty for a wait
     * @return deadline for a call, the time by which it must be mined (0: none): DRAW a day after
     *                  the request; CLOSE_COMMITS and PROMOTE the round's deadline
     */
    function nextStep(IGuidedAggregator aggregator, bytes32 aggId)
        external
        view
        returns (string memory action, bytes memory data, uint256 deadline)
    {
        (uint8 phase, uint256 reqBlock, bytes32 sealedHash, uint256 closeBlock, , , , ,
         uint256 dl, uint256 windowEnd, uint256 commits, uint256 reqTime) = aggregator.getRoundInfo(aggId);
        bytes4 sel;
        if (phase == 0) return ("UNKNOWN", "", 0);
        if (phase >= PH_SETTLED) return ("DONE", "", 0);
        if (phase == PH_DRAW || phase == PH_BEACON) {
            bool late = block.timestamp > reqTime + DRAW_GRACE;
            if (sealedHash == bytes32(0) ? block.number > reqBlock + 1 + HISTORY_WINDOW : late) {
                (action, sel) = ("CANCEL", IGuidedAggregator.cancelUnsealed.selector);
            } else if (late || (phase == PH_DRAW ? block.number < reqBlock + 2 : !_beaconsIn(aggregator, aggId))) {
                return ("AWAIT_ORACLE", "", 0);      // unsealed past the draw limit: only CANCEL, later
            } else {
                (action, sel, deadline) = ("DRAW", IGuidedAggregator.drawJury.selector, reqTime + DRAW_GRACE);
            }
        } else if (block.timestamp > dl) {
            (action, sel) = ("SETTLE", IGuidedAggregator.settle.selector);
        } else if (phase == PH_COMMIT && block.timestamp > windowEnd && commits >= _m(aggregator, aggId)) {
            (action, sel, deadline) = ("CLOSE_COMMITS", IGuidedAggregator.closeCommits.selector, dl);
        } else if (phase == PH_CLOSING && block.number >= closeBlock + 2 && block.number < closeBlock + 1 + HISTORY_WINDOW) {
            // a block early at the far end: a transaction lands in the block after the one this view reads
            (action, sel, deadline) = ("PROMOTE", IGuidedAggregator.promote.selector, dl);
        } else {
            return ("AWAIT_ORACLE", "", dl);
        }
        data = abi.encodeWithSelector(sel, aggId);
    }

    function _m(IGuidedAggregator aggregator, bytes32 aggId) private view returns (uint8 m) {
        (, m, , , ) = aggregator.getJury(aggId);
    }

    /// @dev Whether the beacon stage has ended: the quorum is in (2) or was missed (3).
    function _beaconsIn(IGuidedAggregator aggregator, bytes32 aggId) private view returns (bool) {
        try IGuidedBeacons(aggregator.beacons()).result(address(aggregator), aggId) returns (uint8 state, bytes32, uint256, address[] memory) {
            return state == 2 || state == 3;
        } catch {
            return false;
        }
    }
}
