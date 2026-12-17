// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

// The shape of a proof of concept, built and run by CI the way the arbiters' runner builds and runs a claim:
// a new file under reputationBasedAggregator/foundry/test/ (CI copies this one to test/poc/), which inherits
// the base and asserts the property a bug would break, so that it FAILS while the bug is there. This probe
// asserts properties that hold, so it passes.
import {AggregatorBase} from "../base/AggregatorBase.sol";

contract ProofProbeTest is AggregatorBase {
    function setUp() public override {
        super.setUp();
        _registerArbiters(8);
    }

    /// A round's escrow covers what it pays: after settlement the aggregator holds no more than what it owes.
    function test_probe_roundPaysOnlyFromItsEscrow() public {
        uint256 before = address(agg).balance;
        Round memory r = _fullRound();
        assertFalse(agg.isFailed(r.aggId), "the round finalized");
        // every arbiter's payee and the requester can withdraw what is owed, and the aggregator can pay it all
        uint256 owedTotal = agg.ethOwed(requester);
        for (uint256 i = 0; i < arbs.length; i++) owedTotal += agg.ethOwed(arbs[i].op.owner());
        assertLe(owedTotal, address(agg).balance - before, "owed more than it holds");
    }
}
