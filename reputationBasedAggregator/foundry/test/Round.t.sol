// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

import {AggregatorBase} from "./base/AggregatorBase.sol";

/// Rounds from the request to their settlement, as arbiter nodes drive them (test/round.js in the Hardhat suite).
contract RoundTest is AggregatorBase {
    function setUp() public override {
        super.setUp();
        _registerArbiters(12);
    }

    /// Small (K 6, M 5, N 4, P 3): every seat commits, the M+-th commit closes the window, five are promoted,
    /// the fourth reveal finalizes, and the round settles after its timeout.
    function test_fullRoundFinalizesAndSettles() public {
        Round memory r = _fullRound();
        (uint8 phase,,,,,,,,,,,) = agg.getRoundInfo(r.aggId);
        assertEq(phase, PH_SETTLED, "settled");
        assertFalse(agg.isFailed(r.aggId), "not failed");
        (uint256[] memory result, bool final_) = agg.getResult(r.aggId);
        assertTrue(final_, "finalized");
        assertEq(result.length, 2, "two outcomes");
        assertGt(result[0], result[1], "the jurors' accept side wins");
        assertApproxEqAbs(result[0] + result[1], 1_000_000, 2, "scores sum to the scale");
    }

    function test_drawSendsKCommitRequests() public {
        Round memory r = _request();
        assertEq(r.K, 6, "K commit requests");
        (uint8 phase,,,,,,,,,,,) = agg.getRoundInfo(r.aggId);
        assertEq(phase, PH_COMMIT, "commit phase");
    }

    /// Five of six commit: the window stays open until T+, then anyone closes it and M are promoted.
    function test_closeCommitsAfterTPlus() public {
        Round memory r = _request();
        for (uint256 i = 0; i < 5; i++) assertFalse(_commit(r, i, _vec(700_000)), "not closed before M+");
        _closeCommits(r);
        _promote(r);
        uint256[] memory prom = _promoted(r);
        assertEq(prom.length, 5, "M promoted");
        for (uint256 i = 0; i < prom.length; i++) _reveal(r, prom[i]);
        (, bool final_) = agg.getResult(r.aggId);
        assertTrue(final_, "finalized");
    }

    /// Too few commits: the round fails at its deadline and the requester gets the prepay back as credit.
    function test_tooFewCommitsFails() public {
        Round memory r = _request();
        for (uint256 i = 0; i < 3; i++) _commit(r, i, _vec(700_000));
        (,,,,,,,, uint256 deadline,,,) = agg.getRoundInfo(r.aggId);
        vm.warp(deadline + 1);
        agg.settle(r.aggId);
        assertTrue(agg.isFailed(r.aggId), "failed");
        assertGt(agg.ethOwed(requester), 0, "refund owed to the requester");
    }

    /// A request with the beacon flag: the first drawJury starts the beacon stage, the beacons answer their
    /// health calls, and the second drawJury draws the jury; the round then runs as any other.
    function test_beaconRound() public {
        Round memory r = _requestOnly(true, 0, _small());
        _beaconStage(r);
        assertGt(r.beaconKeys.length, 0, "beacons called");
        _nextBlocks(1);
        _draw(r);
        assertEq(r.K, 6, "jury drawn after the beacons");
        for (uint256 i = 0; i < r.K; i++) _commit(r, i, _vec(650_000));
        if (!r.closing) _closeCommits(r);
        _promote(r);
        uint256[] memory prom = _promoted(r);
        for (uint256 i = 0; i < prom.length; i++) _reveal(r, prom[i]);
        _settle(r);
        assertFalse(agg.isFailed(r.aggId), "not failed");
    }
}
