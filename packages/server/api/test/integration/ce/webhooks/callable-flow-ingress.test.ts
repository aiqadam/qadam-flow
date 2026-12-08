import {
    apId,
    FAIL_PARENT_ON_FAILURE_HEADER,
    FlowActionType,
    FlowRunStatus,
    FlowStatus,
    FlowTriggerType,
    FlowVersionState,
    isFlowRunStateTerminal,
    PARENT_RUN_ID_HEADER,
    PARENT_RUN_TOKEN_HEADER,
    PauseType,
    PrincipalType,
    PropertyExecutionType,
    RAW_PAYLOAD_HEADER,
    RunEnvironment,
    WebhookJobData,
} from '@aiqadam/shared'
import { Queue } from 'bullmq'
import { FastifyInstance } from 'fastify'
import { getPendingRunOwnerKey } from '../../../../src/app/database/redis/keys'
import { distributedStore, redisConnections } from '../../../../src/app/database/redis-connections'
import { waitpointService } from '../../../../src/app/flows/flow-run/waitpoint/waitpoint-service'
import { domainHelper } from '../../../../src/app/helper/domain-helper'
import { WebhookFlowVersionToRun, webhookService } from '../../../../src/app/webhooks/webhook.service'
import { QueueName } from '../../../../src/app/workers/job'
import { generateMockToken } from '../../../helpers/auth'
import { db } from '../../../helpers/db'
import { createMockFlow, createMockFlowRun, createMockFlowVersion, mockAndSaveBasicSetup } from '../../../helpers/mocks'
import { setupTestEnvironment, teardownTestEnvironment } from '../../../helpers/test-setup'

const CALL_STEP_NAME = 'step_1'
const LEGACY_SUBFLOWS_VERSION = '0.4.17'
const TOKEN_SUBFLOWS_VERSION = '0.5.0'
const TERMINAL_STATUSES = Object.values(FlowRunStatus).filter((status) => isFlowRunStateTerminal({ status, ignoreInternalError: false }))
const IN_PROGRESS_STATUSES = Object.values(FlowRunStatus).filter((status) => !isFlowRunStateTerminal({ status, ignoreInternalError: false }))

let app: FastifyInstance | null = null
const LEGACY_SWITCH = 'AP_CALLABLE_FLOW_LEGACY_FIRE_AND_FORGET_ENABLED'
const legacySwitchBefore = process.env[LEGACY_SWITCH]

beforeAll(async () => {
    app = await setupTestEnvironment()
    // Most cases below check the legacy proof itself, including calls that do not wait, so they
    // run with the switch on. The switch's own cases unset it to check the default (off).
    process.env[LEGACY_SWITCH] = 'true'
})

afterAll(async () => {
    restoreEnv({ key: LEGACY_SWITCH, value: legacySwitchBefore })
    await teardownTestEnvironment()
})

/**
 * ADR-0007 (#1067): a `callableFlow` flow starts from a webhook only for a parent run the server can
 * verify from what published Call Flow releases already send. These go through the real HTTP routes
 * (`app.inject`; the routes are `securityAccess.public()`), so the controller's body and header
 * extraction runs for real.
 */
