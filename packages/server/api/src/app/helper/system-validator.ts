import { inspect } from 'util'
import { ApEnvironment, DefaultProjectRole, ExecutionMode, FileLocation, isNil, NetworkMode } from '@aiqadam/shared'
import { FastifyBaseLogger } from 'fastify'
import { DatabaseType } from '../database/database-type'
import { RedisType } from '../database/redis/types'
import { s3Helper } from '../file/s3-helper'
import { qadamSnapshotPolicy } from '../qadams/pin-moves/qadam-snapshot-policy'
import { encryptUtils } from './encryption'
import { jwtUtils } from './jwt-utils'
import { system } from './system/system'
import { AppSystemProp, ContainerType, SystemProp } from './system/system-props'


function enumValidator<T extends string>(enumValues: T[]) {
    return (value: string) => {
        const isValid = enumValues.includes(value as T)
        return isValid ? true : `Value must be one of: ${enumValues.join(', ')}`
    }
}

// Trims before delegating, so this warn-only check agrees with system.getContainerType(),
// which also trims. Without it `AP_CONTAINER_TYPE=APP\r` — the Windows-edited-env-file case
// the checks below deliberately tolerate — would boot fine and still be logged as an error.
function containerTypeValidator(value: string) {
    return enumValidator(Object.values(ContainerType))(value.trim())
}

function booleanValidator(value: string | undefined) {
    const isValid = value === 'true' || value === 'false'
    return isValid ? true : 'Value must be either "true" or "false"'
}

function numberValidator(value: string | undefined) {
    const isValid = !isNil(value) && !Number.isNaN(Number(value))
    return isValid ? true : 'Value must be a valid number'
}

function positiveIntegerValidator(value: string | undefined) {
    const isValid = !isNil(value) && Number.isInteger(Number(value)) && Number(value) > 0
    return isValid ? true : 'Value must be a positive integer'
}

function stringValidator(value: string) {
    const isValid = typeof value === 'string' && value.length > 0
    return isValid ? true : 'Value must be a non-empty string'
}

function urlValidator(value: string) {
    try {
        new URL(value)
        return true
    }
    catch {
        return 'Value must be a valid URL'
    }
}

