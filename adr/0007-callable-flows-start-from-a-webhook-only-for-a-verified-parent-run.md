---
status: proposed            # proposed | accepted | rejected | superseded | deprecated
date: 2026-11-26            # date of the decision; the draft date while proposed
deciders: []                # GitHub handles of the maintainers who decided
issue: "#1067"              # where the discussion happened
supersedes: null            # "NNNN" (or ["NNNN", "NNNN"]) if this replaces earlier ADRs
superseded-by: null         # set when a later ADR replaces this one
---

# 0007. A callable flow starts from a webhook only for a verified parent run

## Decision

A flow whose trigger is `callableFlow` (`@aiqadam/qadam-subflows`) no longer starts for any HTTP caller
that knows its flow id:

- It is refused on `/:flowId/sync`, `/:flowId/draft`, `/:flowId/draft/sync` and `/:flowId/test`. No
  published Call Flow release uses those routes.
- On the production async route `/:flowId`, it starts only for a parent run the server can verify
  from signals that every published Call Flow release already sends:
  - the `ap-parent-run-id` header names a run in the flow's own project that is not in a terminal
    state;
  - and either the body's `callbackUrl` verifies as that parent's PENDING WEBHOOK waitpoint (or join
    slot), as #532 already checks;
  - or, when the body has no `callbackUrl` (a fire-and-forget call), the parent's flow version contains
    a Call Flow or Call Flow for Each step that targets this flow.
- A refused request gets the same answer as a disabled flow: `404`, and no run is created.

Inline mode is unchanged.

## Context

A `callableFlow` trigger is declared `TriggerStrategy.WEBHOOK`
(`packages/qadams/core/subflows/src/lib/triggers/callable-flow.ts:60` at `51bb340b9b`). So once its
flow is enabled, every webhook route in `packages/server/api/src/app/webhooks/webhook-controller.ts`
serves it (routes at `:42`, `:85`, `:128`, `:148`, `:165`). All of them are
`securityAccess.public()` (`:187`), and the flow id is the only secret. `/sync` returns the flow's
response to the caller.

A sub-flow is written to be called by its parent, and it may trust its input for that reason: the
parent has already authenticated the request, checked a signature, or checked permissions. A direct
call skips all of that. There is a second effect: `callable-flow.ts:79-80` stores the body's
`callbackUrl`, and `respond` (`actions/respond.ts:58-65`) posts the sub-flow's result to it. So a
direct caller also chooses where that result goes.

The route is public because one legitimate caller needs it. Queue mode of Call Flow POSTs to
`${apiUrl}v1/webhooks/<flowId>` (`actions/call-flow.ts:158`), and so does Call Flow for Each
(`actions/call-flow-for-each.ts:111`). Both send:

- the `ap-parent-run-id` header (`call-flow.ts:161`, `call-flow-for-each.ts:134`);
- `body: { data, callbackUrl }`, where `callbackUrl` is a waitpoint or join-slot URL when the parent
  waits for the answer, and is absent otherwise (`call-flow.ts:135-147`).

Since `Init` they have used only the async route, never `/sync`, the draft routes or `/test`
(`git log -p --follow` on `call-flow.ts`).

The other callers do not go through HTTP:

- **Inline mode** (`context.run.callFlowInline` → `packages/server/api/src/app/workers/rpc/inline-flow-run.service.ts:28-52`) already requires:
  - the same project as the caller, and the same platform;
  - an enabled flow;
  - a `callableFlow` trigger.
- **`webhookService.handleWebhook` called in-process** by MCP (`mcp/mcp-server-builder.ts:144`), Tables
  (`tables/record/record.service.ts:684`) and long polling (`trigger/long-polling/long-polling-host.ts:557`).
  Each targets its own trigger type, not `callableFlow`.

Flows pin an exact `@aiqadam/qadam-subflows` version. A fix that needs a new release to send
something new does nothing for flows already published, and it breaks them if the server starts to
require it. PR #532 hit exactly this in its first round, a dedicated header (code-quality: DO NOT
MERGE), and moved to a proof built from the `callbackUrl` every release already sends. This decision
follows the same rule.

## Options considered

### Option A — Verify the parent from signals pinned releases already send (chosen)

The rules in the Decision. Each signal is already on the wire for every published release, so no
deployed flow has to change:

