# Architecture Decision Records

An ADR records one architectural decision: what was decided, why, what was rejected, and what it
costs. It is the place a decision lives once it is made — not the issue thread where it was argued,
and not the PR that implemented it. Issue threads get long, get corrected, and get read from the
top; an ADR is the short, current answer.

## When an ADR is required

Write one when a change meets **any** of these:

- **It changes a contract other code or other people build against** — the engine ↔ qadam
  contract (`context`, framework/common API), the public REST/MCP surface, the shape of stored
  flows, or the published package layout.
- **It changes how something is versioned, distributed, installed or upgraded** — qadams, images,
  registries, migrations that rewrite stored flows.
- **It adds a runtime dependency on something outside the instance** — a registry, a CDN, a hosted
  service — or removes one. Qadam Flow is self-hosted; every such dependency is a decision about
  someone else's network.
- **It is expensive or impossible to reverse** — anything published, anything that rewrites user
  data, anything self-hosted operators must act on during an upgrade.
- **It picks between options that reasonable people disagree on**, and the losing options will be
  proposed again unless the reason they lost is written down.

Not required: bug fixes, refactors inside one module, and features that follow an existing ADR.
Rule of thumb — if a future contributor would need to know *why* before changing it, it is an ADR.

Some `.agents/features/*.md` files carry an "Architecture Decisions" section written before this
directory existed. They stay as module documentation. When one of those decisions is revisited,
the new decision is an ADR, and the feature doc links to it.

## Files

- `adr/NNNN-kebab-case-title.md` — four digits, sequential, never reused, never renumbered once
  merged. Next number: one above the highest file on `main`. If another PR merges that number
  first, renumber yours on rebase.
- Start from [`TEMPLATE.md`](./TEMPLATE.md). Keep its frontmatter and section order.
- Supporting material — prototype scripts, measurements, session records, diagrams — lives under
  `adr/assets/<descriptive-name>/` (or a single file in `adr/assets/`) and is linked from the ADRs
  that rely on it. Name it after what it is, not after one ADR, since several may cite it.
- One decision per file. A decision with independent parts that could be accepted or rejected
  separately is two ADRs.
- **Number order is dependency order.** An ADR that relies on others says so under its title
  (`Builds on: ADR-NNNN`) and references only lower numbers; the one relied on is numbered, read
  and accepted first. Renumber to keep this true only before an ADR is merged; once merged its
  number is fixed, even while it is still `proposed`.
- English, like the rest of the repo.

## Status lifecycle

```
proposed ──► accepted ──► superseded (by NNNN)
    │             └─────► deprecated
    └──────► rejected
```

| Status | Meaning |
| --- | --- |
| `proposed` | Written, under discussion. Not binding. |
| `accepted` | Decided. Binding on new code until superseded. |
| `rejected` | Considered and declined. Kept so the option is not re-proposed without new evidence. |
| `superseded` | Replaced by a later ADR named in `superseded-by`. |
| `deprecated` | No longer applies and nothing replaces it (the subsystem is gone). |

## Process

1. **Discuss in an issue first.** Exploration, measurements and dead ends belong in the issue.
2. **Open a PR that adds the ADR with `status: proposed`**, linked from that issue. The PR carries
   only the ADR (and this index); implementation goes in separate PRs. It may be merged while still
   `proposed`, so the draft is on `main` to read and link — a proposed ADR binds nothing.
3. **Decide.** Maintainers decide — at an architecture session or in the PR review. Record who
   decided in `deciders`.
4. **Flip to `accepted`** (or `rejected`) — in the same PR if it is still open, otherwise in a PR that
   changes only the status, `deciders`, `date` and the index — and comment on the issue with a link
   to the ADR.
5. **Implementation tickets and PRs reference the ADR** as `ADR-NNNN` with a link. Implementation
   may be prototyped while the ADR is `proposed`, but it merges only after the ADR is `accepted`.

## Rules that keep ADRs useful

- **An accepted ADR is immutable.** Only `status`, `superseded-by` and broken links may change.
  Changing the decision means writing a new ADR with `supersedes: "NNNN"` (a list such as
  `["0003", "0005"]` when one decision replaces several). Reopening a `rejected` or `deprecated`
  ADR names it in `supersedes` too, but that one keeps its status. The old one flips to
  `superseded` (with `superseded-by`) in the PR that accepts the new one — not while it is still
  `proposed`.
- **Evidence over assertion.** Numbers say how they were measured; claims about code cite
  `path:line` at a commit; claims about history cite the issue, PR or run. An ADR that will be
  read in a year must not depend on what everyone remembers today.
- **Rejected options are mandatory.** Each one says why it lost. That section is what stops the
  same debate from restarting.
- **Consequences include the costs.** What gets harder, what new obligations appear (API
  stability, migrations, docs), and what is now irreversible.
- **Agents propose, maintainers decide.** An agent may draft an ADR and open the PR. It sets
  `accepted` or `rejected` only after a maintainer has decided and told it to, and records them in
  `deciders`.

## Index

One row per ADR, in number order: ``| [`0001`](0001-title.md) | Title | `accepted` |``.
`npm run check-agent-docs` fails when a file is missing from this table, a row has no file, a
row shows a status other than the file's, a file name or status is invalid, a decided ADR has no
`deciders`, a row is duplicated or the placeholder row outlives the first ADR, or supersession is
not recorded on both sides (`superseded-by` on the old ADR, `supersedes` on the new one) or loops.
Immutability of accepted ADRs is checked in review.

| ADR | Title | Status |
| --- | --- | --- |
| [`0001`](0001-everything-versioned-follows-semver-declared-with-changesets.md) | Everything versioned in the repo follows semver, declared with changesets and enforced in CI | `accepted` |
| [`0002`](0002-two-framework-majors-supported-for-at-least-12-months.md) | The platform supports two framework majors for at least 12 months, enforced by a CI gate | `accepted` |
| [`0003`](0003-official-qadams-run-from-a-versioned-local-store.md) | Official qadams run from a versioned local store, on libraries the platform provides | `accepted` |
| [`0004`](0004-main-builds-give-changed-packages-their-own-prerelease-versions.md) | Builds from `main` give changed packages their own prerelease versions; qadam snapshots stay in the instance store and are never published | `accepted` |
| [`0005`](0005-store-trusts-npm-signature-not-release-age.md) | The versioned store trusts the npm signature over an exact pin, not release age; versions resolve from the catalogue or the store | `accepted` |
| [`0006`](0006-framework-owns-opaque-tool-and-language-model-types.md) | `qadams-framework` owns opaque `Tool`/`LanguageModel` placeholder types instead of re-exporting `ai`'s | `proposed` |
| [`0007`](0007-callable-flows-start-from-a-webhook-only-for-a-verified-parent-run.md) | A callable flow starts from a webhook only for a verified parent run | `accepted` |
| [`0008`](0008-a-compatibility-floor-may-name-a-snapshot-of-the-next-release.md) | A compatibility floor may name a snapshot of the next release | `accepted` |