const systemPropValidators: {
    [key in SystemProp]: (value: string) => true | string
} = {
    // AppSystemProp
    [AppSystemProp.EXECUTION_MODE]: enumValidator(Object.values(ExecutionMode)),
    [AppSystemProp.SKIP_PROJECT_LIMITS_CHECK]: booleanValidator,
    [AppSystemProp.LOG_LEVEL]: enumValidator(['error', 'warn', 'info', 'debug', 'trace']),
    [AppSystemProp.LOG_PRETTY]: booleanValidator,
    [AppSystemProp.ENVIRONMENT]: enumValidator(Object.values(ApEnvironment)),
    [AppSystemProp.TRIGGER_TIMEOUT_SECONDS]: numberValidator,
    [AppSystemProp.TRIGGER_HOOKS_TIMEOUT_SECONDS]: numberValidator,
    [AppSystemProp.TRIGGER_LONG_POLLING_ENABLED]: booleanValidator,
    [AppSystemProp.FLOW_TIMEOUT_SECONDS]: numberValidator,
    [AppSystemProp.EVENT_DESTINATION_TIMEOUT_SECONDS]: numberValidator,
    [AppSystemProp.PAUSED_FLOW_TIMEOUT_DAYS]: numberValidator,
    [AppSystemProp.APP_WEBHOOK_SECRETS]: stringValidator,
    [AppSystemProp.MAX_FILE_SIZE_MB]: numberValidator,
    [AppSystemProp.MAX_FLOW_RUN_LOG_SIZE_MB]: numberValidator,
    [AppSystemProp.LOOP_MAX_CONCURRENCY]: numberValidator,
    [AppSystemProp.SANDBOX_MEMORY_LIMIT]: numberValidator,
    [AppSystemProp.SANDBOX_PROPAGATED_ENV_VARS]: stringValidator,
    [AppSystemProp.RUNS_METADATA_UPDATE_CONCURRENCY]: numberValidator,
    [AppSystemProp.SYNC_WEBHOOK_BACKPRESSURE_ENABLED]: booleanValidator,
    [AppSystemProp.SYNC_WEBHOOK_BACKPRESSURE_RETRY_AFTER_SECONDS]: positiveIntegerValidator,
    [AppSystemProp.CALLABLE_FLOW_LEGACY_FIRE_AND_FORGET_ENABLED]: booleanValidator,
    [AppSystemProp.LOKI_PASSWORD]: stringValidator,
    [AppSystemProp.LOKI_URL]: urlValidator,
    [AppSystemProp.LOKI_USERNAME]: stringValidator,

    [AppSystemProp.BETTERSTACK_TOKEN]: stringValidator,
    [AppSystemProp.BETTERSTACK_HOST]: stringValidator,
    [AppSystemProp.OFFICIAL_QADAMS_INSTALL_ENABLED]: booleanValidator,
    [AppSystemProp.OTEL_ENABLED]: booleanValidator,
    [AppSystemProp.FRONTEND_URL]: urlValidator,
    [AppSystemProp.CONTAINER_TYPE]: containerTypeValidator,
    [AppSystemProp.PORT]: numberValidator,
    // AppSystemProp
    [AppSystemProp.API_KEY]: stringValidator,
    [AppSystemProp.TEMPLATES_API_KEY]: stringValidator,
    [AppSystemProp.TEMPLATE_MANAGER_API_KEY]: stringValidator,
    [AppSystemProp.API_RATE_LIMIT_AUTHN_ENABLED]: booleanValidator,
    [AppSystemProp.API_RATE_LIMIT_AUTHN_MAX]: numberValidator,
    [AppSystemProp.API_RATE_LIMIT_AUTHN_WINDOW]: stringValidator,
    [AppSystemProp.CLIENT_REAL_IP_HEADER]: stringValidator,
    [AppSystemProp.CLOUD_AUTH_ENABLED]: booleanValidator,
    [AppSystemProp.CONFIG_PATH]: stringValidator,
    [AppSystemProp.QADAM_VERSION_STORE_PATH]: stringValidator,
    [AppSystemProp.QADAM_VERSION_STORE_SEED_PATH]: stringValidator,
    [AppSystemProp.QADAM_VERSION_CATALOGUE_DIRECTORY]: stringValidator,
    [AppSystemProp.QADAM_VERSION_CATALOGUE_URL]: urlValidator,
    [AppSystemProp.QADAM_SNAPSHOT_POLICY]: enumValidator([...qadamSnapshotPolicy.values]),
    [AppSystemProp.QADAM_REGISTRY_URL]: urlValidator,
    [AppSystemProp.QADAM_REGISTRY_TOKEN]: stringValidator,
    [AppSystemProp.QADAM_CUSTOM_SIGNATURE_CHECK_ENABLED]: booleanValidator,
    [AppSystemProp.QADAM_VERSION_STORE_GC_CRON]: stringValidator,
    [AppSystemProp.QADAM_VERSION_STORE_GC_RETENTION_DAYS]: positiveIntegerValidator,
    [AppSystemProp.QADAM_VERSION_STORE_GC_KEEP_LAST_N_VERSIONS]: positiveIntegerValidator,
    [AppSystemProp.QADAM_VERSION_STORE_SIZE_WARN_BYTES]: positiveIntegerValidator,
    [AppSystemProp.DB_TYPE]: enumValidator(Object.values(DatabaseType)),
    [AppSystemProp.DEV_QADAMS]: stringValidator,
    [AppSystemProp.ENCRYPTION_KEY]: stringValidator,
    [AppSystemProp.EXECUTION_DATA_RETENTION_DAYS]: numberValidator,
    [AppSystemProp.JWT_SECRET]: stringValidator,
    [AppSystemProp.DEFAULT_CONCURRENT_JOBS_LIMIT]: numberValidator,
    [AppSystemProp.POSTGRES_DATABASE]: stringValidator,
    [AppSystemProp.POSTGRES_HOST]: stringValidator,
    [AppSystemProp.POSTGRES_PASSWORD]: stringValidator,
    [AppSystemProp.POSTGRES_PORT]: numberValidator,
    [AppSystemProp.POSTGRES_SSL_CA]: stringValidator,
    [AppSystemProp.POSTGRES_URL]: stringValidator,
    [AppSystemProp.POSTGRES_USERNAME]: stringValidator,
    [AppSystemProp.POSTGRES_USE_SSL]: booleanValidator,
    [AppSystemProp.POSTGRES_POOL_SIZE]: numberValidator,
    [AppSystemProp.POSTGRES_IDLE_TIMEOUT_MS]: numberValidator,
    [AppSystemProp.PROJECT_RATE_LIMITER_ENABLED]: booleanValidator,
    [AppSystemProp.QUEUE_UI_ENABLED]: booleanValidator,
    [AppSystemProp.QUEUE_UI_PASSWORD]: stringValidator,
    [AppSystemProp.QUEUE_UI_USERNAME]: stringValidator,
    [AppSystemProp.REDIS_TYPE]: enumValidator(Object.values(RedisType)),
    [AppSystemProp.REDIS_FAILED_JOB_RETENTION_DAYS]: numberValidator,
    [AppSystemProp.REDIS_FAILED_JOB_RETENTION_MAX_COUNT]: numberValidator,
    [AppSystemProp.REDIS_SSL_CA_FILE]: stringValidator,
    [AppSystemProp.REDIS_DB]: numberValidator,
    [AppSystemProp.REDIS_HOST]: stringValidator,
    [AppSystemProp.REDIS_PASSWORD]: stringValidator,
    [AppSystemProp.REDIS_PORT]: numberValidator,
    [AppSystemProp.REDIS_URL]: stringValidator,
    [AppSystemProp.REDIS_USER]: stringValidator,
    [AppSystemProp.REDIS_USE_SSL]: booleanValidator,
    [AppSystemProp.REDIS_SENTINEL_ROLE]: stringValidator,
    [AppSystemProp.REDIS_SENTINEL_HOSTS]: stringValidator,
    [AppSystemProp.REDIS_SENTINEL_NAME]: stringValidator,
    [AppSystemProp.S3_ACCESS_KEY_ID]: stringValidator,
    [AppSystemProp.S3_BUCKET]: stringValidator,
    [AppSystemProp.S3_ENDPOINT]: stringValidator,
    [AppSystemProp.S3_REGION]: stringValidator,
    [AppSystemProp.S3_SECRET_ACCESS_KEY]: stringValidator,
    [AppSystemProp.S3_USE_SIGNED_URLS]: booleanValidator,
    [AppSystemProp.S3_USE_IRSA]: booleanValidator,
    [AppSystemProp.SMTP_HOST]: stringValidator,
    [AppSystemProp.SMTP_PASSWORD]: stringValidator,
    [AppSystemProp.SMTP_PORT]: numberValidator,
    [AppSystemProp.SMTP_SENDER_EMAIL]: (value: string) => value.includes('@') ? true : 'Value must be a valid email address',
    [AppSystemProp.SMTP_SENDER_NAME]: stringValidator,
    [AppSystemProp.SMTP_USERNAME]: stringValidator,
    [AppSystemProp.SMTP_USE_SSL]: booleanValidator,
    [AppSystemProp.TELEMETRY_ENABLED]: booleanValidator,
    [AppSystemProp.TRIGGER_DEFAULT_POLL_INTERVAL]: numberValidator,
    [AppSystemProp.WEBHOOK_TIMEOUT_SECONDS]: numberValidator,
    [AppSystemProp.LOAD_TRANSLATIONS_FOR_DEV_QADAMS]: booleanValidator,
    [AppSystemProp.APPSUMO_TOKEN]: stringValidator,
    [AppSystemProp.FILE_STORAGE_LOCATION]: enumValidator(Object.values(FileLocation)),
    [AppSystemProp.FIREBASE_ADMIN_CREDENTIALS]: stringValidator,
    [AppSystemProp.FIREBASE_HASH_PARAMETERS]: stringValidator,
    [AppSystemProp.STRIPE_SECRET_KEY]: stringValidator,
    [AppSystemProp.STRIPE_WEBHOOK_SECRET]: stringValidator,
    [AppSystemProp.INTERNAL_URL]: stringValidator,
    [AppSystemProp.WORKERS]: numberValidator,
    [AppSystemProp.FEATUREBASE_API_KEY]: stringValidator,
    [AppSystemProp.SCIM_DEFAULT_PROJECT_ROLE]: enumValidator(Object.values(DefaultProjectRole)),

    // AppSystemProp
    // Cloud
    [AppSystemProp.GOOGLE_CLIENT_ID]: stringValidator,
    [AppSystemProp.GOOGLE_CLIENT_SECRET]: stringValidator,

    // Cloudflare
    [AppSystemProp.CLOUDFLARE_API_TOKEN]: stringValidator,
    [AppSystemProp.CLOUDFLARE_API_BASE]: stringValidator,
    [AppSystemProp.CLOUDFLARE_SAAS_FALLBACK_ORIGIN]: stringValidator,
    [AppSystemProp.CLOUDFLARE_ZONE_ID]: stringValidator,

    // Secret Manager
    [AppSystemProp.SECRET_MANAGER_API_KEY]: stringValidator,

    // Tables
    [AppSystemProp.MAX_RECORDS_PER_TABLE]: numberValidator,
    [AppSystemProp.MAX_FIELDS_PER_TABLE]: numberValidator,

    // Projects
    [AppSystemProp.MAX_TEAM_PROJECTS_PER_PLATFORM]: numberValidator,

    // AI providers
    [AppSystemProp.MAX_CUSTOM_AI_PROVIDERS_PER_PLATFORM]: numberValidator,

    [AppSystemProp.ENABLE_FLOW_ON_PUBLISH]: booleanValidator,
    [AppSystemProp.ISSUE_ARCHIVE_DAYS]: (value: string) => {
        const days = parseInt(value)
        if (isNaN(days) || days < 0) {
            return 'Value must be a non-negative number'
        }
        return true
    },

    // Webhook payload limits
    [AppSystemProp.MAX_WEBHOOK_PAYLOAD_SIZE_MB]: numberValidator,
    [AppSystemProp.WEBHOOK_PAYLOAD_INLINE_THRESHOLD_KB]: numberValidator,

    // Canary
    [AppSystemProp.CANARY_APP_URL]: urlValidator,
    [AppSystemProp.IS_CANARY_APP]: booleanValidator,
    // SSRF protection
    [AppSystemProp.SSRF_ALLOW_LIST]: stringValidator,
    // LDAP directory host guard — separate from AP_SSRF_ALLOW_LIST so approving the directory
    // does not also open its subnet to every outbound-HTTP qadam
    [AppSystemProp.LDAP_ALLOW_LIST]: stringValidator,
    // LDAP reconcile (Phase 2)
    [AppSystemProp.LDAP_RECONCILE_ENABLED]: booleanValidator,
    [AppSystemProp.LDAP_RECONCILE_CRON]: stringValidator,
    [AppSystemProp.LDAP_RECONCILE_SAFETY_VALVE_PERCENT]: (value: string) => {
        const percent = Number(value)
        return Number.isInteger(percent) && percent >= 1 && percent <= 100 ? true : 'Value must be an integer between 1 and 100'
    },
    [AppSystemProp.LDAP_RECONCILE_PLATFORM_TIME_BUDGET_MS]: positiveIntegerValidator,

    // Embed
    [AppSystemProp.ALLOWED_EMBED_ORIGINS]: stringValidator,
    [AppSystemProp.NETWORK_MODE]: enumValidator(Object.values(NetworkMode)),

    // On-call
    [AppSystemProp.PAGE_ONCALL_WEBHOOK]: urlValidator,

    // Console
    [AppSystemProp.CONSOLE_API_SECRET_KEY]: stringValidator,
}



