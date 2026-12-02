import { AsyncLocalStorage } from 'node:async_hooks'

import {
  ProxyTracerProvider,
  type Span,
  type Tracer,
  type TracerProvider,
} from '@opentelemetry/api'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import pino, { type Logger } from 'pino'
import * as z from 'zod/mini'

import { ActionManager } from './action-manager.js'
import type { Action, ConcurrencyHandlerContext } from './action.js'
import type {
  Adapter,
  ArchiveStats,
  GetActionsResult,
  GetJobStepsOptions,
  GetJobStepsResult,
  GetJobsOptions,
  GetJobsResult,
  Job,
  JobStep,
  PruneArchiveOptions,
} from './adapters/adapter.js'
import type { JobStatusResult, JobStepStatusResult } from './adapters/schemas.js'
import { JOB_STATUS_CANCELLED, JOB_STATUS_FAILED, type JobStatus } from './constants.js'
import { WaitReadFailedError, WaitReadTimeoutError } from './errors.js'
import { DEFAULT_SHUTDOWN_TIMEOUT, type Lifecycle, lifecycleFor } from './lifecycle.js'
import { type FetchToken, LocalCancellation } from './local-cancellation.js'
import { markClientAdapter, recoverJobsForClient, usedByClient } from './recovery-scope.js'
import { validateSchema } from './standard-schema.js'
import { WaitManager, type WaitOutcome } from './wait-manager.js'
import { type ClaimedBatch, WorkerDiscovery } from './worker-discovery.js'

/**
 * Extracts the inferred type from an action's input/output schema.
 * Handles the case where the schema might be undefined.
 */
type InferActionSchema<T> = T extends StandardSchemaV1
  ? StandardSchemaV1.InferOutput<T>
  : Record<string, unknown>

/**
 * Result returned from waitForJob with untyped input and output.
 */
export interface JobResult {
  id: string
  actionName: string
  status: JobStatus
  groupKey: string
  description: string | null
  input: unknown
  output: unknown
  error: Job['error']
}

/**
 * Result returned from runActionAndWait with typed input and output based on the action's Zod schemas.
 */
export interface TypedJobResult<TAction extends Action<any, any, any>> {
  id: string
  actionName: string
  status: JobStatus
  groupKey: string
  description: string | null
  input: InferActionSchema<NonNullable<TAction['input']>>
  output: InferActionSchema<NonNullable<TAction['output']>>
  error: Job['error']
}

/**
 * Telemetry context provided to action and step handlers.
 * Provides access to OpenTelemetry APIs for recording traces and metrics.
 */
export interface TelemetryContext {
  /**
   * Get the active OpenTelemetry span for the current job/step.
   * Use standard OTel Span methods: setAttribute, addEvent, recordException, etc.
   */
  getActiveSpan(): Span

  /**
   * Get an OpenTelemetry tracer for creating custom spans.
   *
   * @param name - The name of the tracer (typically your service or library name)
   */
  getTracer(name: string): Tracer

  /**
   * Record a custom metric as a span event.
   * This is a convenience method that records metrics as span events
   * on the current OpenTelemetry span.
   *
   * @param name - The metric name (e.g., 'tokens.input', 'latency.ms')
   * @param value - The metric value
   * @param attributes - Optional attributes for the metric
   */
  recordMetric(name: string, value: number, attributes?: Record<string, any>): void
}

/**
 * Telemetry configuration options.
 *
 * Duron depends only on `@opentelemetry/api`. The application owns the
 * OpenTelemetry SDK: it creates the tracer provider (with its own Resource,
 * span processors and exporters) and passes it here.
 */
export interface TelemetryOptions {
  /**
   * The OpenTelemetry tracer provider that Duron uses to create its spans.
   * Duron gets its tracer with `tracerProvider.getTracer('duron')`.
   * Duron does not register this provider globally, and it does not
   * flush or shut it down: the application controls its lifecycle.
   */
  tracerProvider: TracerProvider
}

const TRACER_NAME = 'duron'

const REMOVED_TELEMETRY_OPTIONS = ['traceExporter', 'serviceName', 'batchDelayMs'] as const

/**
 * Reject a telemetry option that would otherwise disable tracing without a
 * notice, for example an un-migrated `{ traceExporter }` config from an
 * untyped caller.
 */
function assertTelemetryOptions(telemetry: unknown): TelemetryOptions | undefined {
  if (telemetry === undefined || telemetry === null) {
    return undefined
  }
  const removed =
    typeof telemetry === 'object' ? REMOVED_TELEMETRY_OPTIONS.filter((key) => key in telemetry) : []
  const tracerProvider =
    typeof telemetry === 'object'
      ? (telemetry as { tracerProvider?: unknown }).tracerProvider
      : null
  const valid =
    removed.length === 0 &&
    (typeof tracerProvider === 'object' || typeof tracerProvider === 'function') &&
    tracerProvider !== null &&
    typeof (tracerProvider as { getTracer?: unknown }).getTracer === 'function'
  if (valid) {
    return telemetry as TelemetryOptions
  }
  const removedText =
    removed.length > 0
      ? ` The removed option(s) ${removed.join(', ')} are no longer supported.`
      : ''
  throw new TypeError(
    'Duron: the telemetry option requires telemetry.tracerProvider, an OpenTelemetry ' +
      `TracerProvider created by your application.${removedText} Create a TracerProvider ` +
      'with your exporter and Resource, then pass telemetry: { tracerProvider }, or remove ' +
      'the telemetry option to disable tracing. See ' +
      'https://duron-docs.pages.dev/docs/telemetry#migration-from-traceexporter',
  )
}

/**
 * Base configuration options for a Duron client instance.
 * These options control job fetching, concurrency, and recovery behavior.
 */
export interface BaseOptionsInput {
  /**
   * Unique identifier for this Duron instance.
   * Used for instance identification, heartbeat liveness, and job ownership.
   * If not provided, a random UUID will be generated.
   *
   * @example 'worker-1', 'api-server', 'background-processor'
   */
  id?: string

  /**
   * Synchronization pattern for fetching jobs from the database.
   *
   * - `'pull'`: Periodic discovery at `pullInterval`
   * - `'push'`: Availability notifications as a fast path, plus periodic discovery
   * - `'hybrid'`: Same as `'push'` (recommended)
   * - `false`: Disable automatic job fetching (use `fetch()` manually; startup recovery still runs)
   *
   * Enabled modes start one background discovery pass once the Client is running.
   *
   * @default 'hybrid'
   *
   * @example
   * ```typescript
   * // Real-time job processing with fallback polling
   * syncPattern: 'hybrid'
   *
   * // Disable auto-fetching for API-only servers
   * syncPattern: false
   * ```
   */
  syncPattern?: 'pull' | 'push' | 'hybrid' | false

