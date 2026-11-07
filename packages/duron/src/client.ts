import { type Span, type Tracer, trace } from '@opentelemetry/api'
import { resourceFromAttributes } from '@opentelemetry/resources'
import {
  BatchSpanProcessor,
  type SpanExporter,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace-base'
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node'
import { ATTR_SERVICE_NAME } from '@opentelemetry/semantic-conventions'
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
import {
  JOB_STATUS_CANCELLED,
  JOB_STATUS_COMPLETED,
  JOB_STATUS_FAILED,
  type JobStatus,
} from './constants.js'
import { type Lifecycle, lifecycleFor } from './lifecycle.js'
import { validateSchema } from './standard-schema.js'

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
 * Uses OpenTelemetry SDK for tracing.
 */
export interface TelemetryOptions {
  /**
   * Span exporter(s) to send completed spans to an external OTel collector.
   * Accepts a single exporter or an array of exporters.
   * Each exporter is wrapped in a BatchSpanProcessor.
   */
  traceExporter?: SpanExporter | SpanExporter[]

  /**
   * Service name for OpenTelemetry resource.
   * @default 'duron'
   */
  serviceName?: string

  /**
   * Delay in milliseconds between batch exports.
   * @default 5000
   */
  batchDelayMs?: number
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
   * - `'pull'`: Periodically poll the database for new jobs at `pullInterval`
   * - `'push'`: Listen for database notifications when jobs are available (real-time)
   * - `'hybrid'`: Use both pull and push patterns (recommended for reliability)
   * - `false`: Disable automatic job fetching (use `fetch()` manually)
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
   * Interval in milliseconds between pull operations when using `'pull'` or `'hybrid'` sync pattern.
   * Lower values mean faster job pickup but more database queries.
   *
   * @default 5000
   */
  pullInterval?: number

  /**
   * Maximum number of jobs to fetch in a single batch from the database.
   * Higher values reduce database round-trips but may increase memory usage.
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
   * Maximum number of jobs that can run concurrently per group key.
   * Jobs with the same group key will respect this limit.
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
   *
   * @default 60000
   */
  recoverJobsInterval?: number
}

const BaseOptionsSchema = z.object({
  id: z.optional(z.string()),
  syncPattern: z._default(
    z.union([z.literal('pull'), z.literal('push'), z.literal('hybrid'), z.literal(false)]),
    'hybrid',
  ),
  pullInterval: z._default(z.number(), 5_000),
  batchSize: z._default(z.number(), 10),
  actionConcurrencyLimit: z._default(z.number(), 100),
  groupConcurrencyLimit: z._default(z.number(), 10),
  migrateOnStart: z._default(z.boolean(), true),
  recoverJobsOnStart: z._default(z.boolean(), true),
  heartbeatInterval: z._default(z.number(), 5000),
  heartbeatTimeout: z._default(z.number(), 15000),
  recoverJobsInterval: z._default(z.number(), 60_000),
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
   * Uses OpenTelemetry SDK for tracing.
   *
   * @example
   * ```typescript
   * // Export to external systems (e.g., OTLP)
   * telemetry: { traceExporter: new OTLPTraceExporter() }
   *
   * // Multiple exporters
   * telemetry: { traceExporter: [new OTLPTraceExporter(), myCustomExporter] }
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
  #variables: Record<string, unknown>
  #logger: Logger
  #lifecycle: Lifecycle
  #stopping: Promise<boolean> | null = null
  #pullInterval: NodeJS.Timeout | null = null
  #heartbeatTimer: NodeJS.Timeout | null = null
  #lastRecoveryAt: number = 0
  #actionManagers = new Map<string, ActionManager<Action<any, any, any>>>()
  #mockInputSchemas = new Map<string, any>()
  #pendingJobWaits = new Map<
    string,
    Set<{
      resolve: (result: JobResult | null) => void
      timeoutId?: NodeJS.Timeout
      signal?: AbortSignal
      abortHandler?: () => void
    }>
  >()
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
   * @param options - Configuration options for the client
   */
  constructor(options: ClientOptions<TActions, TVariables>) {
    this.#options = BaseOptionsSchema.parse(options)
    this.#id = options.id ?? globalThis.crypto.randomUUID()
    this.#database = options.database
    this.#lifecycle = lifecycleFor(this.#database)
    this.#lifecycle.onQuiesce(() => this.#quiesce())
    this.#actions = options.actions ?? null
    this.#variables = options?.variables ?? {}
    this.#logger = this.#normalizeLogger(options?.logger)
    this.#database.setId(this.#id)
    this.#database.setLogger(this.#logger)

    // Initialize OpenTelemetry TracerProvider if telemetry options are provided
    // Get tracer from our provider if configured, otherwise use global no-op tracer
    // This keeps telemetry scoped to this client instance rather than globally registered
    this.#tracer = trace.getTracer('duron')

    // Initialize telemetry if traceExporter is provided
    if (options.telemetry) {
      this.#initTelemetry(options.telemetry)
    }
  }

  /**
   * Initialize OpenTelemetry TracerProvider with configured processors.
   */
  #initTelemetry(options: TelemetryOptions): void {
    const serviceName = options.serviceName ?? 'duron'
    const processors: SpanProcessor[] = []

    // Add trace exporter(s) wrapped in BatchSpanProcessor
    if (options.traceExporter) {
      const exporters = Array.isArray(options.traceExporter)
        ? options.traceExporter
        : [options.traceExporter]
      for (const exporter of exporters) {
        processors.push(
          new BatchSpanProcessor(exporter, {
            scheduledDelayMillis: options.batchDelayMs ?? 5000,
          }),
        )
      }
    }

    // Only create TracerProvider if we have processors
    if (processors.length > 0) {
      const provider = new NodeTracerProvider({
        resource: resourceFromAttributes({
          [ATTR_SERVICE_NAME]: serviceName,
        }),
        spanProcessors: processors,
      })
      // Rebind the tracer to use the configured provider
      this.#tracer = provider.getTracer('duron')
    }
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
   * Always returns a tracer - it's a no-op tracer when no SDK is configured.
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
        const job = await this.waitForJob(jobId, { signal: waitSignal })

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
   *
   * @param [options.batchSize] - Maximum number of jobs to fetch in this batch (defaults to `batchSize` from client options)
   * @returns Promise resolving to the array of fetched jobs
   */
  async fetch(options: FetchOptions = {}) {
    return this.#lifecycle.run(async () => {
      await this.start()

      if (!this.#actions) {
        return []
      }

      // Run recovery periodically (time-based, always multi-process)
      const now = Date.now()
      if (
        this.#options.recoverJobsInterval > 0 &&
        now - this.#lastRecoveryAt > this.#options.recoverJobsInterval
      ) {
        this.#lastRecoveryAt = now
        await this.#database.recoverJobs({
          checksums: Object.values(this.#actions).map((action) => action.checksum),
          staleTimeoutMs: this.#options.heartbeatTimeout,
        })
      }

      this.#lifecycle.assertContinuation()

      // Fetch jobs from each action's queue
      // Concurrency limits are determined from the latest job created for each groupKey
      const jobs = await this.#database.fetch({
        batch: options.batchSize ?? this.#options.batchSize,
      })

      // Process fetched jobs
      for (const job of jobs) {
        this.#executeJob(job)
      }

      return jobs
    })
  }

  /**
   * Cancel a job by its ID.
   * If the job is currently being processed, it will be cancelled immediately.
   * Otherwise, it will be cancelled in the database.
   *
   * @param jobId - The ID of the job to cancel
   * @returns Promise resolving to `true` if cancelled, `false` otherwise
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

      if (!cancelled) {
        // If the job is not being processed, cancel it in the database
        await this.#database.cancelJob({ jobId })
      }

      return cancelled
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
   * Get all matching steps for a job, ordered by created_at ASC, without pagination.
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
   * Wait for a job to change status by subscribing to job-status-changed events.
   * When the job status changes, the job result is returned.
   *
   * @param jobId - The ID of the job to wait for
   * @param options - Optional configuration including timeout
   * @returns Promise resolving to the job result when its status changes, or `null` if timeout
   */
  async waitForJob(
    jobId: string,
    options?: {
      /**
       * Timeout in milliseconds. If the job status doesn't change within this time, the promise resolves to `null`.
       * Defaults to no timeout (waits indefinitely).
       */
      timeout?: number
      /**
       * AbortSignal to cancel waiting. If aborted, the promise resolves to `null`.
       */
      signal?: AbortSignal
    },
  ): Promise<JobResult | null> {
    return this.#lifecycle.run(async () => {
      await this.start()
      this.#lifecycle.assertContinuation()
      if (!this.#lifecycle.accepting) return null

      // Set up the shared event listener if not already set up
      this.#setupJobStatusListener()

      // Register the wait BEFORE checking status to prevent TOCTOU race
      // If the job completes between status check and wait registration,
      // the NOTIFY would be missed
      let timeoutId: NodeJS.Timeout | undefined
      let abortHandler: (() => void) | undefined

      return new Promise<JobResult | null>((resolve) => {
        // Check if already aborted before setting up wait
        if (options?.signal?.aborted) {
          resolve(null)
          return
        }

        // Set up timeout if provided
        if (options?.timeout) {
          timeoutId = setTimeout(() => {
            this.#removeJobWait(jobId, resolve)
            resolve(null)
          }, options.timeout)
        }

        // Set up abort signal if provided
        if (options?.signal) {
          abortHandler = () => {
            this.#removeJobWait(jobId, resolve)
            resolve(null)
          }
          options.signal.addEventListener('abort', abortHandler)
        }

        // Add this wait request to the pending waits BEFORE checking status
        if (!this.#pendingJobWaits.has(jobId)) {
          this.#pendingJobWaits.set(jobId, new Set())
        }
        this.#pendingJobWaits.get(jobId)!.add({
          resolve,
          timeoutId,
          signal: options?.signal,
          abortHandler,
        })

        // Now check if the job is already in a terminal state
        // If so, remove the wait and resolve immediately
        // Errors settle the wait as null to avoid hangs and leaked wait entries
        void this.#lifecycle
          .run(async () => {
            const existingJobStatus = await this.getJobStatus(jobId)
            if (!this.#lifecycle.accepting) return
            const terminalStatuses: JobStatus[] = [
              JOB_STATUS_COMPLETED,
              JOB_STATUS_FAILED,
              JOB_STATUS_CANCELLED,
            ]
            if (existingJobStatus && terminalStatuses.includes(existingJobStatus.status)) {
              const job = await this.getJobById(jobId)
              if (!this.#lifecycle.accepting) return
              // Keep the wait registered while detail is pending so stop can settle it.
              this.#removeJobWait(jobId, resolve)
              resolve(
                job
                  ? {
                      id: job.id,
                      actionName: job.actionName,
                      status: job.status,
                      groupKey: job.groupKey,
                      description: job.description,
                      input: job.input,
                      output: job.output,
                      error: job.error,
                    }
                  : null,
              )
            }
          })
          .catch((error: unknown) => {
            this.#logger.error({ error, jobId }, '[Duron] [waitForJob] Error checking job status')
            this.#removeJobWait(jobId, resolve)
            resolve(null)
          })
      })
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
    return this.#lifecycle.start(
      this,
      async () => {
        if (!(await this.#database.start()) || !this.#lifecycle.accepting) return false
        await this.#database.heartbeat()
        if (!this.#lifecycle.accepting) return false
        if (this.#actions && this.#options.recoverJobsOnStart) {
          await this.#database.recoverJobs({
            checksums: Object.values(this.#actions).map((action) => action.checksum),
            staleTimeoutMs: this.#options.heartbeatTimeout,
          })
          if (!this.#lifecycle.accepting) return false
        }
        this.#scheduleHeartbeat()
        if (this.#actions) {
          if (this.#options.syncPattern === 'pull' || this.#options.syncPattern === 'hybrid')
            this.#startPullLoop()
          if (this.#options.syncPattern === 'push' || this.#options.syncPattern === 'hybrid')
            this.#setupPushListener()
        }
        return true
      },
      () => this.stop(),
    )
  }

  /** Quiesce synchronously, then preserve public Adapter.stop override dispatch. */
  async stop(): Promise<boolean> {
    if (this.#stopping) return this.#stopping
    this.#stopping = Promise.resolve()
      .then(() => this.#database.stop())
      .finally(() => {
        this.#stopping = null
      })
    this.#lifecycle.quiesce()
    return this.#stopping
  }

  #quiesce(): Promise<void> {
    if (this.#heartbeatTimer) {
      clearTimeout(this.#heartbeatTimer)
      this.#heartbeatTimer = null
    }
    if (this.#pullInterval) {
      clearTimeout(this.#pullInterval)
      this.#pullInterval = null
    }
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
    for (const waits of this.#pendingJobWaits.values()) {
      for (const wait of waits) {
        if (wait.timeoutId) clearTimeout(wait.timeoutId)
        if (wait.signal && wait.abortHandler)
          wait.signal.removeEventListener('abort', wait.abortHandler)
        wait.resolve(null)
      }
    }
    this.#pendingJobWaits.clear()
    return Promise.all([...this.#actionManagers.values()].map((manager) => manager.stop())).then(
      () => undefined,
    )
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

    this.#jobStatusListener = async (event: {
      jobId: string
      status: JobStatus | 'retried'
      clientId: string
    }) => {
      if (!this.#lifecycle.accepting) return
      return this.#lifecycle
        .run(async () => {
          const pendingWaits = this.#pendingJobWaits.get(event.jobId)
          if (!pendingWaits || pendingWaits.size === 0) {
            return
          }

          // Fetch the job once for all pending waits
          const job = await this.getJobById(event.jobId)
          if (!this.#lifecycle.accepting) return

          // Transform to JobResult
          const result: JobResult | null = job
            ? {
                id: job.id,
                actionName: job.actionName,
                status: job.status,
                groupKey: job.groupKey,
                description: job.description,
                input: job.input,
                output: job.output,
                error: job.error,
              }
            : null

          // Resolve all pending waits for this job
          const waitsToResolve = Array.from(pendingWaits)
          this.#pendingJobWaits.delete(event.jobId)

          for (const wait of waitsToResolve) {
            // Clean up timeout and abort signal
            if (wait.timeoutId) {
              clearTimeout(wait.timeoutId)
            }
            if (wait.signal && wait.abortHandler) {
              wait.signal.removeEventListener('abort', wait.abortHandler)
            }
            wait.resolve(result)
          }
        })
        .catch((error: unknown) => {
          this.#logger.error({ error, jobId: event.jobId }, '[Duron] Status callback failed')
        })
    }

    this.#database.on('job-status-changed', this.#jobStatusListener)
  }

  /**
   * Remove a specific wait request from the pending waits.
   *
   * @param jobId - The job ID
   * @param resolve - The resolve function to remove
   */
  #removeJobWait(jobId: string, resolve: (result: JobResult | null) => void) {
    const pendingWaits = this.#pendingJobWaits.get(jobId)
    if (!pendingWaits) {
      return
    }

    // Find and remove the specific wait request
    for (const wait of pendingWaits) {
      if (wait.resolve === resolve) {
        if (wait.timeoutId) {
          clearTimeout(wait.timeoutId)
        }
        if (wait.signal && wait.abortHandler) {
          wait.signal.removeEventListener('abort', wait.abortHandler)
        }
        pendingWaits.delete(wait)
        break
      }
    }

    // Clean up empty sets
    if (pendingWaits.size === 0) {
      this.#pendingJobWaits.delete(jobId)
    }
  }

  /**
   * Execute a job by finding its action and queuing it with the appropriate ActionManager.
   *
   * @param job - The job to execute
   */
  #executeJob(job: Job) {
    if (!this.#actions || !this.#lifecycle.accepting) {
      return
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
      this.#database.failJob({ jobId: job.id, error }).catch((dbError) => {
        this.#logger.error({ error: dbError, jobId: job.id }, `[Duron] Error failing job ${job.id}`)
      })
      return
    }

    // Get or create ActionManager for this action
    let actionManager = this.#actionManagers.get(action.name)
    if (!actionManager) {
      actionManager = new ActionManager({
        action,
        database: this.#database,
        tracer: this.#tracer,
        variables: this.#variables,
        logger: this.#logger,
        concurrencyLimit: this.#options.actionConcurrencyLimit,
      })
      this.#actionManagers.set(action.name, actionManager)
    }

    // Queue job execution
    actionManager.push(job).catch((err) => {
      // Only log unexpected errors (not cancellation/timeout which are handled elsewhere)
      this.#logger.error(
        { err, jobId: job.id, actionName: action.name },
        `[Duron] Error executing job ${job.id} for action ${action.name}`,
      )
    })
  }

  /**
   * Schedule the next heartbeat. Uses recursive setTimeout (not setInterval)
   * to avoid overlapping calls if a heartbeat is slow.
   */
  #scheduleHeartbeat() {
    if (!this.#lifecycle.accepting) {
      return
    }

    this.#heartbeatTimer = setTimeout(() => {
      if (!this.#lifecycle.accepting) return
      void this.#lifecycle
        .run(async () => {
          try {
            await this.#database.heartbeat()
          } catch (error) {
            this.#logger.error({ error }, '[Duron] Periodic heartbeat failed')
          }
          this.#scheduleHeartbeat()
        })
        .catch((error: unknown) => {
          this.#logger.error({ error }, '[Duron] Heartbeat callback failed')
        })
    }, this.#options.heartbeatInterval)
  }

  /**
   * Start the pull loop for periodically fetching jobs.
   * Only starts if not already running.
   */
  #startPullLoop() {
    if (this.#pullInterval) {
      return
    }

    const pull = () => {
      if (!this.#lifecycle.accepting) return
      void this.#lifecycle
        .run(async () => {
          try {
            await this.fetch({ batchSize: this.#options.batchSize })
          } catch (error) {
            this.#logger.error({ error }, '[Duron] [PullLoop] Error in pull loop')
          }
          if (this.#lifecycle.accepting) {
            this.#pullInterval = setTimeout(pull, this.#options.pullInterval)
          }
        })
        .catch((error: unknown) => {
          this.#logger.error({ error }, '[Duron] Pull callback failed')
        })
    }

    // Start immediately
    pull()
  }

  /**
   * Setup the push listener for database notifications.
   * Listens for 'job-available' events and fetches jobs when notified.
   */
  #setupPushListener() {
    if (this.#pushListenerSetup || !this.#lifecycle.accepting) {
      return
    }

    this.#pushListenerSetup = true

    this.#pushListener = () => {
      if (!this.#lifecycle.accepting) return
      void this.#lifecycle
        .run(() => this.fetch({ batchSize: 1 }))
        .catch((error: unknown) => {
          this.#logger.error({ error }, '[Duron] [PushListener] Error fetching job')
        })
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
