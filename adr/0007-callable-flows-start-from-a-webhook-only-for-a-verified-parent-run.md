---
status: accepted            # proposed | accepted | rejected | superseded | deprecated
date: 2026-12-08            # date of the decision; the draft date while proposed
deciders: [binalirustamov]  # GitHub handles of the maintainers who decided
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
- On the production async route `/:flowId`, it starts only for a verified parent run. All of these
  must hold:
  - the request is not in raw-payload mode, and its body is a JSON object: that object is exactly
    what the trigger hands the sub-flow, so the proof is read from the value the sub-flow acts on;
  - the `ap-parent-run-id` header names a run in the flow's own project that is not in a terminal
    state, and whose flow version the server knows;
  - **the parent is proven.** From `@aiqadam/qadam-subflows` 0.5.0, Call Flow and Call Flow for Each
    send the calling engine's own token in `ap-parent-run-token`. The server verifies it: an engine
    token of this project, minted for the parent run's own job (or for the job that started the
    parent inline). A token that does not verify is refused, never retried as a call without one. A
    call without a token can only come from a step pinned before 0.5.0 (the *legacy* proof): it is
    matched only against such steps. Its weakest case, a call with no `callbackUrl`, is refused
    unless the operator sets `AP_CALLABLE_FLOW_LEGACY_FIRE_AND_FORGET_ENABLED=true` (default
    `false`); a legacy call with a `callbackUrl` keeps the callback proof below either way;
  - that flow version contains a Call Flow or Call Flow for Each step that targets this flow, or whose
    target is an expression, and that is neither skipped nor fixed to Inline mode;
  - when the body has no `callbackUrl` key, one of those steps may really make a call that does not
    wait: a Call Flow step whose `waitForResponse` is off or set by an expression;
  - when the body has a `callbackUrl` key, its value is the resume URL this server built, with no
    query or fragment, for a PENDING WEBHOOK waitpoint (or a PENDING join slot no child has claimed
    yet) of that parent created by one of those steps that may wait. Any other value, `null` included, is refused rather than read as a
    fire-and-forget call.
- The token header is stripped from every webhook payload, whatever the target flow's trigger, so it
  never reaches a run's data.
- The check runs in `webhookService.handleWebhook` before anything else happens for the request (the
  handshake, body conversion and file storage, sample data), and reads the trigger of the flow version
  that would actually run. It applies to every caller of `handleWebhook`, not only the HTTP routes:
  an in-process caller that hands a payload to a `callableFlow` flow is refused too.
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
  (`tables/record/record.service.ts:684`) and long polling
  (`trigger/long-polling/long-polling-host.ts:557`). None of them needs to start a `callableFlow` flow,
  but not all of them check the target's trigger type first, so the check belongs in `handleWebhook`
  itself rather than in the controller.
- **App-event routing** (`trigger/app-event-routing/app-event-routing.module.ts`) queues webhook jobs
  without `handleWebhook`, but only for flows that registered an app-event listener when enabled.
  `callableFlow`'s `onEnable` registers none, so that path cannot reach a sub-flow.

Flows pin an exact `@aiqadam/qadam-subflows` version. A fix that needs a new release to send
something new does nothing for flows already published, and it breaks them if the server starts to
require it. PR #532 hit exactly this in its first round, a dedicated header (code-quality: DO NOT
MERGE), and moved to a proof built from the `callbackUrl` every release already sends. So a new proof
can only be required of steps pinned to a release that sends it. The server can tell which those are:
the parent's flow version records each step's `qadamVersion`, and on `0.x` a pin never moves to
another minor by itself (`.agents/rules/versioning.md`, the caret-range promise), so a step pinned
before 0.5.0 never runs 0.5.0 code and a step pinned to 0.5.0 or later always does.

Every engine job already carries a token the server signed: `accessTokenManager.generateEngineToken`
names the job's own id, which for an EXECUTE_FLOW job is its top-level run id
(`workers/job-queue/job-broker.ts`), and qadams already receive it as `context.server.token`. The
waitpoint API already relies on that binding to decide whether an engine may act on a run
(`assertCallerOwnsRun` in `flows/flow-run/waitpoint/waitpoint-service.ts`).

## Options considered

### Option F — The engine token for new releases, the legacy proof for steps pinned before them (chosen)

