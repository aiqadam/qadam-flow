import { z } from 'zod'
import { BaseModelSchema, Nullable } from '../../core/common/base-model'
import { ApId } from '../../core/common/id-generator'
import { ErrorCode } from '../../core/common/qadam-flow-error'
import { isNil, truncateString } from '../../core/common/utils/utils'
import { ExecutionState, RunInternalError } from './execution/execution-output'
import { FlowRunStatus } from './execution/flow-execution'

export const FAILED_STEP_MESSAGE_MAX_LENGTH = 700

export function truncateFailedStepMessage(
    failedStep: FailedStep | undefined,
): FailedStep | undefined {
    if (isNil(failedStep) || isNil(failedStep.message)) {
        return failedStep
    }
    const truncated = truncateString({
        value: failedStep.message,
        maxLength: FAILED_STEP_MESSAGE_MAX_LENGTH,
    })
    if (truncated === failedStep.message) {
        return failedStep
    }
    return { ...failedStep, message: truncated }
}

export const PARENT_RUN_ID_HEADER = 'ap-parent-run-id'
export const FAIL_PARENT_ON_FAILURE_HEADER = 'ap-fail-parent-on-failure'
export const RAW_PAYLOAD_HEADER = 'ap-raw-payload'
// The calling engine's own token, sent by a queue-mode `callFlow` / `callFlowForEach` so the server
// can prove which run is calling a `callableFlow` sub-flow (ADR-0007). The webhook converter strips
// it from every payload, so it never reaches a run's data.
export const PARENT_RUN_TOKEN_HEADER = 'ap-parent-run-token'
// The parent's own resolved run locale (see `EngineConstants#getRunLocale`), sent by a queue-mode
// `callFlow` submission so the child's locale chain has something to inherit from before falling
// back to its own project's `defaultLocale` — mirrors the inline-child path in
// `inline-flow-executor.ts`, which passes the same value in-process instead of over HTTP. Not
// itself security-sensitive (worst case it only shifts which locale a lookup prefers, inside the
// child's own project data), so unlike `parentRunId` it needs no re-verification downstream.
export const PARENT_RUN_LOCALE_HEADER = 'ap-parent-run-locale'

export type FlowRunId = ApId

export enum RunEnvironment {
    PRODUCTION = 'PRODUCTION',
    TESTING = 'TESTING',
}

// How this run was started — only meaningful for a subflow child (parentRunId
// set): QUEUE went through BullMQ + a new sandbox, INLINE ran synchronously in
// the parent's own engine process (see callFlow's `executionMode`). Absent for
// a normal top-level run, which isn't dispatched by a parent at all.
export const FlowRunDispatchMode = z.enum(['QUEUE', 'INLINE'])
export type FlowRunDispatchMode = z.infer<typeof FlowRunDispatchMode>

export enum FlowRetryStrategy {
    ON_LATEST_VERSION = 'ON_LATEST_VERSION',
    FROM_FAILED_STEP = 'FROM_FAILED_STEP',
}

export type FlowRetryPayload = {
    strategy: FlowRetryStrategy
}

export const FailedStep = z.object({
    name: z.string(),
    displayName: z.string(),
    message: z.string().optional(),
})
export type FailedStep = z.infer<typeof FailedStep>

export const FlowRun = z.object({
    ...BaseModelSchema,
    projectId: z.string(),
    flowId: z.string(),
    parentRunId: z.string().optional(),
    // The exact WEBHOOK waitpoint this child proved it descends from at ingress (#521 impact item
    // 3), persisted so a later failure can complete precisely that waitpoint — never whatever
    // waitpoint the parent happens to hold at that later moment, which a replay or an unrelated
    // retry could have changed underneath it. Absent on a run that never carried
    // `failParentOnFailure`, and on any run created before this field existed.
    parentWaitpointId: z.string().optional(),
    // The join slot (#374) this child answers when its parent waits on a join waitpoint. Written
    // once, at creation, after the same re-verification as `parentWaitpointId`.
    parentSlotId: z.string().optional(),
    // The parent's resolved run locale (see `EngineConstants#getRunLocale`), captured once at
    // creation from `PARENT_RUN_LOCALE_HEADER` (queued `callFlow`) so it survives a resume or a
    // retry — both re-dispatch this same run's job without re-deriving anything from the parent,
    // which may since have completed, been retried itself, or no longer exist. `Nullable`, not
    // just `.optional()`: the backing column is a nullable varchar, so an ordinary run (nothing
    // ever inherited) reads back `null` here, not `undefined` — `.optional()` alone rejected that
    // at response-serialization time for every run without an inherited locale.
    inheritedRunLocale: Nullable(z.string()),
    dispatchMode: FlowRunDispatchMode.optional(),
    failParentOnFailure: z.boolean(),
    triggeredBy: z.string().optional(),
    tags: z.array(z.string()).optional(),
    flowVersionId: z.string(),
    flowVersion: z.object({
        displayName: z.string().optional(),
    }).optional(),
    logsFileId: Nullable(z.string()),
    status: z.nativeEnum(FlowRunStatus),
    startTime: z.string().nullish(),
    finishTime: z.string().nullish(),
    // Derived, never persisted: the elapsed time between this row becoming eligible for dispatch
    // and the engine actually beginning execution (`startTime - created`, computed at read time in
    // flowRunService — see the comment there for the full definition and its two documented
    // exceptions: INLINE dispatch mode, and a FROM_FAILED_STEP retry).
    dispatchWaitMs: z.number().nullish(),
    environment: z.nativeEnum(RunEnvironment),
    // The steps data may be missing if the flow has not started yet,
    // or if the run is older than AP_EXECUTION_DATA_RETENTION_DAYS and its execution data has been purged.
    steps: Nullable(z.record(z.string(), z.unknown())),
    failedStep: FailedStep.optional(),
    stepNameToTest: z.string().optional(),
    archivedAt: Nullable(z.string()),
    stepsCount: z.number().optional(),
    // Populated only for platform admins on INTERNAL_ERROR runs; stripped from the response otherwise.
    internalError: RunInternalError.optional(),
})

export type FlowRun = z.infer<typeof FlowRun> & ExecutionState

export type FlowRunWithRetryError = FlowRun & {
    error?: { errorCode: ErrorCode, errorMessage: string }
}