describe('Webhook ingress: callable flows start only for a verified parent run (ADR-0007)', () => {
    describe('routes no published Call Flow release uses', () => {
        it.each(['/sync', '/draft/sync', '/draft', '/test'])('refuses %s even with a verifiable parent', async (suffix) => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId } })

            const response = await postWebhook({
                path: `/api/v1/webhooks/${callable.id}${suffix}`,
                parentRunId: parent.runId,
                payload: { data: { a: 1 } },
            })

            expect(response.statusCode).toBe(404)
            expect(await countRuns(callable.id)).toBe(0)
        })

        it('refuses the draft routes for a disabled callable flow too', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id, status: FlowStatus.DISABLED })

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}/draft/sync`, payload: { data: {} } })

            expect(response.statusCode).toBe(404)
            expect(await countRuns(callable.id)).toBe(0)
        })
    })

    describe('the production async route', () => {
        it('refuses a caller with no ap-parent-run-id', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, payload: { data: {} } })

            expect(response.statusCode).toBe(404)
        })

        it('refuses a parent run in another project', async () => {
            const { mockProject: projectA } = await mockAndSaveBasicSetup()
            const { mockProject: projectB } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: projectA.id })
            const foreignParent = await createParentRun({ projectId: projectB.id, target: { externalId: callable.externalId } })

            const response = await postWebhook({
                path: `/api/v1/webhooks/${callable.id}`,
                parentRunId: foreignParent.runId,
                payload: { data: {} },
            })

            expect(response.statusCode).toBe(404)
        })

        it.each(TERMINAL_STATUSES)('refuses a parent run that has finished (%s)', async (status) => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, status })

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: parent.runId, payload: { data: {} } })

            expect(response.statusCode).toBe(404)
        })

        it('refuses a parent whose flow version has no Call Flow step for this flow', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: 'some-other-flow' } })

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: parent.runId, payload: { data: {} } })

            expect(response.statusCode).toBe(404)
        })

        it('refuses raw-payload mode, whose trigger output is a different value than the body checked here', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId } })

            const response = await postWebhook({
                path: `/api/v1/webhooks/${callable.id}`,
                parentRunId: parent.runId,
                extraHeaders: { [RAW_PAYLOAD_HEADER]: 'true', authorization: 'Bearer anything' },
                payload: { body: { data: {}, callbackUrl: 'https://attacker.example/x' } },
            })

            expect(response.statusCode).toBe(404)
        })

        it('refuses a multipart body before any file is stored', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId } })
            const boundary = '----callable-flow-ingress'
            const multipart = [
                `--${boundary}`,
                'Content-Disposition: form-data; name="file"; filename="a.txt"',
                'Content-Type: text/plain',
                '',
                'hello',
                `--${boundary}--`,
                '',
            ].join('\r\n')

            const response = await requireApp().inject({
                method: 'POST',
                url: `/api/v1/webhooks/${callable.id}`,
                headers: {
                    [PARENT_RUN_ID_HEADER]: parent.runId,
                    'content-type': `multipart/form-data; boundary=${boundary}`,
                },
                payload: multipart,
            })

            expect(response.statusCode).toBe(404)
            expect(await db.find('file', { projectId: mockProject.id })).toHaveLength(0)
        })

        it('accepts a fire-and-forget call from a running parent whose version calls this flow', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId } })

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: parent.runId, payload: { data: { a: 1 } } })

            expect(response.statusCode).toBe(200)
            const jobData = await getWebhookJobData(response.headers['x-webhook-id'])
            expect(jobData.flowId).toBe(callable.id)
            expect(jobData.parentRunId).toBe(parent.runId)
        })

        it('accepts a Call Flow step that names the flow by its id rather than its externalId', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.id } })

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: parent.runId, payload: { data: {} } })

            expect(response.statusCode).toBe(200)
        })

        it('accepts a fire-and-forget call whose Call Flow target is picked by an expression', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: 'dynamic' })

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: parent.runId, payload: { data: {} } })

            expect(response.statusCode).toBe(200)
        })

        it.each(IN_PROGRESS_STATUSES)('accepts a parent that has not finished (%s), as a resumed or retried parent may lag in the table', async (status) => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, status })

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: parent.runId, payload: { data: {} } })

            expect(response.statusCode).toBe(200)
        })

        it('refuses a call without callbackUrl when every step that calls this flow waits for the response', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, waitForResponse: true })

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: parent.runId, payload: { data: {} } })

            expect(response.statusCode).toBe(404)
        })

        it('accepts a call without callbackUrl when the step\'s waitForResponse is set by an expression', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, waitForResponse: 'expression' })

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: parent.runId, payload: { data: {} } })

            expect(response.statusCode).toBe(200)
        })

        it('refuses a parent whose only step that calls this flow runs it inline', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, executionMode: 'inline' })

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: parent.runId, payload: { data: {} } })

            expect(response.statusCode).toBe(404)
        })

        it('refuses a parent whose only step that calls this flow is skipped', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, skip: true })

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: parent.runId, payload: { data: {} } })

            expect(response.statusCode).toBe(404)
        })

        it('refuses a call without callbackUrl from a Call Flow for Each step, which always sends a slot URL', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, actionName: 'callFlowForEach' })

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: parent.runId, payload: { data: {} } })

            expect(response.statusCode).toBe(404)
        })

        it('accepts a parent whose row is not flushed yet when its pending run-owner record names its flow version (#509)', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parentVersion = await createParentVersion({ projectId: mockProject.id, target: { externalId: callable.externalId } })
            const parentRunId = apId()
            await distributedStore.put(getPendingRunOwnerKey(parentRunId), { projectId: mockProject.id, flowVersionId: parentVersion.id }, 600)

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId, payload: { data: {} } })

            expect(response.statusCode).toBe(200)
        })

        it('refuses a pending run-owner record written before it carried the flow version', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parentRunId = apId()
            await distributedStore.put(getPendingRunOwnerKey(parentRunId), { projectId: mockProject.id }, 600)

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId, payload: { data: {} } })

            expect(response.statusCode).toBe(404)
        })
    })

    describe('a waiting call: callbackUrl', () => {
        it.each([
            ['internal', 'getInternalApiUrl'],
            ['public', 'getPublicApiUrl'],
        ] as const)('accepts the %s resume URL of a waitpoint created by the parent\'s Call Flow step', async (_label, builder) => {
            // A distinct internal address, so the internal case is not the public one in disguise.
            const previousInternalUrl = process.env.AP_INTERNAL_URL
            process.env.AP_INTERNAL_URL = 'http://qadam-flow-app'
            try {
                await expectWaitingCallAccepted({ builder })
            }
            finally {
                restoreEnv({ key: 'AP_INTERNAL_URL', value: previousInternalUrl })
            }
        })

        it('builds a different internal and public resume URL in the case above', async () => {
            const previousInternalUrl = process.env.AP_INTERNAL_URL
            process.env.AP_INTERNAL_URL = 'http://qadam-flow-app'
            try {
                const path = 'v1/flow-runs/x/waitpoints/y'
                expect(new URL(await domainHelper.getInternalApiUrl({ path })).origin).not.toBe(new URL(await domainHelper.getPublicApiUrl({ path })).origin)
            }
            finally {
                restoreEnv({ key: 'AP_INTERNAL_URL', value: previousInternalUrl })
            }
        })

        async function expectWaitingCallAccepted({ builder }: { builder: 'getInternalApiUrl' | 'getPublicApiUrl' }): Promise<void> {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, waitForResponse: true })
            const waitpointId = await createWebhookWaitpoint({ parentRunId: parent.runId, projectId: mockProject.id, stepName: CALL_STEP_NAME })
            const callbackUrl = await domainHelper[builder]({ path: `v1/flow-runs/${parent.runId}/waitpoints/${waitpointId}` })

            const response = await postWebhook({
                path: `/api/v1/webhooks/${callable.id}`,
                parentRunId: parent.runId,
                failParentOnFailure: true,
                payload: { data: {}, callbackUrl },
            })

            expect(response.statusCode).toBe(200)
            const jobData = await getWebhookJobData(response.headers['x-webhook-id'])
            expect(jobData.parentWaitpointId).toBe(waitpointId)
        }

        it('accepts a Call Flow for Each slot URL of the parent\'s join waitpoint', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, actionName: 'callFlowForEach' })
            const { waitpointId, slotIds } = await createJoinWaitpoint({ parentRunId: parent.runId, projectId: mockProject.id, stepName: CALL_STEP_NAME })
            const callbackUrl = await domainHelper.getInternalApiUrl({ path: `v1/flow-runs/${parent.runId}/waitpoints/${waitpointId}/slots/${slotIds[0]}` })

            const response = await postWebhook({
                path: `/api/v1/webhooks/${callable.id}`,
                parentRunId: parent.runId,
                failParentOnFailure: true,
                payload: { data: {}, callbackUrl },
            })

            expect(response.statusCode).toBe(200)
            const jobData = await getWebhookJobData(response.headers['x-webhook-id'])
            expect(jobData.parentSlotId).toBe(slotIds[0])
        })

        it('refuses a second call with a slot URL whose slot already holds a child', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, actionName: 'callFlowForEach' })
            const { waitpointId, slotIds } = await createJoinWaitpoint({ parentRunId: parent.runId, projectId: mockProject.id, stepName: CALL_STEP_NAME })
            const firstChild = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId } })
            expect(await waitpointService(requireApp().log).claimSlot({ slotId: slotIds[0], waitpointId, projectId: mockProject.id, childRunId: firstChild.runId })).toBe(true)
            const callbackUrl = await domainHelper.getInternalApiUrl({ path: `v1/flow-runs/${parent.runId}/waitpoints/${waitpointId}/slots/${slotIds[0]}` })

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: parent.runId, payload: { data: {}, callbackUrl } })

            expect(response.statusCode).toBe(404)
        })

        it.each([
            ['its /sync form', '/sync'],
            ['a trailing slash', '/'],
        ])('refuses a genuine resume URL presented with %s, which Call Flow never sends', async (_label, suffix) => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, waitForResponse: true })
            const waitpointId = await createWebhookWaitpoint({ parentRunId: parent.runId, projectId: mockProject.id, stepName: CALL_STEP_NAME })
            const callbackUrl = `${await domainHelper.getInternalApiUrl({ path: `v1/flow-runs/${parent.runId}/waitpoints/${waitpointId}` })}${suffix}`

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: parent.runId, payload: { data: {}, callbackUrl } })

            expect(response.statusCode).toBe(404)
        })

        it('refuses a join waitpoint URL that names no slot, which would not say which child is answering', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, actionName: 'callFlowForEach' })
            const { waitpointId } = await createJoinWaitpoint({ parentRunId: parent.runId, projectId: mockProject.id, stepName: CALL_STEP_NAME })
            const callbackUrl = await domainHelper.getInternalApiUrl({ path: `v1/flow-runs/${parent.runId}/waitpoints/${waitpointId}` })

            const response = await postWebhook({
                path: `/api/v1/webhooks/${callable.id}`,
                parentRunId: parent.runId,
                payload: { data: {}, callbackUrl },
            })

            expect(response.statusCode).toBe(404)
        })

        it('refuses a waitpoint created by another step of the parent, such as an approval link sent to an outsider', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, waitForResponse: true })
            const waitpointId = await createWebhookWaitpoint({ parentRunId: parent.runId, projectId: mockProject.id, stepName: 'approval' })
            const callbackUrl = await domainHelper.getPublicApiUrl({ path: `v1/flow-runs/${parent.runId}/waitpoints/${waitpointId}` })

            const response = await postWebhook({
                path: `/api/v1/webhooks/${callable.id}`,
                parentRunId: parent.runId,
                failParentOnFailure: true,
                payload: { data: {}, callbackUrl },
            })

            expect(response.statusCode).toBe(404)
        })

        it('refuses a callbackUrl from a parent whose step does not wait for the response', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, waitForResponse: false })
            const waitpointId = await createWebhookWaitpoint({ parentRunId: parent.runId, projectId: mockProject.id, stepName: CALL_STEP_NAME })
            const callbackUrl = await domainHelper.getInternalApiUrl({ path: `v1/flow-runs/${parent.runId}/waitpoints/${waitpointId}` })

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: parent.runId, payload: { data: {}, callbackUrl } })

            expect(response.statusCode).toBe(404)
        })

        it('refuses a waitpoint of another run, even one made by a Call Flow step of the same project', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, waitForResponse: true })
            const otherRun = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, waitForResponse: true })
            const otherWaitpointId = await createWebhookWaitpoint({ parentRunId: otherRun.runId, projectId: mockProject.id, stepName: CALL_STEP_NAME })

            const underClaimedParent = await postWebhook({
                path: `/api/v1/webhooks/${callable.id}`,
                parentRunId: parent.runId,
                payload: { data: {}, callbackUrl: await domainHelper.getInternalApiUrl({ path: `v1/flow-runs/${parent.runId}/waitpoints/${otherWaitpointId}` }) },
            })
            const underOtherRun = await postWebhook({
                path: `/api/v1/webhooks/${callable.id}`,
                parentRunId: parent.runId,
                payload: { data: {}, callbackUrl: await domainHelper.getInternalApiUrl({ path: `v1/flow-runs/${otherRun.runId}/waitpoints/${otherWaitpointId}` }) },
            })

            expect(underClaimedParent.statusCode).toBe(404)
            expect(underOtherRun.statusCode).toBe(404)
        })

        it('refuses a slot of another run\'s join waitpoint', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, actionName: 'callFlowForEach' })
            const otherRun = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, actionName: 'callFlowForEach' })
            const { waitpointId, slotIds } = await createJoinWaitpoint({ parentRunId: otherRun.runId, projectId: mockProject.id, stepName: CALL_STEP_NAME })
            const callbackUrl = await domainHelper.getInternalApiUrl({ path: `v1/flow-runs/${parent.runId}/waitpoints/${waitpointId}/slots/${slotIds[0]}` })

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: parent.runId, payload: { data: {}, callbackUrl } })

            expect(response.statusCode).toBe(404)
        })

        it('refuses a genuine resume URL with a query or fragment added, which the resume route would read', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, waitForResponse: true })
            const waitpointId = await createWebhookWaitpoint({ parentRunId: parent.runId, projectId: mockProject.id, stepName: CALL_STEP_NAME })
            const callbackUrl = await domainHelper.getInternalApiUrl({ path: `v1/flow-runs/${parent.runId}/waitpoints/${waitpointId}` })

            const withQuery = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: parent.runId, payload: { data: {}, callbackUrl: `${callbackUrl}?action=approve` } })
            const withFragment = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: parent.runId, payload: { data: {}, callbackUrl: `${callbackUrl}#x` } })

            expect(withQuery.statusCode).toBe(404)
            expect(withFragment.statusCode).toBe(404)
        })

        it('refuses a genuine waitpoint presented on another host', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, waitForResponse: true })
            const waitpointId = await createWebhookWaitpoint({ parentRunId: parent.runId, projectId: mockProject.id, stepName: CALL_STEP_NAME })

            const response = await postWebhook({
                path: `/api/v1/webhooks/${callable.id}`,
                parentRunId: parent.runId,
                payload: { data: {}, callbackUrl: `https://attacker.example/api/v1/flow-runs/${parent.runId}/waitpoints/${waitpointId}` },
            })

            expect(response.statusCode).toBe(404)
        })

        it.each([
            ['null', null],
            ['a number', 42],
            ['an unparseable string', 'not a url'],
        ])('refuses a callbackUrl that is present but %s, instead of treating it as fire-and-forget', async (_label, callbackUrl) => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, waitForResponse: false })

            const response = await postWebhook({
                path: `/api/v1/webhooks/${callable.id}`,
                parentRunId: parent.runId,
                payload: { data: {}, callbackUrl },
            })

            expect(response.statusCode).toBe(404)
        })
    })

    describe('the parent run token (Call Flow from @aiqadam/qadam-subflows 0.5.0)', () => {
        it('accepts a call carrying the engine token of the parent\'s own job', async () => {
            const { mockProject, mockPlatform } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, qadamVersion: TOKEN_SUBFLOWS_VERSION })
            const parentRunToken = await engineToken({ runId: parent.runId, projectId: mockProject.id, platformId: mockPlatform.id })

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: parent.runId, parentRunToken, payload: { data: {} } })

            expect(response.statusCode).toBe(200)
        })

        it('never passes the token on to the run it starts', async () => {
            const { mockProject, mockPlatform } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, qadamVersion: TOKEN_SUBFLOWS_VERSION })
            const parentRunToken = await engineToken({ runId: parent.runId, projectId: mockProject.id, platformId: mockPlatform.id })

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: parent.runId, parentRunToken, payload: { data: {} } })

            const jobData = await getWebhookJobData(response.headers['x-webhook-id'])
            expect(JSON.stringify(jobData.payload)).not.toContain(parentRunToken)
            expect(JSON.stringify(jobData.payload)).not.toContain(PARENT_RUN_TOKEN_HEADER)
        })

        it('accepts the token of the job that started the parent inline', async () => {
            const { mockProject, mockPlatform } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const topRun = await createParentRun({ projectId: mockProject.id, target: { externalId: 'unrelated' } })
            const inlineParentVersion = await createParentVersion({ projectId: mockProject.id, target: { externalId: callable.externalId }, qadamVersion: TOKEN_SUBFLOWS_VERSION })
            const inlineParent = createMockFlowRun({
                projectId: mockProject.id,
                flowId: inlineParentVersion.flowId,
                flowVersionId: inlineParentVersion.id,
                status: FlowRunStatus.RUNNING,
                environment: RunEnvironment.PRODUCTION,
                parentRunId: topRun.runId,
                dispatchMode: 'INLINE',
            })
            await db.save('flow_run', inlineParent)
            const parentRunToken = await engineToken({ runId: topRun.runId, projectId: mockProject.id, platformId: mockPlatform.id })

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: inlineParent.id, parentRunToken, payload: { data: {} } })

            expect(response.statusCode).toBe(200)
        })

        it('refuses a call without the token to a parent whose only Call Flow step sends one', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, qadamVersion: TOKEN_SUBFLOWS_VERSION })

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: parent.runId, payload: { data: {} } })

            expect(response.statusCode).toBe(404)
        })

        it('treats a step whose pinned version cannot be read as sending the token', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, qadamVersion: 'not-a-version' })

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: parent.runId, payload: { data: {} } })

            expect(response.statusCode).toBe(404)
        })

        it('treats a snapshot of that release as sending the token', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, qadamVersion: `${TOKEN_SUBFLOWS_VERSION}-main.12` })

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: parent.runId, payload: { data: {} } })

            expect(response.statusCode).toBe(404)
        })

        it.each([
            ['minted for another run', 'other-run'],
            ['minted in another project', 'other-project'],
            ['not a token at all', 'garbage'],
            ['of a project user, naming the parent run', 'user'],
        ] as const)('refuses a token %s, without falling back to the legacy proof', async (_label, kind) => {
            const { mockProject, mockPlatform } = await mockAndSaveBasicSetup()
            const { mockProject: otherProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            // A legacy step, so the call would pass on the legacy proof if a bad token fell back to it.
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId } })
            const otherRun = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId } })
            const parentRunToken = await badToken({ kind, parentRunId: parent.runId, otherRunId: otherRun.runId, projectId: mockProject.id, otherProjectId: otherProject.id, platformId: mockPlatform.id })

            const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: parent.runId, parentRunToken, payload: { data: {} } })

            expect(response.statusCode).toBe(404)
        })

        it.each([
            ['by default (switch unset)', undefined],
            ['with the switch set to false', 'false'],
        ] as const)('refuses a legacy call that does not wait %s, and still accepts a token call', async (_label, value) => {
            const { mockProject, mockPlatform } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId } })
            const previous = process.env[LEGACY_SWITCH]
            restoreEnv({ key: LEGACY_SWITCH, value })
            try {
                const withoutToken = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: parent.runId, payload: { data: {} } })
                const withToken = await postWebhook({
                    path: `/api/v1/webhooks/${callable.id}`,
                    parentRunId: parent.runId,
                    parentRunToken: await engineToken({ runId: parent.runId, projectId: mockProject.id, platformId: mockPlatform.id }),
                    payload: { data: {} },
                })

                expect(withoutToken.statusCode).toBe(404)
                expect(withToken.statusCode).toBe(200)
            }
            finally {
                restoreEnv({ key: LEGACY_SWITCH, value: previous })
            }
        })

        it('keeps accepting a legacy waiting call, which carries its own proof, with the switch off by default', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })
            const parent = await createParentRun({ projectId: mockProject.id, target: { externalId: callable.externalId }, waitForResponse: true })
            const waitpointId = await createWebhookWaitpoint({ parentRunId: parent.runId, projectId: mockProject.id, stepName: CALL_STEP_NAME })
            const callbackUrl = await domainHelper.getInternalApiUrl({ path: `v1/flow-runs/${parent.runId}/waitpoints/${waitpointId}` })
            const previous = process.env[LEGACY_SWITCH]
            delete process.env[LEGACY_SWITCH]
            try {
                const response = await postWebhook({ path: `/api/v1/webhooks/${callable.id}`, parentRunId: parent.runId, payload: { data: {}, callbackUrl } })

                expect(response.statusCode).toBe(200)
            }
            finally {
                restoreEnv({ key: LEGACY_SWITCH, value: previous })
            }
        })
    })

    describe('callers that are not HTTP requests', () => {
        it('refuses an in-process caller (MCP, Tables, long polling) that hands a payload to a callable flow', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })

            const response = await webhookService.handleWebhook({
                flowId: callable.id,
                async: true,
                saveSampleData: false,
                execute: true,
                flowVersionToRun: WebhookFlowVersionToRun.LOCKED_FALL_BACK_TO_LATEST,
                data: async () => ({ method: 'POST', headers: {}, body: {}, queryParams: {} }),
                payload: { data: {} },
                logger: requireApp().log,
                failParentOnFailure: false,
            })

            expect(response.status).toBe(404)
        })

        it('refuses an in-process caller (Tables, long polling) that hands over request data but no body to check', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const callable = await createCallableFlow({ projectId: mockProject.id })

            const response = await webhookService.handleWebhook({
                flowId: callable.id,
                async: true,
                saveSampleData: false,
                execute: true,
                flowVersionToRun: WebhookFlowVersionToRun.LOCKED_FALL_BACK_TO_LATEST,
                data: async () => ({ method: 'POST', headers: {}, body: { data: {} }, queryParams: {} }),
                logger: requireApp().log,
                failParentOnFailure: false,
            })

            expect(response.status).toBe(404)
            expect(await countRuns(callable.id)).toBe(0)
        })
    })

    describe('flows that are not callable', () => {
        it('leaves a Webhook-trigger flow open on the async route with no parent', async () => {
            const { mockProject } = await mockAndSaveBasicSetup()
            const flow = createMockFlow({ projectId: mockProject.id, status: FlowStatus.ENABLED })
            await db.save('flow', flow)
            const flowVersion = createMockFlowVersion({ flowId: flow.id, state: FlowVersionState.LOCKED })
            await db.save('flow_version', flowVersion)
            await db.update('flow', flow.id, { publishedVersionId: flowVersion.id })

            const response = await postWebhook({ path: `/api/v1/webhooks/${flow.id}`, payload: { anything: true } })

            expect(response.statusCode).toBe(200)
        })
    })
})