The rules in the Decision: Option A for the steps that can send nothing more, and a run-bound proof
for every step pinned from 0.5.0. The weak half of Option A (calls that do not wait) is off by
default, behind a switch an operator may turn on while re-publishing such steps.

- **The token proves the exact parent.** It is signed by the server, names the job's run, and is
  scoped to the project. A forged `ap-parent-run-id` or a run id read from an approval link proves
  nothing without the token of that run's own job.
- **No new secret, no engine change.** The token already exists and already reaches every qadam; the
  subflows release only adds a header to the request it already sends to this server's own API.
- **Secure by default, with one break that is cheap to fix.** Inline calls and waiting queue calls
  keep working on any pin. A queue call pinned before 0.5.0 that does not wait stops until its parent
  is re-published on 0.5.0, which ships in the same release. The server logs a warning once per
  parent version and target, both for such a call it refused and for a legacy call it accepted, which
  is how an operator finds what to re-publish. The switch exists for an operator who cannot
  re-publish at once; turning it on is their decision to keep the gap open for that time.
- **The switch covers only what is weak.** A legacy waiting call is bound to a waitpoint that only
  the parent's own call step created, and whose URL only the child it called receives; it needs no
  switch, so the default breaks nothing for a parent that waits.

### Option A — Verify the parent from signals pinned releases already send (kept, for legacy steps only)

Each signal is already on the wire for every published release, so no deployed flow has to change:

