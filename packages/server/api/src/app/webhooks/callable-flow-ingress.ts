import {
    Flow,
    FlowActionType,
    flowStructureUtil,
    FlowTrigger,
    FlowTriggerType,
    FlowVersion,
    FlowVersionId,
    FlowVersionState,
    isFlowRunStateTerminal,
    isNil,
    PrincipalType,
    PropertyExecutionType,
    tryCatch,
    tryCatchSync,
} from '@aiqadam/shared'
import { FastifyBaseLogger } from 'fastify'
import semver from 'semver'
import { lru } from 'tiny-lru'
import { z } from 'zod'
import { accessTokenManager } from '../authentication/lib/access-token-manager'
import { findParentRun } from '../flows/flow-run/flow-run-service'
import { buildWaitpointResumePath, waitpointService } from '../flows/flow-run/waitpoint/waitpoint-service'
import { flowVersionService } from '../flows/flow-version/flow-version.service'
import { domainHelper } from '../helper/domain-helper'
import { system } from '../helper/system/system'
import { AppSystemProp } from '../helper/system/system-props'
import { parseCallbackUrlProof } from './webhook-request-converter'

// Locked flow versions are never edited (a change creates a new draft), so an answer for one holds
// for as long as the process lives.
const LOCKED_VERSION_IS_CALLABLE = lru<boolean>(10_000)
const LOCKED_PARENT_CALL_STEPS = lru<ParentCallSteps>(10_000)
const LEGACY_PROOF_NOTED = lru<boolean>(10_000)

// The first `@aiqadam/qadam-subflows` release whose Call Flow steps send the parent run token.
const FIRST_SUBFLOWS_VERSION_WITH_PARENT_RUN_TOKEN = '0.5.0'

const CALLABLE_FLOW_QADAM_NAME = '@aiqadam/qadam-subflows'
const CALLABLE_FLOW_TRIGGER_NAME = 'callableFlow'
const CALL_FLOW_ACTION_NAME = 'callFlow'
const CALL_FLOW_FOR_EACH_ACTION_NAME = 'callFlowForEach'

const StaticCallFlowTarget = z.object({ externalId: z.string() })

// Stands for an input set by an expression, whose value is only known when the step runs.
const EXPRESSION = Symbol('expression')

/**
 * A `callableFlow` sub-flow is written to be called by its parent, and may trust its input for that
 * reason, but its trigger is a webhook trigger, so every public webhook route reaches it (ADR-0007,
 * #1067). Queue-mode Call Flow and Call Flow for Each are the only legitimate HTTP callers. From
 * `@aiqadam/qadam-subflows` 0.5.0 they send the calling engine's token, which proves the parent run.
 * Steps pin exact qadam versions, so a step pinned before that release can only be verified from
 * what it already sends (`ap-parent-run-id` and `body.callbackUrl`). The weakest case, a legacy
 * call that does not wait for the response, is refused unless the operator turns
 * `AP_CALLABLE_FLOW_LEGACY_FIRE_AND_FORGET_ENABLED` on.
 */
