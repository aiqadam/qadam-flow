import os from 'os'
import path from 'path'
import { apVersionUtil } from '@aiqadam/server-utils'
import {
    DefaultProjectRole,
    ErrorCode,
    ExecutionMode,
    FileLocation,
    isNil,
    NetworkMode,
    QadamFlowError,
} from '@aiqadam/shared'
import { FastifyBaseLogger } from 'fastify'
import { DatabaseType } from '../../database/database-type'
import { RedisType } from '../../database/redis/types'
import { qadamSnapshotPolicy } from '../../qadams/pin-moves/qadam-snapshot-policy'
import { pinoLogging } from '../logger'
import { AppSystemProp, ContainerType, environmentVariables, SystemProp } from './system-props'



const systemPropDefaultValues: Partial<Record<SystemProp, string>> = {
    [AppSystemProp.API_RATE_LIMIT_AUTHN_ENABLED]: 'true',
    [AppSystemProp.API_RATE_LIMIT_AUTHN_MAX]: '50',
    [AppSystemProp.API_RATE_LIMIT_AUTHN_WINDOW]: '1 minute',
    [AppSystemProp.WORKERS]: '1',
    [AppSystemProp.CLIENT_REAL_IP_HEADER]: 'x-real-ip',
    [AppSystemProp.CLOUD_AUTH_ENABLED]: 'true',
    [AppSystemProp.CONFIG_PATH]: path.join(os.homedir(), '.activepieces'),
    // ADR-0003's versioned qadam store (#805), where docker-compose.yml mounts the `qadam_versions`
    // volume. Deliberately outside /usr/src/app: a stored version resolves packages upward from its own
    // directory, and the app's node_modules must not be reachable that way (the store refuses to open
    // below any node_modules).
    [AppSystemProp.QADAM_VERSION_STORE_PATH]: '/var/lib/qadam-flow/qadam-versions',
    // What the image ships to seed the store with: an `archive-index.json` and its tarballs (#804's
    // `--pack` output). No image carries one before #807; a missing directory seeds nothing.
    [AppSystemProp.QADAM_VERSION_STORE_SEED_PATH]: path.resolve('packages/qadams/version-store-seed'),
    // ADR-0004 "Following `main`": `follow` on a `-main.<n>` build, `pin` on a release instance. The
    // version is read once, at load: it cannot change while this process runs.
    [AppSystemProp.QADAM_SNAPSHOT_POLICY]: qadamSnapshotPolicy.resolveDefault({ version: apVersionUtil.getCurrentRelease() }),
    // ADR-0003 "Registry at install": where a non-`@aiqadam` / custom qadam version is fetched from
    // when the store does not hold it (#806). No default for the token: a public registry needs
    // none, and `run.sh` (#807) is expected to set both together for a private one. Never log the
    // token's value — see `qadam-registry-config.ts`.
    [AppSystemProp.QADAM_REGISTRY_URL]: 'https://registry.npmjs.org',
    // Off by default (#806 remainder, #1056): a custom qadam's registry is not npmjs, so the keys
    // this image pins only verify a custom package that happens to be a verbatim npmjs mirror. An
    // operator who configures a registry whose packages are signed that way opts in; everyone else
    // keeps today's behaviour (no signature asked of a custom fetch).
    [AppSystemProp.QADAM_CUSTOM_SIGNATURE_CHECK_ENABLED]: 'false',
    // Off-peak, daily, at an odd minute so it does not pile onto the top-of-the-hour jobs.
    [AppSystemProp.QADAM_VERSION_STORE_GC_CRON]: '41 3 * * *',
    // ADR-0003 "GC": a version nothing pins and the image no longer ships is collected after this
    // many days unreferenced.
    [AppSystemProp.QADAM_VERSION_STORE_GC_RETENTION_DAYS]: '10',
    // ADR-0004 "Store (#478)": for each step, GC keeps the last N versions a pin move left behind as
    // a revert target, even past the retention window above.
    [AppSystemProp.QADAM_VERSION_STORE_GC_KEEP_LAST_N_VERSIONS]: '3',
    // ADR-0004 "Store growth": the store-size gauge is always reported; this is only the operator
    // warning's trip point. 5 GiB is ADR-0004's own example.
    [AppSystemProp.QADAM_VERSION_STORE_SIZE_WARN_BYTES]: String(5 * 1024 * 1024 * 1024),
    [AppSystemProp.DB_TYPE]: DatabaseType.POSTGRES,
    [AppSystemProp.APP_WEBHOOK_SECRETS]: '{}',
    [AppSystemProp.PORT]: '3000',
    [AppSystemProp.EXECUTION_DATA_RETENTION_DAYS]: '30',
    [AppSystemProp.PAUSED_FLOW_TIMEOUT_DAYS]: '30',
    [AppSystemProp.ENVIRONMENT]: 'prod',
    [AppSystemProp.EXECUTION_MODE]: ExecutionMode.UNSANDBOXED,
    [AppSystemProp.WEBHOOK_TIMEOUT_SECONDS]: '30',
    [AppSystemProp.LOAD_TRANSLATIONS_FOR_DEV_QADAMS]: 'true',
    [AppSystemProp.LOG_LEVEL]: 'info',
    [AppSystemProp.LOG_PRETTY]: 'false',
    [AppSystemProp.S3_USE_SIGNED_URLS]: 'false',
    [AppSystemProp.MAX_FILE_SIZE_MB]: '25',
    [AppSystemProp.MAX_FLOW_RUN_LOG_SIZE_MB]: '50',
    [AppSystemProp.LOOP_MAX_CONCURRENCY]: '10',
    [AppSystemProp.MAX_WEBHOOK_PAYLOAD_SIZE_MB]: '25',
    [AppSystemProp.WEBHOOK_PAYLOAD_INLINE_THRESHOLD_KB]: '512',
    [AppSystemProp.FILE_STORAGE_LOCATION]: FileLocation.DB,
    [AppSystemProp.SANDBOX_MEMORY_LIMIT]: '1048576',
    [AppSystemProp.FLOW_TIMEOUT_SECONDS]: '600',
    [AppSystemProp.TRIGGER_TIMEOUT_SECONDS]: '60',
    [AppSystemProp.RUNS_METADATA_UPDATE_CONCURRENCY]: '2',
    [AppSystemProp.TRIGGER_HOOKS_TIMEOUT_SECONDS]: '180',
    [AppSystemProp.EVENT_DESTINATION_TIMEOUT_SECONDS]: '10',
    [AppSystemProp.REDIS_FAILED_JOB_RETENTION_DAYS]: '30',
    [AppSystemProp.REDIS_FAILED_JOB_RETENTION_MAX_COUNT]: '100000',
    [AppSystemProp.TELEMETRY_ENABLED]: 'true',
    [AppSystemProp.REDIS_TYPE]: RedisType.STANDALONE,
    [AppSystemProp.TRIGGER_DEFAULT_POLL_INTERVAL]: '5',
    [AppSystemProp.TRIGGER_LONG_POLLING_ENABLED]: 'true',
    [AppSystemProp.DEFAULT_CONCURRENT_JOBS_LIMIT]: '5',
    [AppSystemProp.PROJECT_RATE_LIMITER_ENABLED]: 'false',
    [AppSystemProp.MAX_RECORDS_PER_TABLE]: '10000',
    [AppSystemProp.MAX_FIELDS_PER_TABLE]: '100',
    [AppSystemProp.MAX_CUSTOM_AI_PROVIDERS_PER_PLATFORM]: '20',
    [AppSystemProp.ENABLE_FLOW_ON_PUBLISH]: 'true',
    [AppSystemProp.ISSUE_ARCHIVE_DAYS]: '7',
    [AppSystemProp.POSTGRES_IDLE_TIMEOUT_MS]: '300000',
    [AppSystemProp.SCIM_DEFAULT_PROJECT_ROLE]: DefaultProjectRole.EDITOR,
    [AppSystemProp.NETWORK_MODE]: NetworkMode.UNRESTRICTED,
    // Reproduces today's behaviour exactly until #475/#476 publish official qadams to a
    // registry: `false` keeps `needsInstalling()` excluding OFFICIAL qadams and keeps
    // `qadamCache` shadowing persisted rows by name alone. See #477.
    [AppSystemProp.OFFICIAL_QADAMS_INSTALL_ENABLED]: 'false',
    // Whether a sync webhook refuses upfront (503) rather than accept a run it cannot start in
    // time. See webhook-backpressure-service.ts for the trip point.
    [AppSystemProp.SYNC_WEBHOOK_BACKPRESSURE_ENABLED]: 'true',
    [AppSystemProp.SYNC_WEBHOOK_BACKPRESSURE_RETRY_AFTER_SECONDS]: '5',
    // ADR-0007: a Call Flow step pinned before the release that sends the parent run token, and
    // that does not wait for the response, is vouched for by nothing but the parent run id, so it
    // is refused by default. An operator may turn it on while re-publishing such steps on that
    // release, accepting that gap for the time it is on.
    [AppSystemProp.CALLABLE_FLOW_LEGACY_FIRE_AND_FORGET_ENABLED]: 'false',
    // LDAP reconcile (`.agents/features/ldap.md` Phase 2): hourly by default, disable-able via
    // `LDAP_RECONCILE_ENABLED=false`. The handler itself re-reads `LDAP_RECONCILE_ENABLED` on every
    // tick rather than this job being conditionally registered, so toggling it takes effect on the
    // next scheduled run without needing the BullMQ repeatable job removed and re-added.
    [AppSystemProp.LDAP_RECONCILE_ENABLED]: 'true',
    [AppSystemProp.LDAP_RECONCILE_CRON]: '23 * * * *',
    // Aborts a platform's reconcile run (deactivating nobody) if it would otherwise deactivate more
    // than this share of that platform's *currently active* LDAP-linked users in one run — the
    // failure mode a wrong `baseDn` or a directory outage misreported as "everyone is gone"
    // produces.
    [AppSystemProp.LDAP_RECONCILE_SAFETY_VALVE_PERCENT]: '20',
    // Bounds one platform's own turn inside a single reconcile tick, so a slow or very large
    // directory can't starve every other platform sharing the same tick.
    [AppSystemProp.LDAP_RECONCILE_PLATFORM_TIME_BUDGET_MS]: '60000',
}