- `ap-parent-run-id`. Its project check already exists (`findParentRun`,
  `flows/flow-run/flow-run-service.ts:121`). It covers a parent row that has not been flushed yet
  through `pending_run_owner` (#509).
- `callbackUrl`. #532 already proves it against a PENDING WEBHOOK waitpoint or join slot
  (`waitpointService.findVerifiedParentJoinSlot`). That proof alone is not enough here: a parent can
  hold other PENDING WEBHOOK waitpoints whose resume URLs are handed to people on purpose, such as an
  approval link. So the waitpoint must also have been created by a step that calls this flow (its
  `stepName`), and the URL must be the one the server builds for it (its internal or public API
  address, compared on origin and path), not a look-alike on another host. It may not add a query or
  fragment either, because the resume route reads query parameters into the parent's resume payload.
- The parent's flow version. It is the one record that says which sub-flows this run may call, and
  how: a step fixed to wait always sends a `callbackUrl`, Call Flow for Each always sends a slot URL,
  and a step fixed to Inline mode never calls over HTTP. A call without a `callbackUrl` carries no
  proof but the parent run id, which is in every resume URL the parent hands out (approval links
  included), so it is accepted only from a parent with a step that may make such a call. A
  static target (`{ externalId }`) must name this flow by its `externalId` or its id. A target set by
  an expression cannot be resolved before the step runs, so it matches any callable flow of the
  project; that is part of what remains (Consequences).

Requiring that the parent is not in a terminal state stops a run id that leaked long ago from working
forever.

### Option B — Require a new signed header from every caller

This is what the issue body first proposed. Required of every step, it breaks every deployed
Queue-mode parent: already-published steps never send it, the child's `404` makes the parent's Call
Flow step throw, and every such parent run fails until its flow is re-published. It is the PR #532
round-1 failure again. Option F keeps its idea (a server-signed proof, here the existing engine
token rather than a new secret) and requires it only of steps pinned to a release that sends it.

### Option C — Move Queue mode to an authenticated internal route (engine → worker → API)

Call Flow would dispatch through a new run context hook, like Inline mode's `callFlowInline`, and the
worker would vouch for the parent from its own job context. It proves the same thing as the token,
but needs a new framework hook, engine, worker and API RPCs, and a framework release qadams must
detect, for no stronger guarantee. The public route would still have to serve legacy steps. It lost
to Option F on cost; it remains possible later if the webhook route itself is to be retired for
sub-flows.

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
- **A refusal looks like a disabled flow.** It gets `404`, so it does not reveal whether the flow is a
  callable one that refused or one that is switched off. (A flow id that does not exist still gets
  `410`, as before; this change does not alter that.)
- **Breaking for anyone who called a sub-flow over HTTP on purpose**, from outside or from an HTTP
  step. That is an operator-visible change: it needs an entry in
  `docs/install/configuration/breaking-changes.mdx` and the platform-level changeset that goes with
  it (`.agents/rules/versioning.md`). The way out is a Webhook-trigger flow in front of the sub-flow,
  which makes the public entry point explicit.
- **Breaking for a queue-mode Call Flow step pinned before 0.5.0 that does not wait for the
  response.** Its flow must be re-published on subflows 0.5.0 or later, or the operator turns the
  switch on until it is. The same breaking-changes entry says so.
- **A few more reads, for `callableFlow` flows only.** The parent row (or its `pending_run_owner`
  entry), the parent's flow version, and the waitpoint when there is a `callbackUrl`. Other flows pay
  one trigger-type check, cached per locked version, since a locked version is never edited.
- **`pending_run_owner` gains the parent's `flowVersionId`.** An entry written by a server older than
  this change has no version to check, so a call from that parent is refused until its row is flushed
  (the window #509 describes, normally well under a second, at most `FLOW_TIMEOUT_SECONDS`).
- **What remains if an operator turns the switch on.** For a parent whose Call Flow step is pinned before
  0.5.0 and may call the sub-flow without waiting (its `waitForResponse` off or set by an expression,
  its target this flow or an expression), the id of an unfinished run of that parent is enough to
  start the sub-flow fire-and-forget with any payload, though not to read its result or redirect it.
  Run ids are not published, but they are not secrets either: they appear in run links and in resume
  URLs, and "not finished" has no time limit (a parent waiting on an approval stays PAUSED with no
  cap). Re-publishing such parents on 0.5.0 and turning the switch back off removes it. With the
  switch off, the default, what is left is what a project member or an engine of the project can already do: a qadam running in a
  parent's own job holds that job's token, and a legacy waiting call's callback URL is held by the
  child run it was sent to, whose trigger output project members can read.
- **The token travels only to this server's own API** (`context.server.apiUrl`), in a header that the
  converter removes from every payload and the request logger redacts. Subflows 0.5.0 declares
  `minimumSupportedRelease` 2.0.0, the platform release with this check, so no server that would
  keep the header receives it.
- **All API replicas must share the JWT secret** (they already must, to accept each other's engine
  tokens) **and the same `AP_INTERNAL_URL` / `AP_FRONTEND_URL`**, since a legacy `callbackUrl` is
  compared with the address the receiving replica builds.
- **The check must survive status lag.** Run status reaches the table through the runs-metadata queue
  (#509). A retry sets the row back to `QUEUED`
  synchronously before it is queued, and `PAUSED` is not terminal, so a parent that is retrying or
  resuming is not refused. The lag also runs the other way: a parent that has just finished still
  counts as unfinished until its final status lands, and a parent known only from its
  `pending_run_owner` entry counts as unfinished until its row is written (at most
  `FLOW_TIMEOUT_SECONDS`). Both are short and fall within "What remains".

## Evidence

- The webhook routes, the trigger strategy and both Call Flow transports, cited by `path:line` above at
  `51bb340b9b`.
- PR #532 (closes #521): the `callbackUrl` proof, `findParentRun` and the round-1 verdict against a new
  header.
- The inline path's own checks, cited above. They show what "a verified caller" already means for
  Inline mode.

## Follow-ups

- Implementation, with integration tests: each refused route, raw-payload and multipart requests, a
  waiting Queue call on the internal and the public address, a waitpoint made by another step, a
  `callbackUrl` on another host or with a malformed value, a fire-and-forget Queue call with a static
  and a dynamic target, a paused parent, a parent in another project, in a terminal state or whose
  version does not call the flow, a call without `callbackUrl` from a step that waits, runs inline or
  is a Call Flow for Each, a waitpoint or slot of another run, a resume URL with a query or fragment
  added, and an in-process caller. It references this ADR and merges only
  after it is accepted.
- In the same change: integration tests for a valid token, a token of another run or project or of
  another principal type, a malformed token without fallback, a token of the job that started the
  parent inline, a call without the token to a 0.5.0 step, a claimed slot, and the switch.
- A follow-up change in the 2.0.0 release (ADR-0001 gate 7 keeps a floor at or below the platform
  version, so it merges once the platform version is 2.0.0): `@aiqadam/qadam-subflows` 0.5.0 sends
  the token, with `minimumSupportedRelease` 2.0.0. It must ship in the same release, because with
  the switch off by default a legacy step that does not wait has no other way back.
- A later platform major removes the legacy proof and the switch.