export const callableFlowIngress = (log: FastifyBaseLogger) => ({
    isCallableFlowTrigger,

    async isCallableFlowVersion({ flowVersionId, immutable }: IsCallableFlowVersionParams): Promise<boolean> {
        if (immutable) {
            const cached = LOCKED_VERSION_IS_CALLABLE.get(flowVersionId)
            if (!isNil(cached)) {
                return cached
            }
        }
        const flowVersion = await flowVersionService(log).getOne(flowVersionId)
        if (isNil(flowVersion)) {
            // Unreadable target: treat it as callable, so the caller has to prove itself.
            return true
        }
        const callable = isCallableFlowTrigger(flowVersion.trigger)
        if (immutable) {
            LOCKED_VERSION_IS_CALLABLE.set(flowVersionId, callable)
        }
        return callable
    },

    async verifyParentCall({ flow, productionAsyncRoute, rawPayload, body, parentRunId, parentRunToken }: VerifyParentCallParams): Promise<ParentCallVerdict> {
        if (!productionAsyncRoute) {
            return refused('route')
        }
        // Raw mode hands the sub-flow `body.body`, not `body`, so the proof below would be read from a
        // different value than the one the sub-flow acts on.
        if (rawPayload) {
            return refused('raw_payload')
        }
        if (isNil(body)) {
            return refused('body')
        }
        if (isNil(parentRunId)) {
            return refused('no_parent')
        }
        const proof = await resolveParentProof({ parentRunToken, parentRunId, projectId: flow.projectId, log })
        if (proof === 'refused') {
            return refused('parent_token_not_verified')
        }
        const parent = await findParentRun({ parentRunId, projectId: flow.projectId, log })
        if (isNil(parent) || isNil(parent.flowVersionId)) {
            return refused('parent_not_verified')
        }
        if (!isNil(parent.status) && isFlowRunStateTerminal({ status: parent.status, ignoreInternalError: false })) {
            return refused('parent_finished')
        }
        const parentSteps = await findParentCallSteps({ parentVersionId: parent.flowVersionId, flow, log })
        if (isNil(parentSteps)) {
            return refused('parent_not_verified')
        }
        const { parentFlowId, callSteps: allCallSteps } = parentSteps
        if (allCallSteps.length === 0) {
            return refused('parent_does_not_call')
        }
        // A step pinned to a release that sends the token always sends it, so a call without one
        // can only have come from a step pinned before it.
        const callSteps = proof === 'token' ? allCallSteps : allCallSteps.filter((step) => step.legacy)
        if (callSteps.length === 0) {
            return refused('parent_token_required')
        }
        const verdict = await verifyCallShape({ body, callSteps, proof, parentRunId, projectId: flow.projectId, log })
        const refusedBySwitch = !verdict.verified && verdict.reason === 'parent_token_required'
        if (proof === 'legacy' && (verdict.verified || refusedBySwitch)) {
            noteLegacyProof({ parentFlowId, parentVersionId: parent.flowVersionId, flowId: flow.id, refusedBySwitch, log })
        }
        return verdict
    },
})

async function verifyCallShape({ body, callSteps, proof, parentRunId, projectId, log }: VerifyCallShapeParams): Promise<ParentCallVerdict> {
    if (!Object.hasOwn(body, 'callbackUrl')) {
        // A call without a callbackUrl is accepted only from a parent whose step may really make one.
        // Without the token, nothing but the parent run id vouches for it, and that id is in every
        // resume URL the parent hands out (approval links included), so that case alone sits behind
        // the switch. A legacy call with a callbackUrl carries its own proof, checked below.
        if (proof === 'legacy' && !system.getBoolean(AppSystemProp.CALLABLE_FLOW_LEGACY_FIRE_AND_FORGET_ENABLED)) {
            return refused('parent_token_required')
        }
        return callSteps.some((step) => step.mayFireAndForget) ? { verified: true } : refused('parent_waits_for_response')
    }
    const callbackVerified = await isVerifiedCallback({
        callbackUrl: body.callbackUrl,
        parentRunId,
        projectId,
        callStepNames: callSteps.filter((step) => step.mayWait).map((step) => step.name),
        log,
    })
    return callbackVerified ? { verified: true } : refused('callback_not_verified')
}

/**
 * `token` when the request carries a token minted for the parent's own engine job (the parent run,
 * or a run that job started inline) in this project; `legacy` when it carries none; `refused` when
 * it carries one that does not verify, which never falls back to the legacy proof.
 */
async function resolveParentProof({ parentRunToken, parentRunId, projectId, log }: ResolveParentProofParams): Promise<'token' | 'legacy' | 'refused'> {
    if (isNil(parentRunToken)) {
        return 'legacy'
    }
    const { data: principal } = await tryCatch(() => accessTokenManager(log).verifyPrincipal(parentRunToken))
    if (isNil(principal) || principal.type !== PrincipalType.ENGINE || principal.projectId !== projectId) {
        return 'refused'
    }
    const owned = await waitpointService(log).isRunOwnedByCallerJob({ flowRunId: parentRunId, projectId, callerRunId: principal.id })
    return owned ? 'token' : 'refused'
}

