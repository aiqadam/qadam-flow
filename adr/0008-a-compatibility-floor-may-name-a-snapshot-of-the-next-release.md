---
status: accepted            # proposed | accepted | rejected | superseded | deprecated
date: 2026-12-08            # date of the decision; the draft date while proposed
deciders: [binalirustamov]  # GitHub handles of the maintainers who decided
issue: "#1067"              # where the discussion happened
supersedes: null            # "NNNN" (or ["NNNN", "NNNN"]) if this replaces earlier ADRs
superseded-by: null         # set when a later ADR replaces this one
---

# 0008. A compatibility floor may name a snapshot of the next release

Builds on: ADR-0001 (gate 7), ADR-0004 (`<next>-main.<n>` snapshots), ADR-0007 (the change that
needs it first).

## Decision

A qadam's `minimumSupportedRelease` may be a snapshot `<next>-main.<n>` of the platform release the
tree ships in, not only a release `x.y.z`. Gate 7 accepts such a floor when `<next>` is the version
`tools/ci/compute-main-version.mjs` derives from the pending changesets; a snapshot of any other
release still fails it. The framework keeps such a floor as declared instead of replacing it with
its own floor. The server's ordering is unchanged: strict semver, so `2.0.0-main.2629` is met by
build 2629 and later of `main`, by `2.0.0` and later, and by nothing older.

## Context

ADR-0007 needs `@aiqadam/qadam-subflows` 0.5.0 (it sends the parent run token) to run only on a
platform that verifies and strips that header (#1071), so 0.5.0 declares a floor. With releases
only, the floor is `2.0.0`, and that blocks it twice before 2.0.0 is cut:

- gate 7 compares the floor with the root `package.json`, the last release (`1.1.0`), so #1072
  cannot merge (`tools/ci/check-compat-floors.mjs`);
- the server compares strictly (#850, `qadam-cache-utils.ts` `isSupportedRelease`), and a build of
  `main` reports `2.0.0-main.<n>`, below `2.0.0`, so even a merged 0.5.0 is hidden on the QA image.

A snapshot floor would have been worse than either: the framework's constructor
(`packages/qadams/framework/src/lib/qadam.ts`) accepted only `x.y.z` and silently replaced anything
else with its own floor `0.82.0`, so a `2.0.0-main.2629` floor would have offered 0.5.0 to `1.1.0`,
a server that neither strips the header from the webhook payload nor redacts it in its logs. That replacement is the security-relevant part of
this change.

The first build of `main` with #1071 is `2.0.0-main.2629` (image `645fd34`, the QA instance on
2026-12-08). Builds of `main` have reported `2.0.0-main.<n>` since 2026-10-09, when the first major
changeset landed, so `2.0.0-0` or any lower snapshot would also admit builds without the check.

## Options considered

### Option A — a floor may name a snapshot of the next release (chosen)

The floor names the exact build that has what the qadam needs. It works on `main` builds from that
build on and on every release from `<next>` on, and on nothing older. Gate 7 still guarantees the
qadam is visible in the release it ships in, because `<next>` is above every `<next>-main.<n>`.

### Option B — cut the `2.0.0` release first

No rule changes, but the release would be cut to unblock one qadam while the v2.0.0 milestone still
has open issues, and every future qadam that needs an unreleased platform change would wait for a
release the same way.

### Option C — let a `<next>-main.<n>` build meet a `<next>` floor (#850 reopened)

The server would treat every snapshot of `<next>` as `<next>`. Since 2026-10-09 every `main` build is
a `2.0.0-main.<n>`, so builds from before #1071 would accept 0.5.0. A floor cannot then say which
build it needs.

## Consequences

- A qadam can ship a dependency on an unreleased platform change and run on QA at once. Its floor
  names a build number; once `<next>` is released the floor can stay (the release meets it) or be
  raised to `<next>` in a later change.
- `<n>` is `github.run_number` of the CI workflow (ADR-0004), so a floor is only as meaningful as
  that counter. Renaming the workflow restarts it; a floor written before a restart would then be
  met late, never early, because semver still orders by `<next>` first.
- Gate 7 reads the pending changesets when a snapshot floor exists, and fails UNKNOWN if it cannot
  compute `<next>`.
- The framework accepts the same two forms as `qadamVersionParser` in `shared` (#850); any other
  prerelease, range or text still falls back to the framework's floor.

## Evidence

- `tools/ci/test-compat-floors-check.sh`: a snapshot floor of a pending major and of the next patch
  pass; a snapshot of a further release, of a minor while a major is pending, a release floor above
  the last release and a non-snapshot prerelease fail; a snapshot floor with no readable release plan
  is UNKNOWN.
- `packages/qadams/framework/test/qadam-floor.test.ts`: a snapshot floor is kept; a snapshot below
  the framework's floor, a non-snapshot prerelease, a range and text fall back to it.

## Follow-ups

- #1072: `@aiqadam/qadam-subflows` 0.5.0 declares `2.0.0-main.2629` instead of `2.0.0`.