let globalLogger: FastifyBaseLogger
export const system = {
    globalLogger(): FastifyBaseLogger {
        if (isNil(globalLogger)) {
            globalLogger = pinoLogging.initLogger()
        }
        return globalLogger
    },
    get<T extends string>(prop: SystemProp): T | undefined {
        return getEnvVarOrReturnDefaultValue(prop) as T | undefined
    },

    getNumberOrThrow(prop: SystemProp): number {
        const value = system.getNumber(prop)

        if (isNil(value)) {
            throw new QadamFlowError(
                {
                    code: ErrorCode.SYSTEM_PROP_NOT_DEFINED,
                    params: {
                        prop,
                    },
                },
                `System property AP_${prop} is not defined, please check the documentation`,
            )
        }
        return value

    },
    getNumber(prop: SystemProp): number | null {
        const stringNumber = getEnvVarOrReturnDefaultValue(prop)

        if (!stringNumber) {
            return null
        }

        const parsedNumber = Number.parseInt(stringNumber, 10)

        if (Number.isNaN(parsedNumber)) {
            return null
        }

        return parsedNumber
    },

    getBoolean(prop: SystemProp): boolean | undefined {
        const value = getEnvVarOrReturnDefaultValue(prop)

        if (isNil(value)) {
            return undefined
        }
        return value === 'true'
    },

    getBooleanOrThrow(prop: SystemProp): boolean {
        const value = this.getBoolean(prop)
        if (isNil(value)) {
            throw new QadamFlowError(
                {
                    code: ErrorCode.SYSTEM_PROP_NOT_DEFINED,
                    params: {
                        prop,
                    },
                },
                `System property AP_${prop} is not defined, please check the documentation`,
            )
        }
        return value
    },
    getList(prop: SystemProp): string[] {
        const values = getEnvVarOrReturnDefaultValue(prop)

        if (isNil(values)) {
            return []
        }
        return values.split(',').map((value) => value.trim())
    },
    getOrThrow<T extends string>(prop: SystemProp): T {
        const value = getEnvVarOrReturnDefaultValue(prop) as T | undefined

        if (value === undefined) {
            throw new QadamFlowError(
                {
                    code: ErrorCode.SYSTEM_PROP_NOT_DEFINED,
                    params: {
                        prop,
                    },
                },
                `System property AP_${prop} is not defined, please check the documentation`,
            )
        }

        return value
    },
    // The single place AP_CONTAINER_TYPE is turned into a value. It has to be here rather than
    // in validateEnvPropsOnStartup, because that runs inside setupApp, which server.ts only
    // reaches behind `if (system.isApp())` — a guard on the very value being validated can
    // never fire for a blank or unrecognised one. Left there, `AP_CONTAINER_TYPE=app` would
    // make isApp() and isWorker() both false and the process would bind its port with no
    // routes, no database and no worker, while /api/v1/health still answered 200 Healthy.
    // Failing in the accessor makes every consumer fail closed, including the ones that read
    // it at import time.
    getContainerType(): ContainerType {
        const value = getEnvVarOrReturnDefaultValue(AppSystemProp.CONTAINER_TYPE)?.trim()
        if (isNil(value) || value === '') {
            throw new Error(`AP_CONTAINER_TYPE is required and has no default. Set it to ${ContainerType.APP} (the API server) or ${ContainerType.WORKER} (a worker); each runs as its own process. See https://flow.aiqadam.org/docs/install/configuration/environment-variables.`)
        }
        if (!isContainerType(value)) {
            const removedHint = value === 'WORKER_AND_APP'
                ? ' WORKER_AND_APP has been removed — run the API and the worker as separate processes.'
                : ''
            throw new Error(`Invalid AP_CONTAINER_TYPE="${value}". Expected one of: ${Object.values(ContainerType).join(', ')} (case-sensitive).${removedHint} See https://flow.aiqadam.org/docs/install/configuration/breaking-changes.`)
        }
        return value
    },
    isWorker(): boolean {
        return this.getContainerType() === ContainerType.WORKER
    },
    isApp(): boolean {
        return this.getContainerType() === ContainerType.APP
    },
}

function isContainerType(value: string): value is ContainerType {
    return Object.values(ContainerType).some((candidate) => candidate === value)
}

const getEnvVarOrReturnDefaultValue = (prop: SystemProp): string | undefined => {
    return environmentVariables.getEnvironment(prop) ?? systemPropDefaultValues[prop]
}
