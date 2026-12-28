// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

/// @dev The version of this set of contracts (aggregator, keeper with its lens, beacons), as each
///      answers from `version()`. Changed by hand before a deployment whose rules or interface differ
///      from the last one's: the first number for an interface no earlier caller can use, the second
///      for new rules or additions, the third for a fix. One value for the set, since they are
///      deployed and wired together (test/version.test.js holds them equal).
string constant VERDIKTA_VERSION = "2.1.0";