  /**
   * Worker discovery cadence and failure cooldown, and (independently) pending-wait
   * reconciliation cadence/error cooldown. Wait reconciliation runs regardless of actions and
   * syncPattern, without fetching jobs. For both schedules: floor/clamp positive finite values
   * to 1–2,147,483,647; otherwise use 5000.
   *
   * @default 5000
   */
  pullInterval?: number

  /**
   * Elapsed budget in milliseconds for each admitted wait-result read chain.
   * Integer 1–2,147,483,647; no disable value. Not the caller's waiting timeout.
   * Outstanding reads retain capacity after expiry until actual cleanup settles.
   * @default 5000
   */
  waitReadTimeout?: number

  /**
   * Automatic claim ceiling B and the default `fetch()` batch.
   * Automatic discovery claims only while fewer than B claimed jobs are outstanding locally
   * (queued, running or finalizing), and claims at most B jobs at once. Each notification
   * hint adds one job to the pending automatic demand; startup and periodic checks make it
   * open-ended. A claim that comes back full while demand remains is followed by another
   * claim, so a backlog keeps draining between periodic checks. For the ceiling, positive
   * finite values are floored/clamped to 1–Number.MAX_SAFE_INTEGER; otherwise 10. Manual
   * `fetch()` batches are passed unchanged and may exceed B. Distinct from
   * `actionConcurrencyLimit` and SQL group limits.
   *
   * @default 10
   */
  batchSize?: number

  /**
   * Maximum number of jobs that can run concurrently per action.
   * This controls the concurrency limit for each action's internal queue.
   * Use this to prevent any single action from consuming all resources.
   *
   * @default 100
   */
  actionConcurrencyLimit?: number

  /**
   * Maximum number of jobs that can run concurrently per action name and group key.
   * Jobs of one action with the same group key share this limit.
   * This is the default value; it can be overridden per-job using `action.groups.concurrency`.
   *
   * @default 10
   *
   * @example
   * ```typescript
   * // Limit concurrent jobs per user to 2
   * groupConcurrencyLimit: 2
   * ```
   */
  groupConcurrencyLimit?: number

  /**
   * Whether to run database migrations on startup.
   * When enabled, Duron will automatically apply pending migrations when the adapter starts.
   * Disable this if you manage migrations separately or use a read-only database connection.
   *
   * @default true
   */
  migrateOnStart?: boolean

  /**
   * Whether to recover stuck jobs on startup.
   * Stuck jobs are jobs that were marked as active but the process that owned them
   * is no longer running (e.g., after a crash or restart).
   * These jobs will be reset to 'created' status so they can be picked up again.
   * Every recovery Duron runs for this Client (this one and periodic ones) also rescues jobs
   * with this Client's id that it does not hold locally, such as jobs a previous process with
   * this id left active. With this option false and `recoverJobsInterval` 0, Duron runs no
   * recovery, and a direct `database.recoverJobs()` call skips this Client's own id.
   *
   * @default true
   */
  recoverJobsOnStart?: boolean

  /**
   * Interval in milliseconds between heartbeat updates.
   * Each instance periodically upserts a liveness record in the `clients` table.
   * Other instances use this to detect crashed owners during recovery.
   *
   * @default 5000
   */
  heartbeatInterval?: number

  /**
   * Milliseconds after which a client without a heartbeat is considered dead.
   * A dead client's active jobs are recovered (requeued or failed if expired).
   * Should be at least 3x heartbeatInterval to tolerate missed beats.
   *
   * @default 15000
   */
  heartbeatTimeout?: number

  /**
   * Interval in milliseconds between job recovery runs.
   * Recovery checks for expired or stuck jobs and handles them appropriately.
   * Set to `0` to disable periodic recovery (only runs on startup).
   * Runs inside worker discovery once strictly more than this many monotonic milliseconds
   * have elapsed since startup recovery success or the last attempt's settlement (without one,
   * the first discovery turn recovers). A failed attempt skips that turn's claim only.
   * It runs while this Client's jobs are running and does not pause claiming. It rescues other
   * workers' abandoned jobs and this Client's own active jobs that it no longer holds (for
   * example after a rejected cancel or final write), and never touches a job this Client holds
   * locally (claimed, queued, running or finalizing). A direct `database.recoverJobs()` call
   * cannot see the held jobs, so it skips this Client's own id.
   *
   * @default 60000
   */
  recoverJobsInterval?: number

  /**
   * Budget in milliseconds of each phase of `stop()`: startup settlement, the drain of
   * admitted work (running handlers and steps, their final writes and the release of jobs
   * that did not finish), database cleanup and the close of owned connections. A phase that
   * exceeds it makes `stop()` reject. It applies to this Client's adapter. An integer from 1
   * to 2147483647.
   *
   * @default 5000
   */
  shutdownTimeout?: number
}

const BaseOptionsSchema = z.object({
  id: z.optional(z.string()),
  syncPattern: z._default(
    z.union([z.literal('pull'), z.literal('push'), z.literal('hybrid'), z.literal(false)]),
    'hybrid',
  ),
  pullInterval: z._default(z.number(), 5_000),
  waitReadTimeout: z._default(
    z.number().check(z.int(), z.minimum(1), z.maximum(2_147_483_647)),
    5_000,
  ),
  batchSize: z._default(z.number(), 10),
  actionConcurrencyLimit: z._default(z.number(), 100),
  groupConcurrencyLimit: z._default(z.number(), 10),
  migrateOnStart: z._default(z.boolean(), true),
  recoverJobsOnStart: z._default(z.boolean(), true),
  heartbeatInterval: z._default(z.number(), 5000),
  heartbeatTimeout: z._default(z.number(), 15000),
  recoverJobsInterval: z._default(z.number(), 60_000),
  shutdownTimeout: z._default(
    z.number().check(z.int(), z.minimum(1), z.maximum(2_147_483_647)),
    DEFAULT_SHUTDOWN_TIMEOUT,
  ),
})

// Compile-time check: ensure BaseOptionsInput is assignable to the Zod schema's input type
type _EnsureBaseOptionsCompatible =
  BaseOptionsInput extends z.input<typeof BaseOptionsSchema>
    ? true
    : 'ERROR: BaseOptionsInput does not match Zod schema input type'