// Once per parent version, target and outcome, so an operator can find the flows to re-publish
// on 0.5.0 (the ones the switch now refuses, and the ones that would break if it were turned back
// off), without a line for every call.
function noteLegacyProof({ parentFlowId, parentVersionId, flowId, refusedBySwitch, log }: NoteLegacyProofParams): void {
    const key = `${parentVersionId}:${flowId}:${refusedBySwitch}`
    if (LEGACY_PROOF_NOTED.has(key)) {
        return
    }
    LEGACY_PROOF_NOTED.set(key, true)
    if (refusedBySwitch) {
        log.warn({ parentFlowId, parentVersionId, flowId }, '[callableFlowIngress] Refused a call that does not wait for the response from a Call Flow step pinned before @aiqadam/qadam-subflows 0.5.0 (AP_CALLABLE_FLOW_LEGACY_FIRE_AND_FORGET_ENABLED is off); re-publish the parent on 0.5.0 or later')
        return
    }
    log.warn({ parentFlowId, parentVersionId, flowId }, '[callableFlowIngress] A Call Flow step pinned before @aiqadam/qadam-subflows 0.5.0 called a callable flow; re-publish the parent on 0.5.0 or later, so AP_CALLABLE_FLOW_LEGACY_FIRE_AND_FORGET_ENABLED can stay off')
}

function isCallableFlowTrigger(trigger: FlowTrigger): boolean {
    return trigger.type === FlowTriggerType.PIECE
        && trigger.settings.qadamName === CALLABLE_FLOW_QADAM_NAME
        && trigger.settings.triggerName === CALLABLE_FLOW_TRIGGER_NAME
}

/**
 * The parent version's steps that call `flow` over HTTP, read from the cache before the version is
 * loaded: Call Flow for Each sends one request per item, all naming the same parent version.
 */
async function findParentCallSteps({ parentVersionId, flow, log }: FindParentCallStepsParams): Promise<ParentCallSteps | undefined> {
    const cached = LOCKED_PARENT_CALL_STEPS.get(parentCallStepsCacheKey({ parentVersionId, flowId: flow.id }))
    if (!isNil(cached)) {
        return cached
    }
    const parentVersion = await flowVersionService(log).getOne(parentVersionId)
    if (isNil(parentVersion)) {
        return undefined
    }
    const found = { parentFlowId: parentVersion.flowId, callSteps: findStepsThatCallFlowOverHttp({ flowVersion: parentVersion, flow }) }
    // Only a locked version is cached: a draft can still change.
    if (parentVersion.state === FlowVersionState.LOCKED) {
        LOCKED_PARENT_CALL_STEPS.set(parentCallStepsCacheKey({ parentVersionId, flowId: flow.id }), found)
    }
    return found
}

function parentCallStepsCacheKey({ parentVersionId, flowId }: ParentCallStepsCacheKeyParams): string {
    return `${parentVersionId}:${flowId}`
}

function findStepsThatCallFlowOverHttp({ flowVersion, flow }: FindStepsThatCallFlowParams): CallStep[] {
    const callSteps = flowStructureUtil.getAllSteps(flowVersion.trigger).flatMap((step): CallStep[] => {
        // A skipped step does not run, so it calls nothing.
        if (step.type !== FlowActionType.PIECE || step.settings.qadamName !== CALLABLE_FLOW_QADAM_NAME || step.skip === true) {
            return []
        }
        const { input, propertySettings, actionName, qadamVersion } = step.settings
        const legacy = isLegacySubflowsVersion(qadamVersion)
        if (actionName !== CALL_FLOW_ACTION_NAME && actionName !== CALL_FLOW_FOR_EACH_ACTION_NAME) {
            return []
        }
        if (!targetsFlow({ target: readStaticValue({ input, propertySettings, key: 'flow' }), flow })) {
            return []
        }
        // Call Flow for Each hands every child its own slot URL, so it never calls without one.
        if (actionName === CALL_FLOW_FOR_EACH_ACTION_NAME) {
            return [{ name: step.name, mayFireAndForget: false, mayWait: true, legacy }]
        }
        // An Inline call runs in-process and never reaches a webhook route.
        if (readStaticValue({ input, propertySettings, key: 'executionMode' }) === 'inline') {
            return []
        }
        const waits = resolveWaitsForResponse(readStaticValue({ input, propertySettings, key: 'waitForResponse' }))
        return [{ name: step.name, mayFireAndForget: waits !== true, mayWait: waits !== false, legacy }]
    })
    return callSteps
}

