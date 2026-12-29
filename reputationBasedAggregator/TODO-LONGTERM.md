# Long-term TODO

Work that is not planned for the next release. `TODO.md` holds the next release. Nothing here
changes the v2 contracts unless an item says so.

---

## 1. A class of arbiters that read the chain (site-free mutual wagers)

Added 2026-12-29. A plan from reading the code; nothing is designed in detail, built or tested.

**Why.** A mutual wager's jury reads the bounty site. For a first bettor's bounty (an offer,
"Counter bounty: REQUIRED") the rubric sends the evaluator to
`<site>/api/jobs/N/onchain-status` and `<site>/api/jobs/N?includeRubric=true` at claim time
(`applications/example-bounty-program/shared/mutualWager.js`, criteria `counter_bounty` and
`counter_bounty_terms`). With the site away such a claim cannot be judged. Only an answering
bounty, whose terms name its counter by number, is judged without the site. The site is
therefore a single point of failure for wagers, and no change to the scripts removes it
(`TODO.md` item 13, direct mode).

**The idea.** A class whose arbiters can read a contract and follow what it names on IPFS, and
a wager template version whose counter-bounty checks say "read bounty N on this escrow on this
chain" where they now name the site's pages.

**No contract change.** A class is a number: arbiters register under it with the keeper and a
bounty asks for it. The escrow knows nothing about wagers; a wager is a convention in the
description and the rubric, which are on IPFS. Wagers that exist keep their rubric; only new
ones would use the new class and template. Arbiters without the change serve every other
class as before.

**What the arbiter does today** (surveyed 2026-12-29, not every path read):

| Part | Chain | IPFS |
|---|---|---|
| Chainlink node | takes jobs, sends commits and reveals | no |
| External adapter | no connection (the chain library only encodes and hashes) | fetches the evaluation package and the submission by the CIDs in the request |
| AI node | no | no |

A model's web access is the provider's, not the arbiter's: pages are fetched on the provider's
servers, by GET, and only from the sites the requester's text links to
(`arbiter/ai-node/src/lib/llm/web-access.ts`). A model can make no RPC call and open no ZIP.

**Changes to the arbiter** (external adapter and AI node; the Chainlink node is untouched):

1. A read-only chain connection in the adapter: an RPC setting per chain.
2. A way for a request to ask for chain evidence, declared in the evaluation package: the
   chain, the contract, the view.
3. The bounty number N comes from the submission, and nothing else does. The chain, the
   contract and the view come from the requester's package, or a claimant could point the
   arbiter at a contract of their own.
4. Following the counter's package: read its evaluation CID from the chain, fetch and unpack
   it as the adapter already does for the job's own.
5. A third evidence label in the prompt, beside the requester's and the submitted: a chain
   record, to be trusted over values copied into a submission.
6. Time and size budgets for the extra reads. A read that fails fails the check, as an
   unreachable page must, or taking a provider down becomes a way to win.
7. A health check for chain reads, so an arbiter learns that it cannot serve the class before
   it is scored down.

**Changes elsewhere.**

- A wager template version with the chain and the escrow address fixed in the terms at
  creation, and the creation checks for the new lines.
- A class map entry, and enough arbiters registered in the class to fill a jury.
- Creating a wager with the site away is separate: the port of the site's creation check to
  the skill's direct mode (`TODO.md` item 13). The package reading and comparing code would
  be shared with the arbiter's.

**To decide then.**

- Who compares. The adapter attaches the counter's record and the model compares, or the
  adapter compares exactly in code. Code is more reliable (models are poor at word-for-word
  comparison of long text) but puts wager logic in the arbiter; a general declaration of the
  form "these two values must be equal" might avoid that.
- Which block. Arbiters that read at different moments can see a bounty open or closed.
  Pinning the read to the round's block gives every juror the same state.

**Limits.**

- Class membership is a promise, not a proof: nothing on chain shows that an arbiter in the
  class can read the chain. One that cannot gives outlier answers and loses score, as in every
  class.
- Each arbiter depends on its own RPC provider: a dependency, but not a shared one.

**Considered and set aside, 2026-12-29.**

- A fallback address in the terms (the site, then one or more mirrors that build the same
  record from the chain and IPFS, run by someone else). Works with today's arbiters and is a
  smaller change, but removes the single point of failure only if someone else runs a mirror.
- Rebuilding the site's creation check in the skill for answering bounties only. It leaves a
  first bettor's bounty bound to the site at claim time.