async function createCallableFlow({ projectId, status = FlowStatus.ENABLED }: { projectId: string, status?: FlowStatus }): Promise<{ id: string, externalId: string }> {
    const flow = createMockFlow({ projectId, status })
    await db.save('flow', flow)
    const flowVersion = createMockFlowVersion({
        flowId: flow.id,
        state: FlowVersionState.LOCKED,
        trigger: {
            type: FlowTriggerType.PIECE,
            name: 'trigger',
            displayName: 'Callable Flow',
            valid: true,
            lastUpdatedDate: new Date().toISOString(),
            settings: {
                qadamName: '@aiqadam/qadam-subflows',
                qadamVersion: '0.4.17',
                triggerName: 'callableFlow',
                input: {},
                propertySettings: {},
            },
        },
    })
    await db.save('flow_version', flowVersion)
    await db.update('flow', flow.id, { publishedVersionId: flowVersion.id })
    return { id: flow.id, externalId: flow.externalId }
}

async function createParentVersion({ projectId, target, actionName = 'callFlow', waitForResponse = false, executionMode = 'queue', skip = false, qadamVersion = LEGACY_SUBFLOWS_VERSION }: CreateParentParams): Promise<{ id: string, flowId: string }> {
    const flow = createMockFlow({ projectId, status: FlowStatus.ENABLED })
    await db.save('flow', flow)
    const dynamic = target === 'dynamic'
    const flowVersion = createMockFlowVersion({
        flowId: flow.id,
        state: FlowVersionState.LOCKED,
        trigger: {
            type: FlowTriggerType.EMPTY,
            name: 'trigger',
            displayName: 'Trigger',
            valid: true,
            lastUpdatedDate: new Date().toISOString(),
            settings: {},
            nextAction: {
                type: FlowActionType.PIECE,
                name: CALL_STEP_NAME,
                displayName: 'Call Flow',
                valid: true,
                skip,
                lastUpdatedDate: new Date().toISOString(),
                settings: {
                    qadamName: '@aiqadam/qadam-subflows',
                    qadamVersion,
                    actionName,
                    input: {
                        flow: dynamic ? '{{trigger[\'output\'].target}}' : { externalId: target.externalId, exampleData: {} },
                        mode: 'simple',
                        flowProps: { payload: {} },
                        waitForResponse: waitForResponse === 'expression' ? '{{trigger[\'output\'].wait}}' : waitForResponse,
                        executionMode,
                    },
                    propertySettings: {
                        ...(dynamic ? { flow: { type: PropertyExecutionType.DYNAMIC } } : {}),
                        ...(waitForResponse === 'expression' ? { waitForResponse: { type: PropertyExecutionType.DYNAMIC } } : {}),
                    },
                    errorHandlingOptions: undefined,
                },
            },
        },
    })
    await db.save('flow_version', flowVersion)
    return { id: flowVersion.id, flowId: flow.id }
}

