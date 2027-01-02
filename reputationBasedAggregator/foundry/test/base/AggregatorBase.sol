// SPDX-License-Identifier: MIT
pragma solidity ^0.8.23;

// The base for this build's tests and for a proof of concept (README, "The base"). It deploys what
// test/helpers.js deployCore() deploys, from the artifacts the first build made, and reaches every contract
// through an interface in ./interfaces/: a test file that imported a contract's source would compile it again,
// and a proof's file is always new. No file under foundry/test/ imports a path under contracts/.
//
// It ports the Hardhat suite's round driver (test/round.js) and helpers (test/helpers.js) with their values:
// request -> drawJury at B+2 -> health answers -> commits (the M+-th, or closeCommits after T+, closes the
// commit phase at block C) -> promote at C+2 -> reveals (the N-th finalizes) -> settle after the timeout.
import {Test, Vm} from "forge-std/Test.sol";
import {IReputationAggregator, AggregatorTypes} from "./interfaces/IReputationAggregator.sol";
import {IReputationKeeper, KeeperLensTypes} from "./interfaces/IReputationKeeper.sol";
import {IJuryBeacons} from "./interfaces/IJuryBeacons.sol";
import {ITestOperator} from "./interfaces/ITestOperator.sol";
import {IMockHistory} from "./interfaces/IMockHistory.sol";
import {IMockLinkToken} from "./interfaces/IMockLinkToken.sol";
import {ITestToken} from "./interfaces/ITestToken.sol";

