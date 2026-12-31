# Fielding new contracts: runbook (draft)

**State: draft of 2026-12-28, written from the source on `beacon`. Not rehearsed.** The next testnet
redeployment is the rehearsal (TODO item 10): time each step in the tables at the end and record
what failed. Every step here comes from reading the contracts, the deploy scripts and the arbiter
installer; nothing in it has been run on a live network. Where a step was not checked, it says so.

Related: `MIGRATION.md` (what changed from v1 for nodes and consumers), the owner runbooks in
`docs/contracts/reputation-aggregator.md` (changing a limit, swapping the keeper under a live
aggregator), TODO items 8, 9, 12 and 17.

## What can be replaced, and what it costs

| Replaced | Arbiters must act | Stakes and reputation | Applications |
|---|---|---|---|
| The aggregator alone (case A) | no | stay | new `BountyEscrow` and `StakeAttestation`, since each fixes its aggregator for life (TODO item 9) |
| The keeper, with its beacon contract (case B) | yes: list the keeper on the operator, register, stake | **start empty** (owner, 2026-12-22) | as case A if the aggregator is new too |

Rules that hold in both cases:

- **No proxy.** Nothing is upgraded in place. A new contract is a new address.
- **A new keeper starts empty.** No registrations, scores, bans or offense counts are carried over,
  and no import power exists. Known cost: a ban does not outlive a keeper.
- **A keeper change that alters `selectArbiters`' return shape needs a new aggregator too.** An
  aggregator paired with a keeper of another shape cannot decode the selection, every `drawJury`
  reverts, and its rounds can only be cancelled to the pool (`MIGRATION.md`).
- **A new keeper needs a new `JuryBeacons`.** `JuryBeacons.keeper` is immutable and `setContracts`
  refuses a pair that does not match (`InvalidConfig()`).
- **Never re-run the deploy scripts to change a live deployment.** They keep a recorded deployment
  (`skipIfAlreadyDeployed`), refuse to re-wire an aggregator that has a keeper (`ALLOW_REWIRE=1`
  overrides, only where nothing is live), and apply the launch configuration once.
- **Old contracts keep working until they drain.** Open bounties and listings finish on the
  aggregator they started with. Stake attestation listings run in 30-day periods with fix windows
  up to 90 days, so the overlap is months, not days.

## Before either case

1. Tag the commit to deploy in all three repositories, and run the suites on it.
2. Check the code sizes (`./size-contracts.sh`) and that `VERDIKTA_VERSION` in
   `contracts/Version.sol` and the applications' `VERSION` constants name the release.
3. Check the deployer: `./check_deployer.sh` (balance, nonce, network).
4. Write down the current addresses and each contract's owner (`deployments/<network>/`,
   `scripts/whoami.js`), and read every setting the new contract must copy (the lists below).
5. Announce the date to arbiter operators at least one unbonding period ahead (2 days by default)
   when case B applies: a stake comes back only after `requestExit` and that period.

## Case A: a new aggregator, same keeper and beacon contract

Arbiters do nothing: the operator's gate asks each keeper it lists whether the requester is
approved (`isContractApproved`), and the keeper is the one they already list.

| # | Step | Who | Check |
|---|---|---|---|
| A1 | Deploy `AggregatorLib`, `ScoringLib` and `ReputationAggregator(link, 0)`. `deploy/01_aggregator.js` skips an aggregator already recorded for the network, so move the old record aside first (keep it: it is the only record of the old address) or deploy under another name. **Not checked: which of the two the scripts need.** | deployer | code at the address; `version()` |
| A2 | `aggregator.setContracts(keeper, beacons)` | aggregator owner | `keeper()`, `beacons()` |
| A3 | Copy the settings: `setLimits(maxJury, maxTimeout, tPlus)`, `setTPlusDivisor(divisor)`, `setParams(bonusFactor, settlePerRequest, dispatchGas, spread floor, maxOracleFee)`, `setRewards(drawFees, priority, promoteFees, revealWindow)`. `deploy/03_config.js` applies the launch values once per network and will not run again, so call the setters. | aggregator owner | read each back against the old aggregator |
| A4 | `keeper.setApproved(newAggregator, true)` | keeper owner | `approvedContracts(newAggregator)` |
| A5 | `beacons.setApproved(newAggregator, true)` | beacons owner | `approved(newAggregator)` |
| A6 | One paid round end to end on the new aggregator (`./single-query.sh`), at the smallest class | anyone | result returned; arbiters paid |
| A7 | Deploy the applications against the new aggregator (below) | deployer | each application's `aggregator()` / `verdikta()` |
| A8 | Verify sources, record addresses, publish (below) | deployer | |
| A9 | Drain, then retire the old aggregator (below) | owner | |