declare const _baseOptionsCheck: _EnsureBaseOptionsCompatible
const _checkOptions: _EnsureBaseOptionsCompatible = true

/**
 * Options for configuring a Duron client instance.
 *
 * @template TActions - Record of action definitions keyed by action name
 * @template TVariables - Type of variables available to actions
 */
export interface ClientOptions<
  TActions extends Record<string, Action<any, any, TVariables>>,
  TVariables = Record<string, unknown>,
> extends BaseOptionsInput {
  /**
   * The database adapter to use for storing jobs and steps.
   * Required.
   */
  database: Adapter

  /**
   * A record of action definitions, where each key is the action name.
   * Required.
   */
  actions?: TActions

  /**
   * Logger instance or log level for logging events and errors.
   * Can be a pino Logger instance or a log level string ('fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent').
   * If not provided, defaults to 'error' level.
   */
  logger?: Logger | 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent'

  /**
   * Variables available to all actions via the context.
   * These can be accessed in action handlers using `ctx.var`.
   */
  variables?: TVariables

  /**
   * Optional telemetry configuration for observability.
   * Without this option, telemetry is disabled: Duron uses a no-op tracer and
   * does not fall back to the global OpenTelemetry tracer provider.
   *
   * @example
   * ```typescript
   * const provider = new TracerProvider({
   *   resource: resourceFromAttributes({ 'service.name': 'my-service' }),
   *   spanProcessors: [new BatchSpanProcessor({ exporter: new OTLPTraceExporter() })],
   * })
   * telemetry: { tracerProvider: provider }
   * ```
   */
  telemetry?: TelemetryOptions
}

interface FetchOptions {
  batchSize?: number
}

/**
 * Client is the main entry point for Duron.
 * Manages job execution, action handling, and database operations.
 *
 * @template TActions - Record of action definitions keyed by action name
 * @template TVariables - Type of variables available to actions
 */
export class Client<
  TActions extends Record<string, Action<any, any, TVariables>>,
  TVariables = Record<string, unknown>,