/**
 * Whether a pin predates the token. A snapshot pin (`0.5.0-main.<n>`) counts as its release, since
 * snapshots are only built once the change is on `main`; a pin that is not a version at all is
 * treated as new, so it has to bring the token (fail closed).
 */
function isLegacySubflowsVersion(qadamVersion: string): boolean {
    const version = semver.coerce(qadamVersion)
    return !isNil(version) && semver.lt(version, FIRST_SUBFLOWS_VERSION_WITH_PARENT_RUN_TOKEN)
}

/**
 * `true` / `false` when the step is fixed to wait or not (the checkbox defaults to off); `undefined`
 * for a value set by an expression, or a fixed value that is not a boolean (which the engine either
 * rejects or coerces), since either could happen.
 */
function resolveWaitsForResponse(value: unknown): boolean | undefined {
    if (value === true) {
        return true
    }
    if (isNil(value) || value === false) {
        return false
    }
    return undefined
}

function targetsFlow({ target, flow }: TargetsFlowParams): boolean {
    // A target picked by an expression is only known at run time, so the version cannot rule it
    // out; any callable flow of the project may be the one it resolves to (ADR-0007).
    if (target === EXPRESSION) {
        return true
    }
    const staticTarget = StaticCallFlowTarget.safeParse(target)
    return staticTarget.success
        && (staticTarget.data.externalId === flow.externalId || staticTarget.data.externalId === flow.id)
}

function isDynamic({ propertySettings, key }: IsDynamicParams): boolean {
    return propertySettings[key]?.type === PropertyExecutionType.DYNAMIC
}

/** The value a step input is fixed to (`undefined` when absent), or `EXPRESSION`. */
function readStaticValue({ input, propertySettings, key }: ReadStaticValueParams): unknown {
    if (isDynamic({ propertySettings, key })) {
        return EXPRESSION
    }
    const value = input[key]
    return typeof value === 'string' && value.includes('{{') ? EXPRESSION : value
}

/**
 * `callbackUrl` is where the sub-flow's Return Response posts, and the waitpoint it names may be one
 * an outsider was handed on purpose (an approval link, a "wait for next webhook" resume URL). So it
 * must be a URL this server built for one of the parent's own Call Flow steps: the same address,
 * and a PENDING WEBHOOK waitpoint (or join slot) created by a step that calls this flow.
 */
async function isVerifiedCallback({ callbackUrl, parentRunId, projectId, callStepNames, log }: IsVerifiedCallbackParams): Promise<boolean> {
    if (typeof callbackUrl !== 'string') {
        return false
    }
    const parsed = parseCallbackUrlProof({ callbackUrl, parentRunId })
    if (isNil(parsed)) {
        return false
    }
    const { proof, url } = parsed
    // Call Flow's resume URLs carry no query or fragment, and the resume route reads query
    // parameters into the parent's resume payload, so a presented URL may not add any.
    if (url.search !== '' || url.hash !== '') {
        return false
    }
    if (!await isResumeUrlBuiltByThisServer({ url, parentRunId, waitpointId: proof.waitpointId, slotId: proof.slotId })) {
        return false
    }
    const verified = await waitpointService(log).findVerifiedParentJoinSlot({
        parentRunId,
        parentWaitpointId: proof.waitpointId,
        parentSlotId: proof.slotId,
        projectId,
    })
    if (!verified.waitpointProven) {
        return false
    }
    if (verified.isJoin ? !verified.slotProven : !isNil(proof.slotId)) {
        return false
    }
    // Call Flow for Each dispatches a slot once (`dispatchedSlots` leaves out a claimed slot, also on
    // a replay), so a second call with a claimed slot's URL comes from whoever read it, not the parent.
    if (verified.slotClaimed) {
        return false
    }
    return !isNil(verified.stepName) && callStepNames.includes(verified.stepName)
}