Until A9 both aggregators are approved on the keeper, and both report outcomes to it. Scores from
both count.

## Case B: a new keeper (with its beacon contract, and normally a new aggregator)

| # | Step | Who | Check |
|---|---|---|---|
| B1 | Deploy `ReputationKeeper(token)`. Its constructor creates its lens. | deployer | `lens()`, `version()` |
| B2 | Deploy `JuryBeacons(newKeeper)` | deployer | `keeper()` |
| B3 | Deploy the aggregator as in A1, if it is new | deployer | |
| B4 | Wire: `newKeeper.setApproved(aggregator, true)`; `newKeeper.setRoles(newBeacons, 2)` (select only); `newBeacons.setApproved(aggregator, true)`; `aggregator.setContracts(newKeeper, newBeacons)`. A first deployment on a network does B1 to B4 with `./deploy.sh`. | owners | each read back |
| B5 | Copy the keeper's settings: `setPoints`, `setTiming(lock, decay, callDeadline, unbonding)`, `setMaxRound(round)` (unbonding must cover one day plus it; the aggregator's `maxTimeout` + 30 s + `revealWindow` must fit in it, so set it before A3), `setPenalties`, `setEvictAfter`, `setSelection(shortlist, maxScan, liveRandom)`, `setStakeRequirement`. Copy the beacon contract's `setParams(polled, quorum, timeout)`. Then A3 for the aggregator. | owners | read each back |
| B6 | Node software first: every arbiter runs a release that speaks the new contracts' formats **before** it registers (`installer/bin/upgrade-arbiter.sh`). A node on older software commits answers that can never be revealed, and is charged for them. | each operator | the installer's doctor |
| B7 | Each operator owner lists the keeper: `operator.addReputationKeeper(newKeeper)`. The register script does it when the registering wallet owns the operator. Without it the operator refuses every request. | each operator | |
| B8 | Each arbiter registers: `register-oracle.sh` (`registerArbiter(operator, jobId, fee, classes, chainHead)`, the stake pulled from the caller, one stake per job id), which records the registration and creates the health jobs. | each operator | `getArbiter(key)`; a health call answered |
| B9 | Wait for enough arbiters in every class the applications offer: at least the largest jury of each class, and the keeper's `shortlistSize` for a full shortlist. Send `sendHealthCalls` and count the answers. | keeper owner | per-class counts |
| B10 | One paid round end to end, at the smallest class and at the largest that has enough arbiters | anyone | |
| B11 | Applications, records, publishing, drain: A7 to A9 | | |