async function createParentRun({ status = FlowRunStatus.RUNNING, ...parentParams }: CreateParentParams & { status?: FlowRunStatus }): Promise<{ runId: string }> {
    const { projectId } = parentParams
    const parentVersion = await createParentVersion(parentParams)
    const run = createMockFlowRun({
        projectId,
        flowId: parentVersion.flowId,
        flowVersionId: parentVersion.id,
        status,
        environment: RunEnvironment.PRODUCTION,
    })
    await db.save('flow_run', run)
    return { runId: run.id }
}

async function createWebhookWaitpoint({ parentRunId, projectId, stepName }: { parentRunId: string, projectId: string, stepName: string }): Promise<string> {
    const { waitpoint } = await waitpointService(requireApp().log).createForPause({
        flowRunId: parentRunId,
        projectId,
        callerRunId: parentRunId,
        stepName,
        type: PauseType.WEBHOOK,
        version: 'V1',
    })
    return waitpoint.id
}

async function createJoinWaitpoint({ parentRunId, projectId, stepName }: { parentRunId: string, projectId: string, stepName: string }): Promise<{ waitpointId: string, slotIds: string[] }> {
    const { waitpoint, slots } = await waitpointService(requireApp().log).createForPause({
        flowRunId: parentRunId,
        projectId,
        callerRunId: parentRunId,
        stepName,
        type: PauseType.WEBHOOK,
        version: 'V1',
        join: { slots: 2, failurePolicy: 'ALL_SETTLED' },
    })
    return { waitpointId: waitpoint.id, slotIds: slots.map((slot) => slot.id) }
}

