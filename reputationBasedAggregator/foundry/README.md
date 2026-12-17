# The Foundry build of the aggregator v2 contracts

The v2 contracts in `reputationBasedAggregator/contracts/` also build with Foundry, so that this repository can
be listed on Verdikta Verifiers (verifiers.verdikta.org): a stake listing is Foundry only, and the listing
builder and the arbiters' code runner run plain `forge build` and `forge test` from the repository's root.
Hardhat stays the build that tests and deploys; nothing of Hardhat's changes, and neither Hardhat nor its tests
read a file under `foundry/`.

```bash
forge build && forge test     # at the repository root; forge v1.8.5 is the release the listings' image pins
```

## What is here

- **`/foundry.toml`** (the repository's root) is this build's and nothing else's: its sources are
  `reputationBasedAggregator/contracts`, and its tests, libraries, output and cache are under this folder (`out/`
  and `cache/` are git-ignored). The settings are Hardhat's (`hardhat.config.js`): solc 0.8.30, optimizer on with
  20 runs, viaIR, EVM `cancun`. The vendored files are found through one include path and no remapping (forge keeps
  remappings in its cache as absolute paths, so with one a claim's build in another folder would compile everything
  again). No FFI, no RPC endpoint, one file permission (reading `lib/`, for the hash test). `contracts/test/TemplateCheck.sol`
  is skipped: it imports Chainlink's client library, which this build does not vendor, and no Foundry test uses it.
- **`lib/`**: the dependencies, byte for byte from their releases. `vendored.json` records each file's SHA-256 and
  where it came from: for `@openzeppelin/contracts/`, the npm tarball of `@openzeppelin/contracts` 5.6.1 that
  `package-lock.json` locks (the 10 files the contracts' imports reach; `LICENSE` is the repository's at `v5.6.1`,
  since the tarball ships none); for `forge-std/`, the git tag `v1.17.0`.
- **`test/base/AggregatorBase.sol`**: the base for tests and proofs of concept (below), and `test/base/interfaces/`.
- **`test/`**: the baseline suite: the deployment's wiring and defaults, registration, a Small round from request to
  settlement, a round closed after T+, a round that fails for too few commits, a round with the beacon stage, and
  the vendored files' hashes. It is the baseline a proof is added to, not a second copy of the Hardhat suite.
- **`ci/`**: the checks CI runs (`.github/workflows/aggregator-foundry.yml`), and `ci/probe/ProofProbe.t.sol`, the
  shape of a proof. **`listing/code_review.json`**: the draft a listing of this repository is made from.
- **`/.verdikta/stake-control.json`** (the repository's root): the project's proof for Verdikta Verifiers. It names
  the one wallet that may list this repository; a listing from any other wallet is not counted by the site.

## Tests reach the contracts through interfaces and artifacts

**No file under `foundry/test/` imports a path under `contracts/`.** A test file that imports a contract's source
makes forge compile that contract again whenever the file is new, and a claim's test file always is. So the base
deploys every contract from the artifacts the first build made (forge-std's `deployCode`; forge links
`AggregatorLib` and `ScoringLib` into the aggregator itself) and calls it through an interface in
`test/base/interfaces/`. `node reputationBasedAggregator/foundry/ci/interfaces.js --write` writes the interfaces
from the ABIs with `cast interface` (struct libraries renamed `AggregatorTypes`, `KeeperTypes`, `KeeperLensTypes`);
without `--write` it checks that each compiled interface's ABI equals its contract's. The keeper's interface holds
ReputationKeeper's ABI plus ReputationKeeperLens's views, which the keeper serves at its own address.

Measured with forge v1.8.5 on a laptop: the first build 5.9 s; the built tree moved to another folder, nothing
compiled again (0.04 s); a new test file that inherits the base, 1.5 s; the suite in under 0.1 s. A claim's build
is far inside the listing's limit even when it carries a fix to `ReputationAggregator.sol`, which compiles in a few
seconds here.

`forge test` prints `error: file ... not found` for imports found through the include path. It is forge's source
analysis, not the compiler: the build is solc's and succeeds, and every test runs. The Foundry build of the
stake-attestation contracts in verdikta-applications prints the same.

## The base

`setUp()` deploys what `test/helpers.js` `deployCore()` deploys: `MockLinkToken`, `TestToken` (the stake token),
`ReputationKeeper` (which makes its lens), `ReputationAggregator`, `JuryBeacons`, and wires them as `deploy/` does
(the keeper approves the aggregator, gives the beacons `ROLE_SELECT`, the beacons approve the aggregator,
`setContracts`). It installs `MockHistory` at the EIP-2935 address, since forge's EVM has no history contract.
The test contract is every contract's owner, as the deployer is in Hardhat's tests. `requester` holds 100 ETH.

The helpers port the Hardhat round driver (`test/round.js`) with its values (`STAKE` 100 tokens, `FEE` 1e13,
`MAX_FEE` 8e13, `BASE_COST` 8e9, class 1, Small = K 6, M 5, N 4, P 3, 900 s):

- `_registerArbiters(n)`: each arbiter has its own `TestOperator` (a distinct payee), node address and hash chain;
  every operator gates requests on `keeper.isContractApproved`, as ArbiterOperator does;
- `_requestOnly(withBeacons, minFee, jury)`, `_beaconStage(r)`, `_draw(r)` (mines to B+2, draws, answers every
  pending health call), `_request()` (a Small round, drawn);
- `_commit(r, slot, vector)` (returns whether it closed the window), `_closeCommits(r)` (after T+),
  `_promote(r)` (mines to C+2), `_reveal(r, slot)`, `_settle(r)` (after the timeout), `_fullRound()`;
- `_nextBlocks(n)` mines blocks with hashes that `blockhash` and the history mock both return; `_now()` reads the
  time (with viaIR the optimizer may reuse `block.timestamp` across a `vm.warp`).

## A proof of concept

A proof is a new test file under `reputationBasedAggregator/foundry/test/` that inherits the base and asserts the
property the bug breaks, so it **fails while the bug is there**. `ci/probe/ProofProbe.t.sol` has the shape of one
(CI copies it to `test/poc/`, builds it alone in a moved tree with no network, and runs it). A proof that needs an
actor of its own (a reverting payee, a malicious operator or beacon contract) declares it in its own file. It must
not change a file outside `foundry/test/` (the listing's protected paths: `foundry.toml`, `foundry/lib/**`,
`foundry/test/base/**`, `.github/**`, `.verdikta/**`). Owner-only calls are trusted by the listing's rules: a proof
that needs the owner to act against the protocol is not a finding.

## What CI holds

| Check | What fails it |
|---|---|
| `forge build` and `forge test` at the root, before any `npm ci` | the committed files alone do not build, or a test fails |
| `ci/claim-build.sh`, in a network namespace with no interface | the built tree, moved to another folder, compiles again; the probe's build takes more than 30 s; the probe or the suite fails (three runs, the runner's fuzz seed) |
| `ci/check-vendored.js --upstream`, `--installed` | a vendored file is not its recorded bytes, or not its source's (the locked npm tarball by integrity, or the git tag's commit), or not the file Hardhat reads from `node_modules`; a file is vendored but not listed |
| `ci/compare-bytecode.js` | Hardhat's and forge's runtime code differ for any of the seven contracts or the test contracts, outside immutables, library links and the metadata trailer; forge compiled with other settings |
| `ci/interfaces.js` | an interface's ABI differs from its contract's |
| the import check | a Foundry test or the probe imports a path under `contracts/` |
| the listing draft's step | the draft's `baseCommit` is not a full commit id and an ancestor of the head, or the build's files differ between the two |

