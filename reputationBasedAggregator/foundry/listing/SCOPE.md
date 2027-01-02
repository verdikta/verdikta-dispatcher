# Verifiers listing of the aggregator v2 contracts: scope and requirements

This file is the listing's requirements document: the arbiters' jurors read it beside the source when they judge a
claim, and hunters read it before they write a proof. It states what the contracts must guarantee, what is trusted,
and what is out of scope. The listing's known issues are listed on the listing itself.

## What is listed

The seven contracts in `reputationBasedAggregator/contracts/` at the listed commit: `ReputationAggregator`,
`ReputationKeeper`, `ReputationKeeperLens`, `KeeperState`, `JuryBeacons`, `ScoringLib` and `AggregatorLib`. The files
under `contracts/test/` (`TestOperator`, the mocks) are test stand-ins and not listed. The contracts are not audited
and not deployed to mainnet. A proof is a Foundry test under `reputationBasedAggregator/foundry/test/` that inherits
`test/base/AggregatorBase.sol` (see `reputationBasedAggregator/foundry/README.md`) and fails while the bug is there.

## What the contracts must guarantee

1. **Solvency.** A round never credits more than it received: the base fees, bonuses, draw and promote rewards,
   beacon pay, commit payments and the requester's refund of one round together never exceed the ETH that round
   escrowed. The aggregator always holds at least the sum of what it owes (`ethOwed`, the arbiter pool included), and
   every owed amount can be withdrawn by its payee (`withdrawEth`, `withdrawEthFor`).
2. **Every round ends.** Whatever arbiters, beacons or callers do, every round reaches a final phase (finalized,
   settled, failed or cancelled) through calls anyone may make (`drawJury`, `closeCommits`, `promote`, `settle`,
   `cancelUnsealed`, `sealSeed`), and a finalized round's result is read from the aggregator's own storage
   (`getResult`, `getEvaluation`, `getOutcomeScores`, `getRoundInfo`) without any external call.
3. **Draws cannot be chosen.** A jury is drawn from the keeper's state as of the request block with a seed from
   `blockhash(B+1)` (and, with the beacon flag, the beacons' reveals); the promotion is drawn with a seed from
   `blockhash(C+1)`. No requester, arbiter, beacon or caller can pick who is drawn or promoted, beyond the
   withholding the design documents (a party that withholds can at most end a round with no result, or choose among
   the outcomes its own withholding leaves).
4. **Commit and reveal bind.** A seat's reveal counts only if it matches that seat's commit,
   `keccak256(abi.encode(aggId, operator, response, salt))`, the seat was promoted, and it arrives through the seat's
   own operator request; one commit and one counted reveal per seat. Nothing an arbiter sees before it commits lets it
   learn another seat's answer.
5. **The result is the rule's.** `ScoringLib`'s finalization computes the cluster and the mean from the counted
   reveals exactly as documented (normalization, the 1-D cluster for one-number answers, the nearest-neighbour rule
   for longer vectors); no reveal outside the cluster moves the aggregate, and malformed reveals are refused as
   documented, never counted.
6. **Payees and stake.** A seat's fees go only to the payee its arbiter has in the keeper, refunds only to the
   requester or as the rules say (never-promoted rounds to committers, forfeits to the arbiter pool). An arbiter's
   stake leaves the keeper only to the owner of its operator contract, through `completeExit` after `requestExit`
   and the unbonding period, or through a burn the rules allow (burns are off by default). Scores and freezes change only through an approved aggregator's
   `applyOutcomes`, the health-call rules, and the documented decay, blocks and bans.
7. **Access.** Settings, approvals, roles, pausing and `setContracts` are the owner's only; the keeper's write paths
   for rounds take only approved aggregators (and the beacon contract its select role); `ReputationKeeperLens` and
   every view cannot write state (the keeper serves the lens in a static frame).

## Trusted, and out of scope

- **The owner is trusted.** A finding that needs the owner to call an owner-only function (any setting, `setContracts`,
  approvals, roles, limits, fees, `pause`) with harmful values, or to swap in a harmful keeper, beacon contract or
  token, is out of scope. So are the settings' default values as such: a value is a finding only where a
  guarantee above breaks with the defaults the contracts ship with.
- **Other contracts and systems:** the deployed `ArbiterOperator`, Chainlink nodes and their jobs, the LINK and VDKA
  tokens, the consumers of the aggregator (BountyEscrow, StakeAttestation), the arbiter node's software and AI
  models, and the scripts and deploy files in this repository.
- **The chain:** attacks that need control of Base's sequencer, a reorganization deeper than the chain's finality,
  or a broken EIP-2935 history contract. A block producer's ordering of transactions within the documented rules is
  not a finding by itself.
- **Parameter tuning:** the reputation point values, spread cutoffs, class presets and timing defaults are
  calibration, not bugs, unless one breaks a guarantee above.
- **Gas optimizations, style and informational notes.**

## Severity

The listing uses the Immunefi v2.3 classification. For these contracts that means, in short:

- **CRITICAL:** theft of escrowed ETH, owed ETH or arbiter stake; permanent freezing of any of them; a round whose
  result an attacker sets or forges; insolvency of the aggregator (owing more than it holds).
- **HIGH:** temporary freezing of funds or stake; a round that can be kept from ever ending; a draw or promotion an
  attacker can choose beyond the documented withholding; payments sent to the wrong party.
- **MEDIUM:** griefing that makes rounds fail or stall for others at little cost to the attacker; wrong accounting
  or scores without loss of funds; a guarantee above broken without lasting harm.
- **LOW:** a contract that fails to deliver what it documents with no loss of value and no stalled round.

## Known issues

The listing's known issues (settled DUPLICATE, bond returned, no award) are the open decisions and planned changes
the repository already documents in `reputationBasedAggregator/TODO.md`: bonus capture by a mimic cartel, the
abstain dodge, unpenalized beacon withholding when the beacon stage misses its quorum, a Small round waiting for all
six commits or T+, one T+ for every request whatever its timeout, and a bonus sized for the old jury.