> {
  #options: z.infer<typeof BaseOptionsSchema>
  #id: string
  #actions: TActions | null
  #database: Adapter
  #tracer: Tracer
  #tracerProvider: TracerProvider
  #variables: Record<string, unknown>
  #logger: Logger
  #lifecycle: Lifecycle
  #stopping: Promise<boolean> | null = null
  #heartbeatTimer: NodeJS.Timeout | null = null
  /** performance.now() of the next scheduled heartbeat (see #heartbeatWhileDraining). */
  #heartbeatDueAt = 0
  #discovery: WorkerDiscovery | null = null
  #cancellation: LocalCancellation
  #actionManagers = new Map<string, ActionManager<Action<any, any, any>>>()
  /** Job ids held locally from dispatch until actual local settlement (see `#hold`). */
  #held = new Map<string, number>()
  #mockInputSchemas = new Map<string, any>()
  #waits: WaitManager
  #jobStatusListenerSetup = false
  #pushListenerSetup = false
  #jobStatusListener:
    | ((event: { jobId: string; status: JobStatus | 'retried'; clientId: string }) => Promise<void>)
    | null = null
  #pushListener: (() => void) | null = null

  // ============================================================================
  // Constructor
  // ============================================================================

  /**
   * Create a new Duron Client instance.
   *
   * Use one adapter instance per Client: Clients on one adapter would share its client id,
   * its liveness row and its lifecycle, and each one's recovery would requeue the other's
   * running jobs.
   *
   * @param options - Configuration options for the client
   * @throws {TypeError} When another Client already uses `options.database`.
   */
  constructor(options: ClientOptions<TActions, TVariables>) {
    if (usedByClient(options.database)) {
      throw new TypeError(
        'This adapter is already used by another Client. Create one adapter instance per ' +
          'Client: Clients on one adapter share its client id and lifecycle.',
      )
    }
    // Every fallible step (option checks, logger and tracer creation, which can run
    // application code) comes before the first side effect on the adapter, so a constructor
    // that throws leaves the adapter unbound, with its id, logger and lifecycle unchanged.
    const telemetry = assertTelemetryOptions(options.telemetry)
    this.#options = BaseOptionsSchema.parse(options)
    this.#id = options.id ?? globalThis.crypto.randomUUID()
    this.#actions = options.actions ?? null
    this.#variables = options?.variables ?? {}
    this.#logger = this.#normalizeLogger(options?.logger)
    // Telemetry is scoped to this client: the tracer comes from the provider the
    // application passed in. Without one, a ProxyTracerProvider with no delegate
    // gives a no-op tracer. It never reads the global tracer provider.
    const tracerProvider = telemetry?.tracerProvider ?? new ProxyTracerProvider()
    this.#tracerProvider = tracerProvider
    this.#tracer = tracerProvider.getTracer(TRACER_NAME)

    // Side effects from here on.
    this.#database = options.database
    this.#lifecycle = lifecycleFor(this.#database)
    this.#lifecycle.shutdownTimeout = this.#options.shutdownTimeout
    this.#lifecycle.onQuiesce(() => this.#quiesce())
    this.#database.setId(this.#id)
    markClientAdapter(this.#database)
    this.#database.setLogger(this.#logger)
    this.#cancellation = new LocalCancellation(this)
    if (this.#actions) {
      const actions = this.#actions
      this.#discovery = new WorkerDiscovery({
        lifecycle: this.#lifecycle,
        logger: this.#logger,
        automatic: this.#options.syncPattern !== false,
        pullInterval: this.#options.pullInterval,
        batchSize: this.#options.batchSize,
        recoverJobsInterval: this.#options.recoverJobsInterval,
        // Automatic and manual discovery call the Adapter's public methods directly.
        recover: () =>
          recoverJobsForClient(
            this.#database,
            {
              checksums: Object.values(actions).map((action) => action.checksum),
              staleTimeoutMs: this.#options.heartbeatTimeout,
            },
            this.#heldJobIds(),
          ),
        claim: (batch) => this.#claim(batch),
      })
    }
    this.#waits = new WaitManager(
      this.#database,
      this.#lifecycle,
      this.#logger,
      this.#options.pullInterval,
      this.#options.waitReadTimeout,
      (id) => this.getJobStatus(id),
      (id) => this.getJobById(id),
      () =>
        this.getJobStatus === Client.prototype.getJobStatus &&
        this.getJobById === Client.prototype.getJobById &&
        this.start === Client.prototype.start,
    )
  }

  #normalizeLogger(
    logger?: Logger | 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent',
  ): Logger {
    let pinoInstance: Logger | null = null
    if (!logger) {
      pinoInstance = pino({ level: 'error' })
    } else if (typeof logger === 'string') {
      pinoInstance = pino({ level: logger })
    } else {
      pinoInstance = logger
    }
    return pinoInstance.child({ duron: this.#id })
  }

  // ============================================================================
  // Public API Methods
  // ============================================================================

  get logger() {
    return this.#logger
  }

  /**
   * Get the OpenTelemetry tracer for creating custom spans.
   * Always returns a tracer - it's a no-op tracer when no `telemetry.tracerProvider` is configured.
   */
  get tracer(): Tracer {
    return this.#tracer
  }

  /**
   * Get the database adapter instance.
   */
  get database(): Adapter {
    return this.#database
  }

  /**
   * Get the current configuration of this Duron instance.
   *
   * @returns Configuration object including options, actions, and variables
   */
  getConfig() {
    return {
      ...this.#options,
      actions: this.#actions,
      variables: this.#variables,
    }
  }

  /**
   * Run an action by creating a new job.
   *
   * @param actionName - Name of the action to run
   * @param input - Input data for the action (validated against action's input schema if provided)
   * @returns Promise resolving to the created job ID
   * @throws Error if action is not found or job creation fails
   */
  async runAction<TActionName extends keyof TActions>(
    actionName: TActionName,
    input?: NonNullable<TActions[TActionName]['input']> extends StandardSchemaV1
      ? StandardSchemaV1.InferInput<NonNullable<TActions[TActionName]['input']>>
      : never,
  ): Promise<string> {
    return this.#lifecycle.run(async () => {
      await this.start()
      this.#lifecycle.assertContinuation()

      const action = this.#actions?.[actionName]
      if (!action) {
        throw new Error(`Action ${String(actionName)} not found`)
      }

      // Validate input if schema is provided
      let validatedInput: any = input ?? {}
      if (action.input) {
        validatedInput = await validateSchema(action.input, validatedInput)
      }

      // Determine groupKey and concurrency limit using concurrency handler or defaults
      const concurrencyCtx: ConcurrencyHandlerContext<typeof action.input, TVariables> = {
        input: validatedInput,
        var: this.#variables as TVariables,
      }

      let groupKey = '@default'
      if (action.groups?.groupKey) {
        groupKey = await action.groups.groupKey(concurrencyCtx)
      }

      let concurrencyLimit = this.#options.groupConcurrencyLimit
      if (action.groups?.concurrency) {
        concurrencyLimit = await action.groups.concurrency(concurrencyCtx)
      }

      // Calculate description if provided
      let description: string | null = null
      if (action.description) {
        description = await action.description(concurrencyCtx)
      }

      this.#lifecycle.assertContinuation()

      // Create job in database
      const jobId = await this.#database.createJob({
        queue: action.name,
        groupKey,
        input: validatedInput,
        timeoutMs: action.expire,
        checksum: action.checksum,
        concurrencyLimit,
        concurrencyStepLimit: action.steps.concurrency,
        description,
      })

      if (!jobId) {
        throw new Error(`Failed to create job for action ${String(actionName)}`)
      }

      this.#logger.debug(
        { jobId, actionName: String(actionName), groupKey },
        '[Duron] Action sent/created',
      )

      return jobId
    })
  }

  /**
   * Run an action and wait for its completion.
   * This is a convenience method that combines `runAction` and `waitForJob`.
   *
   * @param actionName - Name of the action to run
   * @param input - Input data for the action (validated against action's input schema if provided)
   * @param options - Options including abort signal and timeout
   * @returns Promise resolving to the job result with typed input and output
   * @throws Error if action is not found, job creation fails, job is cancelled, or operation is aborted
   * @throws WaitReadTimeoutError if the first wait read exceeds `waitReadTimeout`, or
   * WaitReadFailedError if it fails; the job may exist and is not cancelled
   */
  async runActionAndWait<TActionName extends keyof TActions>(
    actionName: TActionName,
    input?: NonNullable<TActions[TActionName]['input']> extends StandardSchemaV1
      ? StandardSchemaV1.InferInput<NonNullable<TActions[TActionName]['input']>>
      : never,
    options?: {
      /**
       * AbortSignal to cancel the operation. If aborted, the job will be cancelled and the promise will reject.
       */
      signal?: AbortSignal
      /**
       * Timeout in milliseconds. If the job doesn't complete within this time, the job will be cancelled and the promise will reject.
       */
      timeout?: number
    },
  ): Promise<TypedJobResult<TActions[TActionName]>> {
    return this.#lifecycle.run(async () => {
      // Check if already aborted before starting
      if (options?.signal?.aborted) {
        throw new Error('Operation was aborted')
      }

      // Create the job
      const jobId = await this.runAction(actionName, input)
      if (!this.#lifecycle.accepting) throw new Error('Client is not accepting work')

      // Set up abort handler to cancel the job if signal is aborted
      let abortHandler: (() => void) | undefined
      if (options?.signal) {
        abortHandler = () => {
          this.cancelJob(jobId).catch((err) => {
            this.#logger.error({ err, jobId }, '[Duron] Error cancelling job on abort')
          })
        }
        options.signal.addEventListener('abort', abortHandler, { once: true })
      }

      // Set up timeout handler to cancel the job if timeout is reached
      let timeoutId: NodeJS.Timeout | undefined
      let timeoutAbortController: AbortController | undefined
      if (options?.timeout) {
        timeoutAbortController = new AbortController()
        timeoutId = setTimeout(() => {
          timeoutAbortController!.abort()
          this.cancelJob(jobId).catch((err) => {
            this.#logger.error({ err, jobId }, '[Duron] Error cancelling job on timeout')
          })
        }, options.timeout)
      }

      try {
        // Combine signals if both are provided
        let waitSignal: AbortSignal | undefined
        if (options?.signal && timeoutAbortController) {
          waitSignal = AbortSignal.any([options.signal, timeoutAbortController.signal])
        } else if (options?.signal) {
          waitSignal = options.signal
        } else if (timeoutAbortController) {
          waitSignal = timeoutAbortController.signal
        }

        // Wait for the job to complete
        const outcome = await this.#waitOutcome(jobId, { signal: waitSignal })
        const job = outcome.result

        // Clean up
        if (timeoutId) {
          clearTimeout(timeoutId)
        }
        if (options?.signal && abortHandler) {
          options.signal.removeEventListener('abort', abortHandler)
        }

        // Handle null result (aborted or timed out)
        if (!job) {
          if (options?.signal?.aborted) {
            throw new Error('Operation was aborted')
          }
          if (timeoutAbortController?.signal.aborted) {
            throw new Error('Operation timed out')
          }
          // The first read gave up or failed: the job may exist, so do not report it missing.
          if (outcome.reason === 'read-expired') {
            throw new WaitReadTimeoutError(jobId, this.#options.waitReadTimeout)
          }
          if (outcome.reason === 'read-failed') {
            throw new WaitReadFailedError(jobId, { cause: outcome.error })
          }
          // The Client stopped while waiting: the usual stop-gate refusal.
          if (outcome.reason === 'stop') throw new Error('Lifecycle is not accepting work')
          throw new Error('Job not found')
        }

        // Handle cancelled job
        if (job.status === JOB_STATUS_CANCELLED) {
          if (options?.signal?.aborted) {
            throw new Error('Operation was aborted')
          }
          if (timeoutAbortController?.signal.aborted) {
            throw new Error('Operation timed out')
          }
          throw new Error('Job was cancelled')
        }

        // Handle failed job
        if (job.status === JOB_STATUS_FAILED) {
          const errorMessage = job.error?.message ?? 'Job failed'
          const error = new Error(errorMessage)
          if (job.error?.stack) {
            error.stack = job.error.stack
          }
          throw error
        }

        // Return the job result with typed input/output
        return job as TypedJobResult<TActions[TActionName]>
      } catch (err) {
        // Clean up on error
        if (timeoutId) {
          clearTimeout(timeoutId)
        }
        if (options?.signal && abortHandler) {
          options.signal.removeEventListener('abort', abortHandler)
        }
        throw err
      }
    })
  }

  /**
   * Fetch and process jobs from the database.
   * Concurrency limits are determined from the latest job created for each groupKey.
   * Calls are served one at a time with automatic discovery; a call may wait behind an
   * admitted chain (including a due recovery) or a failure cooldown. It returns after its claim,
   * not after the claimed handlers finish. Without actions it returns [] without claiming.
   * Rejects when the Client did not start (`start()` resolved `false`), instead of waiting
   * for a discovery that never runs.
   *
   * @param [options.batchSize] - Maximum number of jobs to fetch in this batch (defaults to `batchSize` from client options)
   * @returns Promise resolving to the array of fetched jobs
   */
  async fetch(options: FetchOptions = {}) {
    return this.#lifecycle.run(async () => {
      const started = await this.start()

      if (!this.#discovery) {
        return []
      }
      if (!started) {
        // Stop began (start() declines then): the usual stop-gate refusal.
        if (!this.#lifecycle.accepting) throw new Error('Lifecycle is not accepting work')
        throw new Error('Client is not started: start() resolved false')
      }

      return this.#discovery.fetch(options.batchSize ?? this.#options.batchSize)
    })
  }

  /**
   * Cancel a job by its ID.
   *
   * - Running on this Client (handler started, including its finalization): aborts it in memory
   *   and returns `true`; the job writes its own cancellation when it settles.
   * - Otherwise: issues this call's own `Adapter.cancelJob` and returns `false`, even when the
   *   database cancellation succeeds. Its rejection propagates to this caller only.
   *
   * A job this Client has claimed but not started (claim reply pending, or queued behind
   * `actionConcurrencyLimit`) never starts its handler once such a call is admitted, even if the
   * write is rejected; nothing retries or replays it. A job a rejected write left active is
   * rescued by this Client's next startup or periodic recovery once it is no longer held
   * locally: requeued, or archived as failed if expired (see `recoverJobsInterval`). Jobs
   * running on another Client keep running until their next write finds the job inactive.
   *
   * @param jobId - The ID of the job to cancel
   * @returns Promise resolving to `true` if running here and aborted, `false` otherwise
   */
  async cancelJob(jobId: string) {
    return this.#lifecycle.run(async () => {
      await this.start()
      this.#lifecycle.assertContinuation()

      let cancelled = false
      for (const manager of this.#actionManagers.values()) {
        cancelled = manager.cancelJob(jobId)
        if (cancelled) {
          break
        }
      }

      if (cancelled) return true

      // Not running: register the intent synchronously, before this call's own write.
      const settle = this.#cancellation.beginCancel(jobId)
      try {
        await this.#database.cancelJob({ jobId })
      } finally {
        settle()
      }
      return false
    })
  }

  /**
   * Retry a failed job by creating a copy of it with status 'created' and cleared output/error.
   *
   * @param jobId - The ID of the job to retry
   * @returns Promise resolving to the new job ID, or `null` if retry failed
   */
  async retryJob(jobId: string): Promise<string | null> {
    return this.#lifecycle.run(async () => {
      await this.start()
      this.#lifecycle.assertContinuation()
      return this.#database.retryJob({ jobId })
    })
  }

  /**
   * Time travel a job to restart from a specific step.
   * The job must be in completed, failed, or cancelled status.
   * Resets the job and ancestor steps to active status, deletes subsequent steps,
   * and preserves completed parallel siblings.
   *
   * @param jobId - The ID of the job to time travel
   * @param stepId - The ID of the step to restart from
   * @returns Promise resolving to `true` if time travel succeeded, `false` otherwise
   */
  async timeTravelJob(jobId: string, stepId: string): Promise<boolean> {
    return this.#lifecycle.run(async () => {
      await this.start()
      this.#lifecycle.assertContinuation()
      return this.#database.timeTravelJob({ jobId, stepId })
    })
  }

  /**
   * Delete a job by its ID.
   * Active jobs cannot be deleted.
   *
   * @param jobId - The ID of the job to delete
   * @returns Promise resolving to `true` if deleted, `false` otherwise
   */
  async deleteJob(jobId: string): Promise<boolean> {
    return this.#lifecycle.run(async () => {
      await this.start()
      this.#lifecycle.assertContinuation()
      return this.#database.deleteJob({ jobId })
    })
  }

  /**
   * Delete multiple jobs using the same filters as getJobs.
   * Active jobs cannot be deleted and will be excluded from deletion.
   *
   * @param options - Query options including filters (same as getJobs)
   * @returns Promise resolving to the number of jobs deleted
   */
  async deleteJobs(options?: GetJobsOptions): Promise<number> {
    return this.#lifecycle.run(async () => {
      await this.start()
      this.#lifecycle.assertContinuation()
      return this.#database.deleteJobs(options)
    })
  }

  // ============================================================================
  // Query Methods
  // ============================================================================

  /**
   * Get a job by its ID. Does not include step information.
   *
   * @param jobId - The ID of the job to retrieve
   * @returns Promise resolving to the job, or `null` if not found
   */
  async getJobById(jobId: string): Promise<Job | null> {
    return this.#lifecycle.run(async () => {
      await this.start()
      this.#lifecycle.assertContinuation()
      return this.#database.getJobById(jobId)
    })
  }

  /**
   * Get all matching steps for a job, ordered by created_at ASC (ties by id), without pagination.
   * Search matches step names or output; results omit output.
   * updatedAfter applies a strict millisecond boundary to every match.
   *
   * @param options - Query options including jobId, search, and updatedAfter
   * @returns Promise resolving to { steps, total }, where total is the number of matching steps
   */
  async getJobSteps(options: GetJobStepsOptions): Promise<GetJobStepsResult> {
    return this.#lifecycle.run(async () => {
      await this.start()
      this.#lifecycle.assertContinuation()
      return this.#database.getJobSteps(options)
    })
  }

  /**
   * Get jobs with pagination, filtering, and sorting.
   * Includes job output, but not step information.
   *
   * @param options - Query options including pagination, filters, and sort
   * @returns Promise resolving to jobs result with pagination info
   */
  async getJobs(options?: GetJobsOptions): Promise<GetJobsResult> {
    return this.#lifecycle.run(async () => {
      await this.start()
      this.#lifecycle.assertContinuation()
      return this.#database.getJobs(options)
    })
  }

  /**
   * Get a step by its ID with all information.
   *
   * @param stepId - The ID of the step to retrieve
   * @returns Promise resolving to the step, or `null` if not found
   */
  async getJobStepById(stepId: string): Promise<JobStep | null> {
    return this.#lifecycle.run(async () => {
      await this.start()
      this.#lifecycle.assertContinuation()
      return this.#database.getJobStepById(stepId)
    })
  }

  /**
   * Get job status and updatedAt timestamp.
   *
   * @param jobId - The ID of the job
   * @returns Promise resolving to job status result, or `null` if not found
   */
  async getJobStatus(jobId: string): Promise<JobStatusResult | null> {
    return this.#lifecycle.run(async () => {
      await this.start()
      this.#lifecycle.assertContinuation()
      return this.#database.getJobStatus(jobId)
    })
  }

  /**
   * Get job step status and updatedAt timestamp.
   *
   * @param stepId - The ID of the step
   * @returns Promise resolving to step status result, or `null` if not found
   */
  async getJobStepStatus(stepId: string): Promise<JobStepStatusResult | null> {
    return this.#lifecycle.run(async () => {
      await this.start()
      this.#lifecycle.assertContinuation()
      return this.#database.getJobStepStatus(stepId)
    })
  }

  /**
   * Wait for readable completed/failed/cancelled detail, using hints and independent reconciliation.
   * Reads share bounded capacity. Lost hints do not require worker fetching; pruned results cannot be reconstructed.
   *
   * @param jobId - The ID of the job to wait for
   * @param options - Optional configuration including timeout
   * @returns Terminal result, or null on timeout/abort, initial read failure/expiry, missing
   * detail, or when `stop()` begins while the wait is pending. A call made after `stop()`
   * began rejects (`Lifecycle is not accepting work`) instead of returning null.
   */
  async waitForJob(
    jobId: string,
    options?: {
      /**
       * Caller waiting timeout in milliseconds; expiry resolves to null without cancelling underlying SQL.
       * Defaults to no timeout (waits indefinitely).
       */
      timeout?: number
      /**
       * AbortSignal to cancel waiting. If aborted, the promise resolves to `null`.
       */
      signal?: AbortSignal
    },
  ): Promise<JobResult | null> {
    return (await this.#waitOutcome(jobId, options)).result
  }

  /** `waitForJob` with the reason the wait settled (internal; used by runActionAndWait). */
  #waitOutcome(
    jobId: string,
    options?: { timeout?: number; signal?: AbortSignal },
  ): Promise<WaitOutcome> {
    return this.#lifecycle.run(async () => {
      await this.start()
      this.#lifecycle.assertContinuation()
      if (!this.#lifecycle.accepting) return { reason: 'stop', result: null }

      // Set up the shared event listener if not already set up
      this.#setupJobStatusListener()

      // Listener and waiter registration precede the first admitted read.
      return this.#waits.waitOutcome(jobId, options)
    })
  }

  /**
   * Get action statistics including counts and last job created date.
   *
   * @returns Promise resolving to action statistics
   */
  async getActions(): Promise<GetActionsResult> {
    return this.#lifecycle.run(async () => {
      await this.start()
      this.#lifecycle.assertContinuation()
      return this.#database.getActions()
    })
  }

  /**
   * Get action metadata including input schemas and mock data.
   * This is useful for generating UI forms or mock data.
   *
   * @returns Promise resolving to action metadata
   */
  async getActionsMetadata(): Promise<Array<{ name: string; mockInput: any }>> {
    return this.#lifecycle.run(async () => {
      await this.start()
      this.#lifecycle.assertContinuation()

      if (!this.#actions) {
        return []
      }

      return Object.values(this.#actions).map((action) => {
        let mockInput = {}
        if (action.input) {
          if (!this.#mockInputSchemas.has(action.name)) {
            // Generate mock from JSON Schema if available
            const hasJsonSchema =
              '~standard' in action.input && 'jsonSchema' in (action.input as any)['~standard']
            if (hasJsonSchema) {
              try {
                const jsonSchema = (action.input as any)['~standard'].jsonSchema.input({
                  target: 'draft-2020-12',
                })
                mockInput = generateMockFromJsonSchema(jsonSchema)
              } catch {
                // Fallback to empty object if mock generation fails
                mockInput = {}
              }
            }
            this.#mockInputSchemas.set(action.name, mockInput)
          }
          mockInput = this.#mockInputSchemas.get(action.name)
        }
        return {
          name: action.name,
          mockInput,
        }
      })
    })
  }

  // ============================================================================
  // Archive Methods
  // ============================================================================

  /**
   * Get archive statistics including counts and oldest job date.
   *
   * @returns Promise resolving to archive statistics
   */
  async getArchiveStats(): Promise<ArchiveStats> {
    return this.#lifecycle.run(async () => {
      await this.start()
      this.#lifecycle.assertContinuation()
      return this.#database.getArchiveStats()
    })
  }

  /**
   * Prune archived jobs older than the specified threshold.
   *
   * @param options - Prune options including olderThan, batchSize, maxBatches
   * @returns Promise resolving to number of deleted jobs
   */
  async pruneArchive(options: PruneArchiveOptions): Promise<number> {
    return this.#lifecycle.run(async () => {
      await this.start()
      this.#lifecycle.assertContinuation()
      return this.#database.pruneArchive(options)
    })
  }

  /**
   * Truncate all archive data (jobs, steps, spans).
   * This is a destructive operation - use with caution.
   *
   * @returns Promise resolving when complete
   */
  async truncateArchive(): Promise<void> {
    return this.#lifecycle.run(async () => {
      await this.start()
      this.#lifecycle.assertContinuation()
      return this.#database.truncateArchive()
    })
  }

  // ============================================================================
  // Lifecycle Methods
  // ============================================================================

  /**
   * Start the Duron instance.
   * Initializes the database, recovers stuck jobs, and sets up sync patterns.
   *
   * @returns Promise resolving to `true` if started successfully, `false` otherwise
   */
  async start(): Promise<boolean> {
    const started = await this.#lifecycle.start(
      this,
      async () => {
        if (!(await this.#database.start()) || !this.#lifecycle.accepting) return false
        await this.#database.heartbeat()
        if (!this.#lifecycle.accepting) return false
        if (this.#actions && this.#options.recoverJobsOnStart) {
          await recoverJobsForClient(
            this.#database,
            {
              checksums: Object.values(this.#actions).map((action) => action.checksum),
              staleTimeoutMs: this.#options.heartbeatTimeout,
            },
            this.#heldJobIds(),
          )
          if (!this.#lifecycle.accepting) return false
          this.#discovery?.anchorRecovery()
        }
        this.#scheduleHeartbeat()
        if (this.#actions) {
          if (this.#options.syncPattern === 'push' || this.#options.syncPattern === 'hybrid')
            this.#setupPushListener()
        }
        return true
      },
      () => this.stop(),
    )
    // Worker discovery is admitted only once the Client is running.
    if (started && this.#lifecycle.accepting) this.#discovery?.start()
    return started
  }

  /** Quiesce synchronously, then preserve public Adapter.stop override dispatch. */
  async stop(): Promise<boolean> {
    if (this.#stopping) {
      // Awaited inside a handler or step: the drain must not wait for that caller.
      this.#lifecycle.excludeCallerFromDrain()
      return this.#stopping
    }
    this.#stopping = Promise.resolve()
      .then(() => this.#database.stop())
      .finally(() => {
        this.#stopping = null
      })
    this.#lifecycle.quiesce()
    return this.#stopping
  }

  #quiesce(): Promise<void> {
    const beating = this.#heartbeatTimer !== null
    if (this.#heartbeatTimer) {
      clearTimeout(this.#heartbeatTimer)
      this.#heartbeatTimer = null
    }
    this.#discovery?.stop()
    if (this.#jobStatusListener) {
      this.#database.off('job-status-changed', this.#jobStatusListener)
      this.#jobStatusListener = null
      this.#jobStatusListenerSetup = false
    }
    if (this.#pushListener) {
      this.#database.off('job-available', this.#pushListener)
      this.#pushListener = null
      this.#pushListenerSetup = false
    }
    this.#waits.stop()
    const stopped = Promise.all(
      [...this.#actionManagers.values()].map((manager) => manager.stop()),
    ).then(() => undefined)
    if (!beating) return stopped
    const stopBeating = this.#heartbeatWhileDraining()
    return stopped.finally(stopBeating)
  }

  /**
   * Keep this Client's liveness while stop() drains its jobs: until each job is completed,
   * failed, cancelled or released. Other workers' recovery requeues the active jobs of a
   * client whose last heartbeat is older than `heartbeatTimeout`, so without it a drain
   * longer than that would let another worker run a job whose handler still runs here.
   * The beats run in the quiesce hook's operation context, which the drain waits for. A beat
   * is never issued once the drain phase ends (the lifecycle rejects it), so a job whose
   * handler does not settle within `shutdownTimeout` is left to recovery once database
   * cleanup removes the liveness record. Returns a function that stops the beats.
   */
  #heartbeatWhileDraining(): () => void {
    const inQuiesce = AsyncLocalStorage.snapshot()
    let timer: NodeJS.Timeout | null = null
    let stopped = false
    // The first beat keeps the cadence of the periodic heartbeat that quiesce cleared.
    let delay = Math.max(0, this.#heartbeatDueAt - performance.now())
    const schedule = () => {
      if (stopped || !this.#lifecycle.ordinaryOpen) return
      timer = setTimeout(() => {
        timer = null
        inQuiesce(() => {
          if (stopped || !this.#lifecycle.ordinaryOpen) return
          this.#database.heartbeat().then(schedule, (error: unknown) => {
            if (this.#lifecycle.ordinaryOpen) {
              this.#logger.error({ error }, '[Duron] Heartbeat during stop failed')
            }
            schedule()
          })
        })
      }, delay)
      delay = this.#options.heartbeatInterval
      // The drain itself keeps the process alive while there is work to wait for.
      timer.unref?.()
    }
    schedule()
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
      timer = null
    }
  }

  // ============================================================================
  // Private Methods
  // ============================================================================

  /**
   * Set up the shared event listener for job-status-changed events.
   * This listener is shared across all waitForJob calls to avoid multiple listeners.
   */
  #setupJobStatusListener() {
    if (this.#jobStatusListenerSetup || !this.#lifecycle.accepting) {
      return
    }

    this.#jobStatusListenerSetup = true

    this.#jobStatusListener = async (event) => {
      this.#waits.hint(event.jobId)
    }

    this.#database.on('job-status-changed', this.#jobStatusListener)
  }

  /**
   * Execute a job by finding its action and queuing it with the appropriate ActionManager.
   *
   * @param job - The job to execute
   * @returns Actual local settlement (queued, running and finalizing work). Never rejects.
   */
  #executeJob(job: Job, token: FetchToken): Promise<void> {
    // Cancelled while this claim's reply was pending: suppress only, never write again.
    const suppressed = this.#cancellation.suppressClaim(job.id, token)
    if (suppressed) {
      this.#logger.debug({ jobId: job.id }, `[Duron] Cancelled job ${job.id} not dispatched`)
      return suppressed
    }

    if (!this.#actions) {
      return Promise.resolve()
    }
    if (!this.#lifecycle.accepting) {
      // Claimed, but stop began before dispatch: no handler starts, return it to the queue.
      return this.#database.releaseJob({ jobId: job.id }).then(
        () => undefined,
        (error: unknown) => {
          this.#logger.warn({ error, jobId: job.id }, `[Duron] Could not release job ${job.id}`)
        },
      )
    }

    const action = Object.values(this.#actions).find((a) => a.name === job.actionName)
    if (!action) {
      const error = {
        name: 'ActionNotFoundError',
        message: `Action "${job.actionName}" not found for job ${job.id}`,
      }
      this.#logger.warn(
        { jobId: job.id, actionName: job.actionName },
        `[Duron] Action not found for job ${job.id}`,
      )
      return this.#lifecycle
        .run(() => this.#database.failJob({ jobId: job.id, error }))
        .then(
          () => undefined,
          (dbError: unknown) => {
            this.#logger.error(
              { error: dbError, jobId: job.id },
              `[Duron] Error failing job ${job.id}`,
            )
          },
        )
    }

    // Get or create ActionManager for this action
    let actionManager = this.#actionManagers.get(action.name)
    if (!actionManager) {
      actionManager = new ActionManager({
        action,
        database: this.#database,
        tracer: this.#tracer,
        tracerProvider: this.#tracerProvider,
        variables: this.#variables,
        logger: this.#logger,
        concurrencyLimit: this.#options.actionConcurrencyLimit,
        cancellation: this.#cancellation,
      })
      this.#actionManagers.set(action.name, actionManager)
    }

    // Queue job execution; fastq may start the worker synchronously inside push.
    this.#cancellation.markQueued(job.id)
    const queued = actionManager.push(job)
    queued.done.catch((err) => {
      // Only log unexpected errors (not cancellation/timeout which are handled elsewhere)
      this.#logger.error(
        { err, jobId: job.id, actionName: action.name },
        `[Duron] Error executing job ${job.id} for action ${action.name}`,
      )
    })
    return queued.settled
  }

  /**
   * Issue one Adapter.fetch, bound to its own token from immediately before the call until its
   * returned jobs were dispatched or dropped (or the call rejected).
   */
  async #claim(batch: number): Promise<ClaimedBatch> {
    const token = this.#cancellation.issueFetch()
    let jobs: Job[]
    try {
      jobs = await this.#database.fetch({ batch })
    } catch (error) {
      this.#cancellation.releaseFetch(token)
      throw error
    }
    return {
      jobs,
      dispatch: (job) => this.#hold(job.id, () => this.#executeJob(job, token)),
      release: () => this.#cancellation.releaseFetch(token),
    }
  }

  /** Count `jobId` as held locally from dispatch until its actual local settlement. */
  #hold(jobId: string, dispatch: () => Promise<void>): Promise<void> {
    this.#held.set(jobId, (this.#held.get(jobId) ?? 0) + 1)
    const release = () => {
      const count = (this.#held.get(jobId) ?? 1) - 1
      if (count > 0) this.#held.set(jobId, count)
      else this.#held.delete(jobId)
    }
    let settlement: Promise<void>
    try {
      settlement = dispatch()
    } catch (error) {
      release()
      throw error
    }
    return settlement.finally(release)
  }

  /**
   * The job ids recovery must leave alone: every job this Client holds locally (claimed,
   * queued, running or finalizing, including a timed-out handler that still runs). Recovery
   * rescues this Client's other own active jobs. `null` (skip the own id entirely) while a
   * Client claim's reply is pending, because its jobs are not dispatched yet. Worker discovery
   * runs recovery and claims one after the other, so its recoveries always get the list.
   */
  #heldJobIds(): string[] | null {
    return this.#cancellation.claimPending ? null : [...this.#held.keys()]
  }

  /**
   * Schedule the next heartbeat. Uses recursive setTimeout (not setInterval)
   * to avoid overlapping calls if a heartbeat is slow.
   */
  #scheduleHeartbeat() {
    if (!this.#lifecycle.accepting) {
      return
    }

    this.#heartbeatDueAt = performance.now() + this.#options.heartbeatInterval
    this.#heartbeatTimer = setTimeout(() => {
      if (!this.#lifecycle.accepting) return
      // A root context: each beat schedules the next, so they must not link into a chain.
      void this.#lifecycle
        .run(
          async () => {
            try {
              await this.#database.heartbeat()
            } catch (error) {
              this.#logger.error({ error }, '[Duron] Periodic heartbeat failed')
            }
            this.#scheduleHeartbeat()
          },
          { root: true },
        )
        .catch((error: unknown) => {
          this.#logger.error({ error }, '[Duron] Heartbeat callback failed')
        })
    }, this.#options.heartbeatInterval)
  }

  /**
   * Setup the push listener for database notifications.
   * Each 'job-available' hint adds one job of demand to worker discovery.
   */
  #setupPushListener() {
    if (this.#pushListenerSetup || !this.#lifecycle.accepting) {
      return
    }

    this.#pushListenerSetup = true

    this.#pushListener = () => {
      this.#discovery?.request('hint')
    }

    this.#database.on('job-available', this.#pushListener)
  }
}