**To update a vendored file** (an OpenZeppelin release in `package-lock.json`), replace it with its upstream's
bytes, record its SHA-256 and source in `vendored.json`, then run `npm ci && npx hardhat compile` here and, at the
root, `forge build`, `node reputationBasedAggregator/foundry/ci/check-vendored.js --installed --upstream`,
`forge test` and `node reputationBasedAggregator/foundry/ci/compare-bytecode.js`.

## The listing's fields

`listing/code_review.json` is the draft of a repository listing of this repository, made through the site by the
wallet `.verdikta/stake-control.json` names:

- `commands`: `framework` `forge`; `setup` and `build` `forge build`; `test` `forge test`; `testFiles`
  `forge test --match-path $FILES`; `testIds` `forge test --match-test $TEST_IDS`. `setup` runs only while the
  listing's image is built, with network: its `forge build` installs solc 0.8.30 and leaves `out/` and `cache/` in
  the image.
- `paths.tests`: `reputationBasedAggregator/foundry/test/**`. A proof adds files there only.
- `paths.protected`: as above.
- `stake.scope`: `reputationBasedAggregator/contracts/**` without `contracts/test/**`: the seven v2 contracts.

The draft's `baseCommit` must stay an ancestor of the head with the same build files, so a pull request that
carries it is merged with a merge commit (after a squash the commit is on no branch of the target). The listed
commit must be on one of this repository's own branches or tags when it is listed and for as long as the
listing runs: a tag at it is the safe way.