abstract contract AggregatorBase is Test {
    // ------------------------------------------------------------------ the Hardhat suite's values
    uint256 internal constant STAKE = 100e18;
    uint64 internal constant FEE = 1e13;
    uint256 internal constant MAX_FEE = 8e13;
    uint256 internal constant BASE_COST = 8e9;
    uint64 internal constant CLASS = 1;
    /// EIP-2935 block-hash history; the base installs MockHistory there (forge's EVM has no such contract)
    address internal constant HISTORY = 0x0000F90827F1C53a10cb7A02335B175320002935;
    /// the round phases (ReputationAggregator.PH_*)
    uint8 internal constant PH_DRAW = 1;
    uint8 internal constant PH_BEACON = 2;
    uint8 internal constant PH_COMMIT = 3;
    uint8 internal constant PH_CLOSING = 4;
    uint8 internal constant PH_REVEAL = 5;
    uint8 internal constant PH_FINAL = 6;
    uint8 internal constant PH_SETTLED = 7;
    uint8 internal constant PH_FAILED = 8;
    uint8 internal constant PH_CANCELLED = 9;
    /// ReputationKeeper's flag for a health call that waits for its answer (test/round.js answerAll)
    uint256 internal constant F_CALL_PENDING = 16;
    uint256 internal constant CHAIN_LENGTH = 64;

    bytes32 internal constant ORACLE_REQUEST = keccak256(
        "OracleRequest(bytes32,address,bytes32,uint256,address,bytes4,uint256,uint256,bytes)"
    );
    bytes32 internal constant HEALTH_CALL = keccak256("HealthCall(bytes32,uint256)");
    bytes32 internal constant BEACON_CALLED = keccak256("BeaconCalled(address,bytes32,uint256,bytes32,uint256)");
    bytes32 internal constant COMMIT_RECEIVED = keccak256("CommitReceived(bytes32,uint256,bytes32)");
    bytes32 internal constant COMMIT_WINDOW_CLOSED = keccak256("CommitWindowClosed(bytes32,uint256)");

    // ------------------------------------------------------------------ the deployment
    /// Every contract's owner, as the deployer is in Hardhat's tests: this test contract.
    address internal owner;
    IMockLinkToken internal link;
    ITestToken internal token;
    IReputationKeeper internal keeper;
    IReputationAggregator internal agg;
    IJuryBeacons internal beacons;
    IMockHistory internal history;
    address internal requester = makeAddr("requester");

    struct Arbiter {
        ITestOperator op;
        bytes32 jobId;
        bytes32 key;
        address node;
        bytes32 seed;
        uint256 used;
    }

    Arbiter[] internal arbs;

    struct Req {
        address operator;
        bytes32 specId;
        bytes32 requestId;
        uint256 payment;
        address callbackAddr;
        bytes4 callbackFunctionId;
        uint256 cancelExpiration;
    }

    struct Slot {
        uint256 arb;        // index in arbs
        Req commitReq;
        Req revealReq;
        bool hasCommitReq;
        bool hasRevealReq;
        uint256[] reveal;
        uint256 salt;
        bool committed;
    }

    struct Round {
        bytes32 aggId;
        uint256 K;
        bool closing;
        bytes32[] beaconKeys;
    }

    /// per round, by slot number
    mapping(bytes32 => mapping(uint256 => Slot)) internal slots;

    function setUp() public virtual {
        owner = address(this);
        link = IMockLinkToken(deployCode("MockLinkToken.sol:MockLinkToken", abi.encode(uint256(1e27))));
        token = ITestToken(deployCode("TestToken.sol:TestToken"));
        keeper = IReputationKeeper(deployCode("ReputationKeeper.sol:ReputationKeeper", abi.encode(address(token))));
        agg = IReputationAggregator(
            payable(deployCode("ReputationAggregator.sol:ReputationAggregator", abi.encode(address(link), address(keeper))))
        );
        keeper.setApproved(address(agg), true);
        // item 9's beacon stage: the keeper gives the beacon contract ROLE_SELECT, which approves the aggregator
        beacons = IJuryBeacons(deployCode("JuryBeacons.sol:JuryBeacons", abi.encode(address(keeper))));
        keeper.setRoles(address(beacons), 2);
        beacons.setApproved(address(agg), true);
        agg.setContracts(address(keeper), address(beacons));
        token.approve(address(keeper), type(uint256).max);

        vm.etch(HISTORY, vm.getDeployedCode("MockHistory.sol:MockHistory"));
        history = IMockHistory(HISTORY);
        vm.deal(requester, 100 ether);
    }

    // ------------------------------------------------------------------ arbiters

    /// Register `n` arbiters in `cls`, each with its own TestOperator (a distinct payee owner), its own node
    /// address and hash chain; every operator requires keeper.isContractApproved(requester), as ArbiterOperator does.
    function _registerArbiters(uint256 n, uint64 cls, uint64 fee) internal {
        uint64[] memory classes = new uint64[](1);
        classes[0] = cls;
        for (uint256 i = 0; i < n; i++) {
            uint256 idx = arbs.length;
            address node = makeAddr(string.concat("node", vm.toString(idx)));
            address payee = makeAddr(string.concat("payee", vm.toString(idx)));
            ITestOperator op = ITestOperator(
                deployCode("TestOperator.sol:TestOperator", abi.encode(address(link), payee, node))
            );
            op.setGate(address(keeper));
            bytes32 jobId = bytes32(idx + 1);
            bytes32 seed = keccak256(abi.encode("chain", idx));
            keeper.registerArbiter(address(op), jobId, fee, classes, _chainAt(seed, CHAIN_LENGTH));
            arbs.push(Arbiter(op, jobId, keeper.keyOf(address(op), jobId), node, seed, 0));
        }
    }

    function _registerArbiters(uint256 n) internal {
        _registerArbiters(n, CLASS, FEE);
    }

    /// chain[0] = seed, chain[i] = keccak256(chain[i-1]); the keeper holds chain[64] as the head
    function _chainAt(bytes32 seed, uint256 i) internal pure returns (bytes32 h) {
        h = seed;
        for (uint256 j = 0; j < i; j++) h = keccak256(abi.encodePacked(h));
    }

    /// the arbiter's next chain value: it answers the keeper's current head
    function _nextChain(uint256 a) internal returns (bytes32) {
        arbs[a].used++;
        return _chainAt(arbs[a].seed, CHAIN_LENGTH - arbs[a].used);
    }

    function _arbByKey(bytes32 key) internal view returns (uint256) {
        for (uint256 i = 0; i < arbs.length; i++) if (arbs[i].key == key) return i;
        revert("unknown key");
    }

    function _arbByOpJob(address op, bytes32 jobId) internal view returns (uint256) {
        for (uint256 i = 0; i < arbs.length; i++) if (address(arbs[i].op) == op && arbs[i].jobId == jobId) return i;
        revert("unknown operator and job");
    }

    // ------------------------------------------------------------------ jury and fees

    function _jury(uint8 K, uint8 M, uint8 N, uint8 P, uint40 timeout) internal pure returns (AggregatorTypes.Jury memory) {
        return AggregatorTypes.Jury(K, M, N, P, timeout);
    }

    /// Small, the deploy default: K 6, M 5, N 4, P 3, 900 s
    function _small() internal pure returns (AggregatorTypes.Jury memory) {
        return _jury(6, 5, 4, 3, 900);
    }

    function _quote(uint256 minFee, bool withBeacons, AggregatorTypes.Jury memory j) internal view returns (uint256) {
        return agg.maxTotalFee(MAX_FEE, minFee, withBeacons, j.K, j.P);
    }

    /// a likelihood pair on the arbiters' 0..1,000,000 scale
    function _vec(uint256 accept) internal pure returns (uint256[] memory v) {
        v = new uint256[](2);
        v[0] = accept;
        v[1] = 1_000_000 - accept;
    }

    // ------------------------------------------------------------------ a round, step by step

    /// Phase 1: escrow only (test/round.js requestOnly).
    function _requestOnly(bool withBeacons, uint256 minFee, AggregatorTypes.Jury memory j)
        internal
        returns (Round memory r)
    {
        uint256 value = _quote(minFee, withBeacons, j);
        string[] memory cids = new string[](1);
        cids[0] = "QmRequestCid";
        vm.prank(requester);
        r.aggId = agg.requestAIEvaluationWithApproval{value: value}(
            cids, "", 500, MAX_FEE, minFee, BASE_COST, 5, CLASS, withBeacons, j
        );
    }

    /// The beacon stage (a flagged request): the first drawJury picks the beacons and calls each; each answers.
    function _beaconStage(Round memory r) internal {
        _nextBlocks(2);
        vm.recordLogs();
        agg.drawJury(r.aggId);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 n;
        for (uint256 i = 0; i < logs.length; i++) if (logs[i].topics[0] == BEACON_CALLED) n++;
        r.beaconKeys = new bytes32[](n);
        n = 0;
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].topics[0] != BEACON_CALLED) continue;
            bytes32 key = logs[i].topics[3];
            r.beaconKeys[n++] = key;
            uint256 a = _arbByKey(key);
            bytes32 pre = _nextChain(a);
            vm.prank(arbs[a].node);
            keeper.answerHealthCall(key, pre);
        }
    }

    /// Phase 2: draw the jury (from block B+2) and collect the commit requests; then every called arbiter
    /// answers its health call (test/round.js draw + answerAll).
    function _draw(Round memory r) internal {
        (uint8 phase,,,,,,,,,,,) = agg.getRoundInfo(r.aggId);
        if (phase == PH_DRAW) _nextBlocks(2);
        vm.recordLogs();
        agg.drawJury(r.aggId);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        r.K = _collect(r.aggId, logs, true);
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].emitter != address(keeper) || logs[i].topics[0] != HEALTH_CALL) continue;
            bytes32 key = logs[i].topics[1];
            uint256 a = _arbByKey(key);
            if (keeper.getArbiter(key).flags & F_CALL_PENDING == 0) continue;
            bytes32 pre = _nextChain(a);
            vm.prank(arbs[a].node);
            keeper.answerHealthCall(key, pre);
        }
    }

    /// A Small round with no beacons, drawn: phase 3 (commit).
    function _request() internal returns (Round memory r) {
        r = _requestOnly(false, 0, _small());
        _draw(r);
    }

    /// The seat commits `reveal` (test/round.js commit). Returns whether the commit closed the commit phase.
    function _commit(Round memory r, uint256 slot, uint256[] memory reveal) internal returns (bool closed) {
        Slot storage s = slots[r.aggId][slot];
        require(s.hasCommitReq, "no commit request for this slot");
        s.reveal = reveal;
        s.salt = (uint256(1) << 127) | (slot + 1);   // a full 128-bit salt: the top bit set
        uint256[] memory word = new uint256[](1);
        word[0] = uint256(keccak256(abi.encode(r.aggId, address(arbs[s.arb].op), reveal, s.salt)));
        vm.recordLogs();
        _fulfil(s.commitReq, arbs[s.arb].node, word, "");
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].emitter != address(agg)) continue;
            if (logs[i].topics[0] == COMMIT_RECEIVED) s.committed = true;
            if (logs[i].topics[0] == COMMIT_WINDOW_CLOSED) closed = true;
        }
        if (closed) r.closing = true;
    }

    /// After T+, anyone closes the commit window (records C).
    function _closeCommits(Round memory r) internal {
        vm.warp(_now() + agg.tPlus() + 1);
        agg.closeCommits(r.aggId);
        r.closing = true;
    }

    /// Draw the promoted commits from block C+2 and collect the reveal requests.
    function _promote(Round memory r) internal {
        _nextBlocks(2);
        vm.recordLogs();
        agg.promote(r.aggId);
        _collect(r.aggId, vm.getRecordedLogs(), false);
        r.closing = false;
    }

    /// The promoted seat reveals what it committed, with a justification CID and its salt.
    function _reveal(Round memory r, uint256 slot) internal {
        Slot storage s = slots[r.aggId][slot];
        require(s.hasRevealReq, "slot not promoted");
        string memory cid = string.concat("QmJustification", vm.toString(slot), ":", _saltHex(s.salt));
        _fulfil(s.revealReq, arbs[s.arb].node, s.reveal, cid);
    }

    function _settle(Round memory r) internal {
        (,,,, uint40 timeout) = agg.getJury(r.aggId);
        vm.warp(_now() + uint256(timeout) + 1);
        agg.settle(r.aggId);
    }

    /// The promoted slots, in slot order.
    function _promoted(Round memory r) internal view returns (uint256[] memory out) {
        uint256 n;
        for (uint256 i = 0; i < r.K; i++) if (slots[r.aggId][i].hasRevealReq) n++;
        out = new uint256[](n);
        n = 0;
        for (uint256 i = 0; i < r.K; i++) if (slots[r.aggId][i].hasRevealReq) out[n++] = i;
    }

    /// A complete honest round: every seat commits (slot i commits _vec(600,000 + (i % 3) x 10,000)), every
    /// promoted seat reveals, and the round is settled after its timeout (test/round.js fullRound).
    function _fullRound() internal returns (Round memory r) {
        r = _request();
        for (uint256 i = 0; i < r.K; i++) _commit(r, i, _vec(600_000 + (i % 3) * 10_000));
        if (!r.closing) _closeCommits(r);
        _promote(r);
        uint256[] memory prom = _promoted(r);
        for (uint256 i = 0; i < prom.length; i++) _reveal(r, prom[i]);
        _settle(r);
    }

    // ------------------------------------------------------------------ plumbing

    /// Read the time with _now(), not block.timestamp: with viaIR the optimizer may read block.timestamp
    /// once in a function and reuse it after a vm.warp.
    function _now() internal view returns (uint256) {
        return vm.getBlockTimestamp();
    }

    /// Mine `n` blocks: each gets a hash, held by blockhash() and by the EIP-2935 history mock alike.
    function _nextBlocks(uint256 n) internal {
        for (uint256 i = 0; i < n; i++) {
            uint256 b = vm.getBlockNumber();
            bytes32 h = keccak256(abi.encode("block", b));
            vm.setBlockhash(b, h);
            history.set(b, h);
            vm.roll(b + 1);
            vm.warp(_now() + 2);
        }
    }

    /// OracleRequest events of the operators in `logs`, mapped to slots by requestRef's low byte.
    function _collect(bytes32 aggId, Vm.Log[] memory logs, bool commit) internal returns (uint256 count) {
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].topics[0] != ORACLE_REQUEST) continue;
            Req memory q;
            q.operator = logs[i].emitter;
            q.specId = logs[i].topics[1];
            (, q.requestId, q.payment, q.callbackAddr, q.callbackFunctionId, q.cancelExpiration,,) =
                abi.decode(logs[i].data, (address, bytes32, uint256, address, bytes4, uint256, uint256, bytes));
            uint256 slot = agg.requestRef(q.requestId) & 0xff;
            Slot storage s = slots[aggId][slot];
            s.arb = _arbByOpJob(q.operator, q.specId);
            if (commit) {
                s.commitReq = q;
                s.hasCommitReq = true;
            } else {
                s.revealReq = q;
                s.hasRevealReq = true;
            }
            count++;
        }
    }

    /// Fulfil a request through its operator, as the arbiter's node would.
    function _fulfil(Req memory q, address node, uint256[] memory response, string memory cid) internal {
        bytes memory data = abi.encode(q.requestId, response, cid);
        vm.prank(node);
        ITestOperator(q.operator).fulfillOracleRequest2{gas: 16_000_000}(
            q.requestId, q.payment, q.callbackAddr, q.callbackFunctionId, q.cancelExpiration, data
        );
    }

    /// The reveal's salt field: 32 lowercase hex digits (a 128-bit salt).
    function _saltHex(uint256 salt) internal pure returns (string memory) {
        bytes memory hexd = "0123456789abcdef";
        bytes memory out = new bytes(32);
        for (uint256 i = 0; i < 32; i++) out[31 - i] = hexd[(salt >> (4 * i)) & 0xf];
        return string(out);
    }
}