async function postWebhook({ path, parentRunId, parentRunToken, failParentOnFailure, payload, extraHeaders }: PostWebhookParams): Promise<Awaited<ReturnType<FastifyInstance['inject']>>> {
    return requireApp().inject({
        method: 'POST',
        url: path,
        headers: {
            'content-type': 'application/json',
            ...(parentRunId ? { [PARENT_RUN_ID_HEADER]: parentRunId } : {}),
            ...(parentRunToken ? { [PARENT_RUN_TOKEN_HEADER]: parentRunToken } : {}),
            ...(failParentOnFailure ? { [FAIL_PARENT_ON_FAILURE_HEADER]: 'true' } : {}),
            ...extraHeaders,
        },
        payload,
    })
}

// What the job broker mints for an EXECUTE_FLOW job: the principal id is the job's own run id.
async function engineToken({ runId, projectId, platformId }: { runId: string, projectId: string, platformId: string }): Promise<string> {
    return generateMockToken({ type: PrincipalType.ENGINE, id: runId, projectId, platform: { id: platformId } })
}

// Every token the ingress must refuse, built the way a caller could present it.
async function badToken({ kind, parentRunId, otherRunId, projectId, otherProjectId, platformId }: BadTokenParams): Promise<string> {
    switch (kind) {
        case 'garbage':
            return 'not-a-jwt'
        case 'user':
            return generateMockToken({ id: parentRunId, type: PrincipalType.USER, platform: { id: platformId } })
        case 'other-run':
            return engineToken({ runId: otherRunId, projectId, platformId })
        case 'other-project':
            return engineToken({ runId: parentRunId, projectId: otherProjectId, platformId })
    }
}