// ============================================================================
// JSON Schema Mock Generator
// ============================================================================

/**
 * Generate mock data from a JSON Schema object.
 * Simple implementation covering common types for dashboard preview.
 */
function generateMockFromJsonSchema(schema: any): any {
  if (!schema || typeof schema !== 'object') {
    return {}
  }

  // Handle enum
  if (schema.enum && schema.enum.length > 0) {
    return schema.enum[0]
  }

  // Handle const
  if ('const' in schema) {
    return schema.const
  }

  // Handle type
  switch (schema.type) {
    case 'string':
      if (schema.format === 'email') return 'user@example.com'
      if (schema.format === 'date') return '2024-01-01'
      if (schema.format === 'date-time') return '2024-01-01T00:00:00Z'
      if (schema.format === 'uri') return 'https://example.com'
      if (schema.format === 'uuid') return '00000000-0000-0000-0000-000000000000'
      return 'string'
    case 'number':
    case 'integer':
      return schema.minimum ?? 0
    case 'boolean':
      return false
    case 'array':
      return []
    case 'object':
      return generateObjectMock(schema)
    default:
      // Handle anyOf/oneOf
      if (schema.anyOf && schema.anyOf.length > 0) {
        return generateMockFromJsonSchema(schema.anyOf[0])
      }
      if (schema.oneOf && schema.oneOf.length > 0) {
        return generateMockFromJsonSchema(schema.oneOf[0])
      }
      return {}
  }
}

function generateObjectMock(schema: any): any {
  const result: any = {}
  if (!schema.properties) return result

  for (const [key, propSchema] of Object.entries(schema.properties)) {
    result[key] = generateMockFromJsonSchema(propSchema)
  }
  return result
}
