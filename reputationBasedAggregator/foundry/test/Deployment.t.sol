// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

import {AggregatorBase} from "./base/AggregatorBase.sol";

/// The base wires the contracts as reputationBasedAggregator/deploy/ and test/helpers.js deployCore() do.
contract DeploymentTest is AggregatorBase {
    function test_wiring() public view {
        assertEq(agg.keeper(), address(keeper), "aggregator -> keeper");
        assertEq(agg.beacons(), address(beacons), "aggregator -> beacons");
        assertTrue(keeper.isContractApproved(address(agg)), "keeper approves the aggregator");
        assertTrue(beacons.approved(address(agg)), "beacons approve the aggregator");
        assertEq(agg.owner(), owner, "aggregator owner");
        assertEq(keeper.owner(), owner, "keeper owner");
        assertEq(beacons.owner(), owner, "beacons owner");
    }

    function test_defaults() public view {
        assertEq(agg.tPlus(), 155, "T+");
        assertEq(agg.maxTimeout(), 3600, "max timeout");
        assertEq(agg.maxJury(), 50, "max jury");
        assertEq(agg.bonusMultiplier(), 3, "bonus multiplier");
    }

    function test_registrationTakesTheStake() public {
        uint256 before = token.balanceOf(address(keeper));
        _registerArbiters(1);
        assertEq(token.balanceOf(address(keeper)) - before, STAKE, "stake held by the keeper");
        assertEq(keeper.getArbiter(arbs[0].key).oracle, address(arbs[0].op), "registered");
    }
}