function restoreEnv({ key, value }: { key: string, value: string | undefined }): void {
    if (value === undefined) {
        delete process.env[key]
        return
    }
    process.env[key] = value
}

function requireApp(): FastifyInstance {
    if (app === null) {
        throw new Error('The test app is not set up')
    }
    return app
}

async function countRuns(flowId: string): Promise<number> {
    return (await db.find('flow_run', { flowId })).length
}

async function getWebhookJobData(webhookRequestId: string | string[] | number | undefined): Promise<WebhookJobData> {
    if (typeof webhookRequestId !== 'string') {
        throw new Error('Expected the x-webhook-id response header to be a string')
    }
    const connection = await redisConnections.create()
    const queue = new Queue(QueueName.WORKER_JOBS, { connection })
    try {
        const job = await queue.getJob(webhookRequestId)
        if (!job) {
            throw new Error(`No queued webhook job found for requestId ${webhookRequestId}`)
        }
        return WebhookJobData.parse(job.data)
    }
    finally {
        await queue.close()
        await connection.quit()
    }
}

type CreateParentParams = {
    projectId: string
    target: { externalId: string } | 'dynamic'
    actionName?: 'callFlow' | 'callFlowForEach'
    waitForResponse?: boolean | 'expression'
    executionMode?: 'queue' | 'inline'
    skip?: boolean
    qadamVersion?: string
}

type PostWebhookParams = {
    path: string
    parentRunId?: string
    parentRunToken?: string
    failParentOnFailure?: boolean
    payload: Record<string, unknown>
    extraHeaders?: Record<string, string>
}

type BadTokenParams = {
    kind: 'garbage' | 'user' | 'other-run' | 'other-project'
    parentRunId: string
    otherRunId: string
    projectId: string
    otherProjectId: string
    platformId: string
}