**Swapping the keeper under a live aggregator** is a different procedure: only when every round in
flight is settled, by the five steps in `docs/contracts/reputation-aggregator.md` ("Changing the
keeper or the beacon contract"). Prefer case B with a new aggregator: nothing in flight is touched.

### The overlap: one node cannot serve two keepers today

**Found 2026-12-28 by reading the installer; not tested.** During the drain, arbiters must answer
rounds and health calls on the old keeper while they serve the new one. The installer does not
support that for the same operator and job id:

- `health-chains/registrations.json` names one keeper. Registering with another starts the record
  over (`register-oracle-cl.js`, `recordRegistrations`: "another keeper: start over"), and
  `apply-health-jobs.sh` makes the node's health jobs match that record.
- An arbiter's key is `keyOf(operator, jobId)`, the same on both keepers, and the hash chain is one
  file per key. Registering on the new keeper retires the file the old keeper's head is on.

So an arbiter that registers on the new keeper stops answering the old keeper's health calls, is
frozen there, and is skipped by its draws. Until that is changed, the choices are:

1. **A second job id** (or a second operator) for the new keeper, so the keys differ. Needs a
   second stake for the overlap, and a check that the health record can hold both. **Not checked.**
2. **A hard switch:** every arbiter moves on one date, and rounds still open on the old keeper
   fail for want of jurors. Their prepay goes back by the failed-round rules; open bounties and
   listings on the old contracts can no longer be judged.
3. **Change the installer** to keep a record and a chain per keeper (work for the arbiter
   repository; then TODO item 8's stake hand-over removes the second stake).

Decide this before the first mainnet fielding. For the testnet rehearsal, option 2 is acceptable.

## Applications

`BountyEscrow.aggregator` and `StakeAttestation.verdikta` are immutable. Until TODO item 9 is built,
a new aggregator means new application contracts and a site that shows both for the drain.

| # | Step | Check |
|---|---|---|
| P1 | Bounty: `npm run deploy:sepolia` or `deploy:base` in `example-bounty-program/onchain` with the new aggregator address | `aggregator()`, the lens answers `version()` |
| P2 | Stake attestation: `npm run deploy:base-sepolia` or `deploy:base` in `stake-attestation/onchain` | `node scripts/verify-deployment.js --deployment <record>` exits 0 |
| P3 | Regenerate and commit the ABI copies: `node scripts/build-merged-abi.js`, the skill's `sync_contract_assets.js`, `npm run abi` in stake attestation's `server` and `tool` | each `--check` or test passes |
| P4 | Point the servers, clients, skills and tool at the new addresses; keep the old ones readable for the drain | each site's status page names the new contract |
| P5 | TODO item 17: the preset figures, the fallbacks for the earlier contract generation, the arbiter's fallbacks | the suites |

## Records and publishing (TODO item 12)

For every contract deployed: verify the source (`./verify.sh`, and Sourcify), pin the build's
metadata JSON, and commit the address, the runtime code hash and the metadata CID. Ship the
addresses in `@verdikta/common`. An address with its metadata pinned is enough to recover the full
ABI without any website.

`scripts/deployment-record.js` does the record, for this folder and for both applications
(`--project` names the hardhat project). It sends no transaction and needs no key:

```
# this folder: every contract in deployments/<network>, plus the keeper's lens (keeper.lens())
node scripts/deployment-record.js record --rpc <url> --deployments deployments/base_sepolia \
     --contract ReputationKeeperLens=<lens> --out records/base_sepolia [--pin <kubo api url>]

# an application: name each contract and its address
node scripts/deployment-record.js record --rpc <url> --project <applications>/example-bounty-program/onchain \
     --contract BountyEscrow=<address> --contract BountyEscrowLens=<lens> --out <folder>

node scripts/deployment-record.js check --rpc <url> --record records/base_sepolia/record.json
node scripts/deployment-record.js abi --rpc <url> --address <address> --gateway <ipfs gateway>
```

`record` refuses a contract whose code does not end with the CID of a build it was given, so a
record is made only from the checkout that was deployed. Commit the `--out` folder
(`record.json` and each `<Name>.metadata.json`), then copy the addresses to the bounty skill's
`deployments.json`, `onchain/abi/README.md` and the stake attestation tool's default. `--pin`
takes kubo's HTTP API (`/api/v0/add`); a token, if the node needs one, is read from
`IPFS_PIN_TOKEN`. Tested on a local chain and a stand-in IPFS node, and read-only against the
Base Sepolia deployment of 2026; **not yet used with a real pin service.**

## Drain and retire

1. Stop new work on the old contracts: the sites create bounties and listings on the new ones only.
   Nothing on chain stops a direct caller from using the old ones while they are approved.
2. List what is still open: bounties not closed, listings not closed, rounds in flight
   (`RequestAIEvaluation` events less those at phase 7 or higher in `getRoundInfo`).
3. Wait for them to end. Anyone may settle a round past its deadline (`settle(aggId)`), close a
   failed round, and recover unspent prepay; the keepers' command lines do it without the sites
   (`chain-keeper.js`, `verdikta-attest keep`).
4. When no round is in flight: `keeper.setApproved(oldAggregator, false)` and
   `beacons.setApproved(oldAggregator, false)`. In case B, arbiters then `requestExit` on the old
   keeper and `completeExit` after the unbonding period, and operators may drop the old keeper
   from their lists.
5. Credits stay claimable: `withdrawEth` on an aggregator works after it is retired. Pausing
   stops new requests only (`whenNotPaused` is on the request function alone), so the old
   aggregator may be paused once nothing new should start: rounds in flight, settles and
   withdrawals go on.

## If something fails

- **Before applications point at the new contracts:** stop. Nothing depends on them; the old set
  is untouched. Fix, and deploy again under new addresses.
- **After:** the old contracts are still approved and working until step 4 of the drain, so the
  sites can be pointed back. Bounties and listings already created on the new contracts stay
  there and must be finished or closed there.
- `aggregator.pause()` stops new requests on one aggregator and nothing else. Use it on a new
  aggregator that misbehaves.

## Rehearsal record

Fill in at the next testnet redeployment.

| Step | Started (UTC) | Took | Transactions | Gas | What failed or surprised |
|---|---|---|---|---|---|
| | | | | | |

Questions the rehearsal must answer:

- A1: do the deploy scripts take a second aggregator on a network that has one recorded?
- B6 to B8: how long from the announcement until enough arbiters are registered in every class?
- The overlap: what happens on the old keeper when an arbiter registers on the new one with the
  same job id (expected from the code: frozen there)?
- Does a stake attestation listing opened before the switch finish its round after it?