// Worker-only props (e.g. AP_WORKER_TOKEN, AP_WORKER_CONCURRENCY, defined as
// WorkerSystemProp in packages/server/worker/src/lib/config/configs.ts) are
// intentionally out of scope here: the worker is a separate deployable with
// its own `system.get`, its own process, and no dependency on this package.
// WorkerSystemProp members also hold full `AP_`-prefixed env names (e.g.
// `AP_WORKER_TOKEN`) whereas AppSystemProp members hold bare names (e.g.
// `JWT_SECRET`) that this file's `system.get` re-prefixes with `AP_` itself
// — the two are not interchangeable without a name-normalisation step, and
// the worker package has no startup validator of its own to receive one.
export const validateSystemPropTypes = () => {
    const systemProperties: SystemProp[] = Object.values(AppSystemProp)
    const errors: {
        [key in SystemProp]?: string
    } = {}

    for (const prop of systemProperties) {
        const value = system.get(prop)
        const onlyValidateIfValueIsSet = !isNil(value)
        if (onlyValidateIfValueIsSet) {
            const validationResult = systemPropValidators[prop](value)
            if (validationResult !== true) {
                errors[prop] = `Current value: ${value}. Expected: ${validationResult}`
            }
        }
    }
    return errors
}

export const validateEnvPropsOnStartup = async (log: FastifyBaseLogger): Promise<void> => {

    // A blank/whitespace-only value (an empty `.env` line, a compose override like
    // `- AP_X=${AP_X}` with nothing exported, or a trailing CR from a file edited on
    // Windows) is treated as absent rather than as an explicit invalid choice for both
    // checks below — it falls through to each prop's own default instead of refusing to
    // start over a value nobody deliberately set.
    const environment = system.get(AppSystemProp.ENVIRONMENT)?.trim()
    // Case-sensitive on purpose: `prod`/`dev`/`test` are short, already-lowercase, and this
    // file's own header comment exists to warn about `ApEnvironment.TESTING === 'test'` vs.
    // the unrelated `RunEnvironment.TESTING === 'TESTING'` — silently upper-casing input
    // here would paper over exactly the footgun that comment calls out, not fix it.
    if (!isNil(environment) && environment !== '' && !(Object.values(ApEnvironment) as string[]).includes(environment)) {
        throw new Error(`Invalid AP_ENVIRONMENT="${environment}". Expected one of: ${Object.values(ApEnvironment).join(', ')} (case-sensitive). Note: ApEnvironment.TESTING === 'test' (not 'TESTING', which is RunEnvironment).`)
    }

    const dbType = system.get(AppSystemProp.DB_TYPE)?.trim()
    // Case-insensitive on purpose, unlike AP_ENVIRONMENT above: POSTGRES is now the only
    // valid value, so there is nothing case ambiguity could be confused with — rejecting
    // "postgres" or "Postgres" would only trade a real startup outage for enforcing a
    // casing convention that isn't documented anywhere an operator would read it.
    if (!isNil(dbType) && dbType !== '' && dbType.toUpperCase() !== DatabaseType.POSTGRES) {
        throw new Error(`Invalid AP_DB_TYPE="${dbType}". Expected: ${DatabaseType.POSTGRES} (case-insensitive). PGLite support has been removed — POSTGRES is the only supported database type. Set AP_DB_TYPE=POSTGRES, or remove the variable to use the default. There is no automated migration from a PGLite data directory to PostgreSQL; stay on your current image tag, or rebuild your flows in a fresh install. See https://flow.aiqadam.org/docs/install/configuration/breaking-changes.`)
    }
    // AP_CONTAINER_TYPE gets no hard check here, unlike the two above. This function runs inside
    // setupApp, which server.ts only reaches behind `if (system.isApp())`, so a throw here could
    // never fire for the blank or unrecognised values it would exist to reject — it would only
    // ever see a value that was already exactly APP. system.getContainerType() enforces it
    // instead; see the comment there. The warn-only containerTypeValidator above still runs, via
    // validateSystemPropTypes below.

    const fileStorageLocation = process.env.AP_FILE_STORAGE_LOCATION

    if (environment !== ApEnvironment.TESTING && fileStorageLocation === FileLocation.S3) {
        try {
            await s3Helper(log).validateS3Configuration()
        }
        catch (error: unknown) {
            throw new Error(JSON.stringify({
                error: inspect(error),
                message: 'S3 validation failed. Check your configuration and credentials.',
                docUrl: 'https://flow.aiqadam.org/docs/install/configuration/overview#configure-s3-optional',
            }))
        }
    }

    const errors = validateSystemPropTypes()
    if (Object.keys(errors).length > 0) {
        log.warn({
            errors,
        }, '[validateEnvPropsOnStartup]')
    }

    const codeSandboxType = process.env.AP_CODE_SANDBOX_TYPE
    if (!isNil(codeSandboxType)) {
        throw new Error(JSON.stringify({
            message: 'AP_CODE_SANDBOX_TYPE is deprecated, please use AP_EXECUTION_MODE instead',
            docUrl: 'https://flow.aiqadam.org/docs/install/configuration/overview',
        }))
    }
    const encryptionKey = await encryptUtils.getEncryptionKey()
    const isValidHexKey = encryptionKey && /^[A-Za-z0-9]{32}$/.test(encryptionKey)
    if (!isValidHexKey) {
        throw new Error(JSON.stringify({
            message: 'AP_ENCRYPTION_KEY is missing or invalid. It must be a 32-character hexadecimal string (representing 16 bytes). You can generate one using the command: `openssl rand -hex 16`',
            docUrl: 'https://flow.aiqadam.org/docs/install/configuration/environment-variables',
        }))
    }
    const isApp = system.isApp()
    if (isApp) {
        const rentionPeriod = system.getNumberOrThrow(AppSystemProp.EXECUTION_DATA_RETENTION_DAYS)
        const maximumPausedFlowTimeout = system.getNumberOrThrow(AppSystemProp.PAUSED_FLOW_TIMEOUT_DAYS)
        if (maximumPausedFlowTimeout > rentionPeriod) {
            throw new Error(JSON.stringify({
                message: 'AP_PAUSED_FLOW_TIMEOUT_DAYS can not exceed AP_EXECUTION_DATA_RETENTION_DAYS',
            }))
        }
    }

    const jwtSecret = await jwtUtils.getJwtSecret()
    if (isNil(jwtSecret)) {
        throw new Error(JSON.stringify({
            message: 'AP_JWT_SECRET is undefined, please define it in the environment variables',
            docUrl: 'https://flow.aiqadam.org/docs/install/configuration/environment-variables',
        }))
    }

}
