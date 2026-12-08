import { CreateWaitpointRequest, CreateWaitpointResponse, ErrorCode, isNil, JoinFailurePolicy, JoinWaitpointConfig, PauseType, QadamFlowError } from '@aiqadam/shared'
import { FastifyPluginAsyncZod } from 'fastify-type-provider-zod'
import { StatusCodes } from 'http-status-codes'
import { securityAccess } from '../../../core/security/authorization/fastify-security'
import { domainHelper } from '../../../helper/domain-helper'
import { system } from '../../../helper/system/system'
import { AppSystemProp } from '../../../helper/system/system-props'
import { buildWaitpointResumePath, waitpointService } from './waitpoint-service'
import { WaitpointSlotStatus, WaitpointStatus } from './waitpoint-types'

export const waitpointController: FastifyPluginAsyncZod = async (app) => {
    app.post('/', CreateWaitpointParams, async (request, reply) => {
        const { flowRunId, projectId, stepName, type, version, resumeDateTime, responseToSend, workerHandlerId, httpRequestId, internal, join } = request.body
        if (projectId !== request.principal.projectId) {
            throw new QadamFlowError({
                code: ErrorCode.AUTHORIZATION,
                params: {
                    message: 'waitpoint creation refused: projectId does not match the engine token\'s own project',
                },
            })
        }
        if (!isNil(join)) {
            assertValidJoin({ join, type })
        }
        const { waitpoint, slots } = await waitpointService(request.log).createForPause({
            flowRunId,
            projectId,
            callerRunId: request.principal.id,
            stepName,
            type,
            version,
            resumeDateTime,
            responseToSend: responseToSend ?? undefined,
            workerHandlerId: workerHandlerId ?? undefined,
            httpRequestId: httpRequestId ?? undefined,
            join,
        })
        // An internal-only waitpoint (resumed exclusively by a POST from
        // inside this same deployment, e.g. callFlow's queue-mode wait-for-
        // response — the child flow's Return Response step, which can run in
        // a *different* container than the one that created this waitpoint,
        // e.g. a worker container in the bundled docker-compose deployment)
        // needs a URL any process in the deployment can reach the app on —
        // AP_FRONTEND_URL/AP_WEBHOOK_URL is deliberately the externally
        // reachable address (what a browser or a real external webhook
        // sender uses), which a sibling container cannot necessarily reach
        // (e.g. a docker-compose port mapping publishes a different port
        // externally than the app container listens on internally, and a
        // worker container has no route to that published port at all).
        // getInternalApiUrl (AppSystemProp.INTERNAL_URL, e.g. AP_INTERNAL_URL
        // =http://app:80 set by run.sh) is exactly the address other
        // containers in the same deployment already use to reach the app.
        // The callable-flow ingress rebuilds these same paths to verify a Call Flow callback (ADR-0007).
        const buildResumeUrl = (slotId?: string): Promise<string> => {
            const resumeUrlPath = { path: buildWaitpointResumePath({ flowRunId, waitpointId: waitpoint.id, slotId }) }
            return internal ? domainHelper.getInternalApiUrl(resumeUrlPath) : domainHelper.getPublicApiUrl(resumeUrlPath)
        }
        const resumeUrl = await buildResumeUrl()
        return reply.status(StatusCodes.CREATED).send({
            id: waitpoint.id,
            resumeUrl,
            ...(isNil(join) ? {} : {
                slotResumeUrls: await Promise.all(slots.map((slot) => buildResumeUrl(slot.id))),
                // A replayed step gets its own join back: these slots already have a child or an
                // answer — all of them once the join has completed — and must not be dispatched again.
                dispatchedSlots: slots
                    .filter((slot) => waitpoint.status === WaitpointStatus.COMPLETED || slot.status !== WaitpointSlotStatus.PENDING || !isNil(slot.childRunId))
                    .map((slot) => slot.slotIndex),
            }),
        })
    })
}

function assertValidJoin({ join, type }: { join: JoinWaitpointConfig, type: CreateWaitpointRequest['type'] }): void {
    const quorumFits = join.failurePolicy !== JoinFailurePolicy.enum.QUORUM || (!isNil(join.quorum) && join.quorum <= join.slots)
    // The same ceiling a DELAY pause has: a paused run is reaped past it anyway.
    const maxTimeoutSeconds = system.getNumberOrThrow(AppSystemProp.PAUSED_FLOW_TIMEOUT_DAYS) * 24 * 60 * 60
    const timeoutFits = isNil(join.timeoutSeconds) || join.timeoutSeconds <= maxTimeoutSeconds
    if (type !== PauseType.WEBHOOK || !quorumFits || !timeoutFits) {
        throw new QadamFlowError({
            code: ErrorCode.VALIDATION,
            params: {
                message: 'A join waitpoint must be a WEBHOOK waitpoint, a QUORUM join needs a quorum no larger than its slots, and its timeout cannot exceed AP_PAUSED_FLOW_TIMEOUT_DAYS',
            },
        })
    }
}

const CreateWaitpointParams = {
    config: {
        security: securityAccess.engine(),
    },
    schema: {
        body: CreateWaitpointRequest,
        response: {
            [StatusCodes.CREATED]: CreateWaitpointResponse,
        },
    },
}