async function isResumeUrlBuiltByThisServer({ url, parentRunId, waitpointId, slotId }: IsResumeUrlBuiltByThisServerParams): Promise<boolean> {
    const path = buildWaitpointResumePath({ flowRunId: parentRunId, waitpointId, slotId })
    // Call Flow has used the internal address since #370 and the public one before it.
    const candidates = await Promise.all([
        domainHelper.getInternalApiUrl({ path }),
        domainHelper.getPublicApiUrl({ path }),
    ])
    const presented = `${url.origin}${url.pathname}`
    return candidates.some((candidate) => {
        const { data: candidateUrl } = tryCatchSync(() => new URL(candidate))
        return !isNil(candidateUrl) && `${candidateUrl.origin}${candidateUrl.pathname}` === presented
    })
}

function refused(reason: ParentCallRefusalReason): ParentCallVerdict {
    return { verified: false, reason }
}

type IsCallableFlowVersionParams = {
    flowVersionId: FlowVersionId
    immutable: boolean
}

type VerifyParentCallParams = {
    flow: Flow
    productionAsyncRoute: boolean
    rawPayload: boolean
    body: Record<string, unknown> | undefined
    parentRunId: string | undefined
    parentRunToken: string | undefined
}

type ParentCallRefusalReason =
    | 'route'
    | 'raw_payload'
    | 'body'
    | 'no_parent'
    | 'parent_token_not_verified'
    | 'parent_token_required'
    | 'parent_not_verified'
    | 'parent_finished'
    | 'parent_does_not_call'
    | 'parent_waits_for_response'
    | 'callback_not_verified'

export type ParentCallVerdict = { verified: true } | { verified: false, reason: ParentCallRefusalReason }

type FindParentCallStepsParams = {
    parentVersionId: FlowVersionId
    flow: Flow
    log: FastifyBaseLogger
}

type ParentCallSteps = {
    parentFlowId: string
    callSteps: CallStep[]
}

type ParentCallStepsCacheKeyParams = {
    parentVersionId: string
    flowId: string
}

type FindStepsThatCallFlowParams = {
    flowVersion: FlowVersion
    flow: Flow
}

type CallStep = {
    name: string
    mayFireAndForget: boolean
    mayWait: boolean
    legacy: boolean
}

type VerifyCallShapeParams = {
    body: Record<string, unknown>
    callSteps: CallStep[]
    proof: 'token' | 'legacy'
    parentRunId: string
    projectId: string
    log: FastifyBaseLogger
}

type ResolveParentProofParams = {
    parentRunToken: string | undefined
    parentRunId: string
    projectId: string
    log: FastifyBaseLogger
}

type NoteLegacyProofParams = {
    parentFlowId: string
    parentVersionId: string
    flowId: string
    refusedBySwitch: boolean
    log: FastifyBaseLogger
}

type TargetsFlowParams = {
    target: unknown
    flow: Flow
}

type ReadStaticValueParams = {
    input: Record<string, unknown>
    propertySettings: StepPropertySettings
    key: string
}

type IsDynamicParams = {
    propertySettings: StepPropertySettings
    key: string
}

type StepPropertySettings = Record<string, { type?: PropertyExecutionType } | undefined>

type IsVerifiedCallbackParams = {
    callbackUrl: unknown
    parentRunId: string
    projectId: string
    callStepNames: string[]
    log: FastifyBaseLogger
}

type IsResumeUrlBuiltByThisServerParams = {
    url: URL
    parentRunId: string
    waitpointId: string
    slotId: string | undefined
}