- `ap-parent-run-id`. Its project check already exists (`findParentRun`,
  `flows/flow-run/flow-run-service.ts:121`). It covers a parent row that has not been flushed yet
  through `pending_run_owner` (#509).
- `callbackUrl`. #532 already proves it against a PENDING WEBHOOK waitpoint or join slot
  (`waitpointService.findVerifiedParentJoinSlot`).
- The parent's flow version. It is the one record that says which sub-flows this run may call.

Requiring that the parent is not in a terminal state stops a run id that leaked long ago (for example
from an old resume link) from working forever.

### Option B — A new header that Call Flow signs with a server secret

This is what the issue body first proposed. It lost for two reasons:

- already-published Queue-mode Call Flow steps never send the header, so requiring it breaks every
  deployed Queue-mode parent;
- a parent that waits would stay PAUSED with no timeout, because a WEBHOOK waitpoint has no
  `AP_PAUSED_FLOW_TIMEOUT_DAYS` cap.

It is the PR #532 round-1 failure again.

### Option C — Refuse `callableFlow` on every webhook route, and move Queue mode to an authenticated internal route

This is the clean end state. It lost as the fix today for the same reason as Option B: pinned
releases keep calling the public route. It stays as a follow-up: once a subflows release dispatches
over an authenticated path, the legacy acceptance in Option A can be removed in a platform major.

### Option D — A shared secret the flow author configures on each sub-flow

The default would stay open. Every author would have to know about the gap and close it by hand, in
every sub-flow, and keep the secret out of logs. It lost because it is not secure by default.

### Option E — Accept the route only when the request comes in through the internal address

There is no reliable signal. `apiUrl` can be the same address as `publicUrl` (single-container
installs), and a reverse proxy can rewrite `Host`. A check built on it would be both bypassable and
breakable.

## Consequences

- **Fewer ways in.** A direct HTTP caller can no longer start a sub-flow, read its `/sync` response, or
  set where `respond` posts its result.
- **Same answer as today for unknown cases.** A refused request looks like a disabled flow (`404`), so
  it does not reveal whether the id exists.
- **Breaking for anyone who called a sub-flow over HTTP on purpose**, from outside or from an HTTP
  step. That is an operator-visible change: it needs an entry in
  `docs/install/configuration/breaking-changes.mdx` and the platform-level changeset that goes with
  it (`.agents/rules/versioning.md`). The way out is a Webhook-trigger flow in front of the sub-flow,
  which makes the public entry point explicit.
- **One more read on the async route, for `callableFlow` flows only.** The parent row, or the
  `pending_run_owner` entry, plus the parent's flow version when there is no `callbackUrl`. Other
  flows pay one trigger-type check.
- **`pending_run_owner` gains the parent's `flowVersionId`.** A parent whose entry was written by a
  server older than this change has no version to check. In that case a fire-and-forget call is
  refused, for at most `FLOW_TIMEOUT_SECONDS` after the deploy. A waiting call is unaffected, because
  its `callbackUrl` proof does not need the version.
- **What remains.** The capability left over is a parent run id that is still active. Whoever holds the
  id of an active run of a flow that calls a sub-flow can start that sub-flow fire-and-forget with any
  payload, but cannot read the result. Option C removes this.
- **The check must survive status lag.** Run status reaches the table through the runs-metadata queue
  (#509), so the "not terminal" check must not refuse a parent that is running a retry or has just
  resumed. The implementation's integration tests cover a retried parent and a resumed parent.

## Evidence

- The webhook routes, the trigger strategy and both Call Flow transports, cited by `path:line` above at
  `51bb340b9b`.
- PR #532 (closes #521): the `callbackUrl` proof, `findParentRun` and the round-1 verdict against a new
  header.
- The inline path's own checks, cited above. They show what "a verified caller" already means for
  Inline mode.

## Follow-ups

- Implementation, with integration tests: each refused route, a waiting Queue call, a fire-and-forget
  Queue call, Call Flow for Each, a retried and a resumed parent, and a parent in another project or
  in a terminal state. It references this ADR and merges only after it is accepted.
- A subflows release that dispatches Queue mode over an authenticated internal path (Option C), then
  removal of the legacy acceptance in a later platform major.
