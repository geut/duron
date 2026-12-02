import { AsyncLocalStorage } from 'node:async_hooks'

import {
  type Context,
  context,
  type Span,
  SpanKind,
  type SpanOptions,
  SpanStatusCode,
  type Tracer,
  type TracerProvider,
  trace,
} from '@opentelemetry/api'
import type { StandardSchemaV1 } from '@standard-schema/spec'
import fastq from 'fastq'
import type { Logger } from 'pino'

import {
  type Action,
  type ActionHandlerContext,
  type StepDefinition,
  type StepDefinitionHandlerContext,
  type StepHandlerContext,
  type StepOptions,
  type StepOptionsInput,
  StepOptionsSchema,
} from './action.js'
import type { Adapter, CreateOrRecoverJobStepResult, StepFinalization } from './adapters/adapter.js'
import {
  STEP_STATUS_CANCELLED,
  STEP_STATUS_COMPLETED,
  STEP_STATUS_FAILED,
  type StepStatus,
} from './constants.js'
import {
  ActionCancelError,
  isCancelError,
  isNonRetriableError,
  isTimeoutError,
  NonRetriableError,
  StepAlreadyExecutedError,
  StepTimeoutError,
  serializeError,
  UnhandledChildStepsError,
} from './errors.js'
import { type Lifecycle, lifecycleFor } from './lifecycle.js'
import { validateSchema } from './standard-schema.js'

/**
 * Telemetry context provided to action and step handlers.
 * Provides access to OpenTelemetry APIs for recording traces and metrics.
 */
export interface TelemetryContext {
  /**
   * Get the active OpenTelemetry span for the current job/step.
   */
  getActiveSpan(): Span | undefined

  /**
   * Get an OpenTelemetry tracer for creating custom spans.
   */
  getTracer(name: string): Tracer

  /**
   * Start a new span as a child of the current job/step span.
   * This is a convenience method that properly links the span to the trace hierarchy.
   */
  startSpan(name: string, options?: { attributes?: Record<string, any> }): Span

  /**
   * Record a custom metric as a span event.
   */
  recordMetric(name: string, value: number, attributes?: Record<string, any>): void
}

/**
 * Inject parent span into a context if we have one.
 */
function injectParentSpan(ctx: Context, parentSpan: Span | null): Context {
  return parentSpan ? trace.setSpan(ctx, parentSpan) : ctx
}

/**
 * The Duron ids of the job or step that a telemetry context belongs to.
 * Duron passes them from its own state. It does not read them back from the
 * span, because `span.attributes` is not part of the OpenTelemetry API and
 * an application can use any API-compliant tracer provider.
 */
interface TelemetryIds {
  jobId: string
  stepId?: string
}

/**
 * The `duron.job.id` / `duron.step.id` attributes that handler spans inherit,
 * merged under the caller's attributes (the caller's values win).
 */
function withDuronIds(ids: TelemetryIds, options: SpanOptions | undefined): SpanOptions {
  return {
    ...options,
    attributes: {
      'duron.job.id': ids.jobId,
      ...(ids.stepId ? { 'duron.step.id': ids.stepId } : {}),
      ...options?.attributes,
    },
  }
}

/**
 * Create a context-aware tracer wrapper that automatically injects the parent span.
 * This ensures spans created by external libraries (like AI SDK) are properly linked
 * to the current job/step trace hierarchy.
 */
function createContextAwareTracer(
  tracer: Tracer,
  parentSpan: Span | null,
  ids: TelemetryIds,
): Tracer {
  return {
    startSpan(name: string, options?: SpanOptions, ctx?: Context): Span {
      // Always inject our parent span into the context, regardless of what context is passed.
      // This is necessary because without global registration, context.active() returns
      // ROOT_CONTEXT, so external libraries (like AI SDK) that pass context.active()
      // would otherwise create orphan spans.
      const baseContext = ctx ?? context.active()
      const effectiveContext = injectParentSpan(baseContext, parentSpan)
      // Propagate duron.job.id and duron.step.id so spans can be queried by job
      return tracer.startSpan(name, withDuronIds(ids, options), effectiveContext)
    },
    // startActiveSpan has multiple overloads, we need to handle them all
    startActiveSpan<F extends (span: Span) => unknown>(
      name: string,
      optionsOrFn: SpanOptions | F,
      ctxOrFn?: Context | F,
      fn?: F,
    ): ReturnType<F> {
      // Parse the overloaded arguments
      let options: SpanOptions | undefined
      let ctx: Context | undefined
      let callback: F

      if (typeof optionsOrFn === 'function') {
        // startActiveSpan(name, fn)
        callback = optionsOrFn
      } else if (typeof ctxOrFn === 'function') {
        // startActiveSpan(name, options, fn)
        options = optionsOrFn
        callback = ctxOrFn
      } else {
        // startActiveSpan(name, options, context, fn)
        options = optionsOrFn
        ctx = ctxOrFn
        callback = fn!
      }

      const baseContext = ctx ?? context.active()
      const effectiveContext = injectParentSpan(baseContext, parentSpan)

      return tracer.startActiveSpan(name, withDuronIds(ids, options), effectiveContext, callback)
    },
  } as Tracer
}

/**
 * Create a TelemetryContext that wraps an OTel span.
 */
function createTelemetryContext(
  span: Span | null,
  tracer: Tracer,
  getTracer: (name: string) => Tracer,
  ids: TelemetryIds,
): TelemetryContext {
  return {
    getActiveSpan(): Span | undefined {
      return span ?? undefined
    },
    getTracer(name: string): Tracer {
      // The application's tracer `name`, context-aware: its spans join the current trace
      return createContextAwareTracer(getTracer(name), span, ids)
    },
    startSpan(name: string, options?: { attributes?: Record<string, any> }): Span {
      // Create a child span linked to the current span (job or step)
      // Propagate duron.job.id and duron.step.id so spans can be queried by job
      const parentContext = span ? trace.setSpan(context.active(), span) : context.active()
      return tracer.startSpan(
        name,
        withDuronIds(ids, { attributes: options?.attributes }),
        parentContext,
      )
    },
    recordMetric(name: string, value: number, attributes?: Record<string, any>): void {
      if (span) {
        span.addEvent(`metric:${name}`, {
          'metric.value': value,
          ...attributes,
        })
      }
    },
  }
}

import pRetry from './utils/p-retry.js'
import waitForAbort from './utils/wait-for-abort.js'

export interface TaskStep {
  name: string
  cb: (ctx: StepHandlerContext) => Promise<any>
  options: StepOptions
  abortSignal: AbortSignal
  parentStepId: string | null
  parallel: boolean
  /** Called when the queue's worker starts this task (it may wait for a free slot first). */
  onStart?: () => void
}

/** A queued step task with the async context of the code that pushed it. */
interface QueuedTask {
  task: TaskStep
  pusher: <R>(fn: () => R) => R
}

/**
 * StepStore manages step records in the database.
 * Provides methods to create, update, and delay steps.
 */
export class StepStore {
  #adapter: Adapter

  // ============================================================================
  // Constructor
  // ============================================================================

  /**
   * Create a new StepStore instance.
   *
   * @param adapter - The database adapter to use for step operations
   */
  constructor(adapter: Adapter) {
    this.#adapter = adapter
  }

  // ============================================================================
  // Public API Methods
  // ============================================================================

  /**
   * Get or create a step record in the database.
   *
   * @param jobId - The ID of the job this step belongs to
   * @param name - The name of the step
   * @param timeoutMs - Timeout in milliseconds for the step
   * @param retriesLimit - Maximum number of retries for the step
   * @param parentStepId - The ID of the parent step (null for root steps)
   * @param parallel - Whether this step runs in parallel (independent from siblings during time travel)
   * @returns Promise resolving to the created step ID
   * @throws Error if step creation fails
   */
  async getOrCreate(
    jobId: string,
    name: string,
    timeoutMs: number,
    retriesLimit: number,
    parentStepId: string | null = null,
    parallel: boolean = false,
  ) {
    try {
      return await this.#adapter.createOrRecoverJobStep({
        jobId,
        name,
        timeoutMs,
        retriesLimit,
        parentStepId,
        parallel,
      })
    } catch (error) {
      throw new NonRetriableError(`Failed to get or create step "${name}" for job "${jobId}"`, {
        cause: error,
      })
    }
  }

  /**
   * Update the status of a step in the database.
   *
   * @param stepId - The ID of the step to update
   * @param status - The new status (completed, failed, or cancelled)
   * @param output - Optional output data for completed steps
   * @param error - Optional error data for failed steps
   * @returns Promise resolving to `true` if update succeeded, `false` otherwise
   */
  async updateStatus(
    stepId: string,
    status: StepStatus,
    output?: any,
    error?: any,
  ): Promise<boolean> {
    if (status === STEP_STATUS_COMPLETED) {
      return this.#adapter.completeJobStep({ stepId, output })
    } else if (status === STEP_STATUS_FAILED) {
      return this.#adapter.failJobStep({ stepId, error })
    } else if (status === STEP_STATUS_CANCELLED) {
      return this.#adapter.cancelJobStep({ stepId })
    }
    return false
  }

  /**
   * Delay a step execution.
   * Used when a step fails and needs to be retried after a delay.
   *
   * @param stepId - The ID of the step to delay
   * @param delayMs - The delay in milliseconds before retrying
   * @param error - The error that caused the delay
   * @returns Promise resolving to `true` if delayed successfully, `false` otherwise
   */
  async delay(stepId: string, delayMs: number, error: any): Promise<boolean> {
    return this.#adapter.delayJobStep({ stepId, delayMs, error })
  }
}

export interface StepManagerOptions {
  jobId: string
  actionName: string
  adapter: Adapter
  tracer: Tracer
  /** The application's provider: `TelemetryContext.getTracer(name)` gets its tracer `name`. */
  tracerProvider?: TracerProvider
  logger: Logger
  concurrencyLimit: number
}

/**
 * StepManager manages steps for a single ActionJob.
 * Each ActionJob has its own StepManager instance.
 */
export class StepManager {
  #jobId: string
  #actionName: string
  #stepStore: StepStore
  #lifecycle: Lifecycle
  #tracer: Tracer
  #getTracer: (name: string) => Tracer
  #queue: fastq.queueAsPromised<QueuedTask, any>
  #logger: Logger
  // each step name should be executed only once per parent (name + parentStepId)
  #historySteps = new Set<string>()
  // Store step spans for nested step tracking
  #stepSpans = new Map<string, Span>()
  // Store the job span for creating step spans
  #jobSpan!: Span
  #releasing = false
  // Final step statuses that a release skipped (see `release` and `takeSkipped`)
  #skipped: StepFinalization[] = []
  // Raw step callbacks that have not settled (an abort can settle their step first)
  #callbacks = new Set<Promise<unknown>>()
  // Factory function to create run functions with the correct parent step ID and abort signal
  #runFnFactory:
    | ((parentStepId: string | null, abortSignal: AbortSignal) => StepHandlerContext['run'])
    | null = null

  // ============================================================================
  // Constructor
  // ============================================================================

  /**
   * Create a new StepManager instance.
   *
   * @param options - Configuration options for the step manager
   */
  constructor(options: StepManagerOptions) {
    this.#jobId = options.jobId
    this.#actionName = options.actionName
    this.#logger = options.logger
    this.#tracer = options.tracer
    const provider = options.tracerProvider
    this.#getTracer = provider ? (name) => provider.getTracer(name) : () => options.tracer
    this.#stepStore = new StepStore(options.adapter)
    this.#lifecycle = lifecycleFor(options.adapter)
    // fastq starts a queued task from the settlement of the task that finished, in that task's
    // async context. Run each task in the context of the code that pushed it instead, so a
    // queued step never inherits a sibling step's callback context (which would let its
    // stop() exclude that sibling from the drain).
    this.#queue = fastq.promise(
      ({ task, pusher }: QueuedTask) => pusher(() => this.#runTask(task)),
      options.concurrencyLimit,
    )
  }

  async #runTask(task: TaskStep): Promise<any> {
    task.onStart?.()
    // Create composite key: name + parentStepId (allows same name under different parents)
    const stepKey = `${task.parentStepId ?? 'root'}:${task.name}`
    if (this.#historySteps.has(stepKey)) {
      throw new StepAlreadyExecutedError(task.name, this.#jobId, this.#actionName)
    }
    this.#historySteps.add(stepKey)
    return this.#lifecycle.run(() =>
      this.#executeStep(
        task.name,
        task.cb,
        task.options,
        task.abortSignal,
        task.parentStepId,
        task.parallel,
      ),
    )
  }

  /**
   * The job is being released to the queue (graceful stop): steps that end from now on keep
   * their stored status (`active`, as recovery keeps them), so a new run of the job runs them
   * again instead of failing on a step stored as cancelled or failed. Their final statuses are
   * kept for `takeSkipped`.
   */
  release(): void {
    this.#releasing = true
  }

  /**
   * The released job ends anyway (its handler resolved, or it fails): the final statuses
   * (cancelled or failed) that `release` skipped, to write with the job's completion or
   * failure (`steps` of `completeJob`/`failJob`), so the finished job keeps no active step and
   * a job that is not ended keeps its steps unchanged. Empties the list.
   */
  takeSkipped(): StepFinalization[] {
    return this.#skipped.splice(0)
  }

  /**
   * Resolves once no step callback of this job runs (`'settled'`), or once one is excluded
   * from the drain because it awaits `stop()` (`'excluded'`). An aborted step settles before
   * its callback when the callback ignores the abort: a released job must not run again
   * elsewhere while that callback still runs here. Never rejects.
   */
  async callbacksSettled(): Promise<'settled' | 'excluded'> {
    while (this.#callbacks.size > 0) {
      const outcomes = [...this.#callbacks].map((callback) =>
        this.#lifecycle.settledOrExcluded(callback),
      )
      const excluded = new Promise<'excluded'>((resolve) => {
        for (const outcome of outcomes) {
          void outcome.then((value) => value === 'excluded' && resolve('excluded'))
        }
      })
      const settled = Promise.all(outcomes).then(() => 'settled' as const)
      if ((await Promise.race([excluded, settled])) === 'excluded') return 'excluded'
    }
    return 'settled'
  }

  /**
   * Set the job span for this step manager.
   * Called from ActionJob after the job span is created.
   */
  setJobSpan(span: Span): void {
    this.#jobSpan = span
  }

  /**
   * Set the run function factory for executing step definitions from inline steps.
   * Called from ActionContext after it's initialized.
   *
   * @param factory - A function that creates run functions with the correct parent step ID and abort signal
   */
  setRunFnFactory(
    factory: (parentStepId: string | null, abortSignal: AbortSignal) => StepHandlerContext['run'],
  ): void {
    this.#runFnFactory = factory
  }

  // ============================================================================
  // Public API Methods
  // ============================================================================

  /**
   * Create an ActionContext for the action handler.
   * The context provides access to input, variables, logger, and the step function.
   *
   * @param job - The job data including ID, input, and optional group key
   * @param action - The action definition
   * @param variables - Variables available to the action
   * @param abortSignal - Abort signal for cancelling the action
   * @param logger - Pino child logger for this job
   * @returns ActionHandlerContext instance
   */
  createActionContext<
    TInput extends StandardSchemaV1,
    TOutput extends StandardSchemaV1,
    TVariables = Record<string, unknown>,
  >(
    job: { id: string; input: unknown; groupKey?: string },
    action: Action<TInput, TOutput, TVariables>,
    variables: TVariables,
    abortSignal: AbortSignal,
    logger: Logger,
  ): Promise<ActionHandlerContext<TInput, TVariables>> {
    const telemetryContext = createTelemetryContext(this.#jobSpan, this.#tracer, this.#getTracer, {
      jobId: job.id,
    })
    return ActionContext.create(this, job, action, variables, abortSignal, logger, telemetryContext)
  }

  /**
   * Create a telemetry context for a step.
   */
  createStepTelemetryContext(stepId: string): TelemetryContext {
    const stepSpan = this.#stepSpans.get(stepId)
    if (stepSpan) {
      return createTelemetryContext(stepSpan, this.#tracer, this.#getTracer, {
        jobId: this.#jobId,
        stepId,
      })
    }
    // Fallback to job span if step span not found
    return createTelemetryContext(this.#jobSpan, this.#tracer, this.#getTracer, {
      jobId: this.#jobId,
    })
  }

  /**
   * Queue a step task for execution.
   *
   * @param task - The step task to queue
   * @returns Promise resolving to the step result
   */
  async push(task: TaskStep): Promise<any> {
    // Warn about potential starvation when child steps are queued and all slots are occupied
    if (task.parentStepId !== null && this.#queue.running() >= this.#queue.concurrency) {
      this.#logger.warn(
        {
          jobId: this.#jobId,
          actionName: this.#actionName,
          stepName: task.name,
          parentStepId: task.parentStepId,
          running: this.#queue.running(),
          waiting: this.#queue.length(),
          concurrency: this.#queue.concurrency,
        },
        '[StepManager] Potential starvation: child step queued while all concurrency slots are occupied by parent steps. Consider increasing steps.concurrency.',
      )
    }
    return this.#queue.push({ task, pusher: AsyncLocalStorage.snapshot() })
  }

  /**
   * Clean up step queues by waiting for them to drain.
   * Should be called when the job completes or is cancelled.
   */
  async drain(): Promise<void> {
    // fastq's `drain` is the hook called when the queue empties; `drained()` waits for it.
    await this.#queue.drained()
  }

  /**
   * Execute a step with retry logic and timeout handling.
   * Creates a step record, queues the execution, and handles errors appropriately.
   *
   * @param name - The name of the step
   * @param cb - The step handler function
   * @param options - Step options including concurrency, retry, and expire settings
   * @param abortSignal - Abort signal for cancelling the step
   * @param parentStepId - The ID of the parent step (null for root steps)
   * @returns Promise resolving to the step result
   * @throws StepTimeoutError if the step times out
   * @throws StepCancelError if the step is cancelled
   * @throws UnhandledChildStepsError if child steps are not awaited
   * @throws Error if the step fails
   */
  async #executeStep<TResult>(
    name: string,
    cb: (ctx: StepHandlerContext) => Promise<TResult>,
    options: StepOptions,
    abortSignal: AbortSignal,
    parentStepId: string | null,
    parallel: boolean,
  ): Promise<TResult> {
    const expire = options.expire
    const retryOptions = options.retry
    let step: CreateOrRecoverJobStepResult | null = null

    const executeStep = async (): Promise<TResult> => {
      if (!step) {
        if (abortSignal.aborted) {
          throw new ActionCancelError(this.#actionName, this.#jobId, {
            cause: 'step cancelled before create step',
          })
        }

        // Create step record with parentStepId and parallel
        const newStep = await this.#stepStore.getOrCreate(
          this.#jobId,
          name,
          expire,
          retryOptions.limit,
          parentStepId,
          parallel,
        )
        if (!newStep) {
          throw new NonRetriableError(
            `Failed to create step "${name}" for job "${this.#jobId}" action "${this.#actionName}"`,
            { cause: 'step not created' },
          )
        }

        step = newStep

        // Start step span - uses no-op tracer if no SDK is configured
        const parentSpan = parentStepId ? this.#stepSpans.get(parentStepId) : this.#jobSpan
        const parentContext = parentSpan
          ? trace.setSpan(context.active(), parentSpan)
          : context.active()
        const stepSpan = this.#tracer.startSpan(
          `step:${name}`,
          {
            kind: SpanKind.INTERNAL,
            attributes: {
              'duron.job.id': this.#jobId,
              'duron.step.id': step.id,
              'duron.step.name': name,
              'duron.step.parent_id': parentStepId ?? undefined,
            },
          },
          parentContext,
        )
        this.#stepSpans.set(step.id, stepSpan)

        if (abortSignal.aborted) {
          throw new ActionCancelError(this.#actionName, this.#jobId, {
            cause: 'step cancelled after create step',
          })
        }

        if (step.status === STEP_STATUS_COMPLETED) {
          // this is how we recover a completed step
          this.#logger.debug(
            {
              jobId: this.#jobId,
              actionName: this.#actionName,
              stepName: name,
              stepId: step.id,
              parentStepId,
            },
            '[StepManager] Step recovered (already completed)',
          )
          // End the span and clean up to prevent memory leak
          stepSpan.end()
          this.#stepSpans.delete(step.id)
          return step.output as TResult
        } else if (step.status === STEP_STATUS_FAILED) {
          throw new NonRetriableError(
            `Cannot recover a failed step "${name}" for job "${this.#jobId}" action "${this.#actionName}"`,
            {
              cause: step.error,
            },
          )
        } else if (step.status === STEP_STATUS_CANCELLED) {
          throw new NonRetriableError(
            `Cannot recover a cancelled step "${name}" for job "${this.#jobId}" action "${this.#actionName}"`,
            { cause: step.error },
          )
        }

        // Log step start
        this.#logger.debug(
          {
            jobId: this.#jobId,
            actionName: this.#actionName,
            stepName: name,
            stepId: step.id,
            parentStepId,
          },
          '[StepManager] Step started executing',
        )
      }

      // Create abort controller for this step's timeout
      const stepAbortController = new AbortController()
      const timeoutId = setTimeout(() => {
        const timeoutError = new StepTimeoutError(name, this.#jobId, expire, {
          stepId: step?.id,
          parentStepId,
          actionName: this.#actionName,
        })
        stepAbortController.abort(timeoutError)
      }, expire)

      timeoutId?.unref?.()

      // Combine abort signals: parent chain + this step's timeout
      const stepSignal = AbortSignal.any([abortSignal, stepAbortController.signal])

      // Track child steps for enforcement
      interface TrackedChildStep {
        promise: Promise<any>
        settled: boolean
        /** Its queue worker started. A child still queued is never waited for: it starts
         * only after this parent frees a slot, sees the abort and creates no row. */
        started: boolean
      }
      const childSteps: TrackedChildStep[] = []
      // Children whose queue worker started. Waiting for a still-queued child could
      // deadlock: this parent may hold the slot that child needs (low steps.concurrency).
      const startedChildren = (children: TrackedChildStep[]) =>
        children.filter((child) => child.started).map((child) => child.promise)

      // Create abort controller for child steps (used when parent returns with pending children)
      const childAbortController = new AbortController()
      const childSignal = AbortSignal.any([stepSignal, childAbortController.signal])

      // Create telemetry context for this step
      const stepTelemetryContext = this.createStepTelemetryContext(step.id)

      // Create StepHandlerContext with nested step support
      const stepContext: StepHandlerContext = {
        signal: stepSignal,
        stepId: step.id,
        parentStepId,
        telemetry: stepTelemetryContext,
        step: <TChildResult>(
          childName: string,
          childCb: (ctx: StepHandlerContext) => Promise<TChildResult>,
          childOptions: StepOptionsInput = {},
        ): Promise<TChildResult> => {
          // Inherit parent step options EXCEPT parallel (each step's parallel status is independent)
          const { parallel: _parentParallel, ...inheritableOptions } = options
          const parsedChildOptions = StepOptionsSchema.parse({
            ...inheritableOptions,
            ...childOptions,
          })

          const trackedChild: TrackedChildStep = {
            promise: Promise.resolve(),
            settled: false,
            started: false,
          }
          // Push child step with this step as parent
          const childPromise = this.push({
            name: childName,
            cb: childCb,
            options: parsedChildOptions,
            abortSignal: childSignal, // Child uses composed signal
            parentStepId: step!.id, // This step is the parent
            parallel: parsedChildOptions.parallel, // Pass parallel option
            onStart: () => {
              trackedChild.started = true
            },
          })

          // Track the child promise
          trackedChild.promise = childPromise
          childSteps.push(trackedChild)

          // Mark as settled when done (success or failure)
          // Use .then/.catch instead of .finally to properly handle rejections
          childPromise
            .then(() => {
              trackedChild.settled = true
            })
            .catch(() => {
              trackedChild.settled = true
              // Swallow the error here - it will be re-thrown to the caller via the returned promise
              // Note: sibling steps will be aborted when the error propagates to the action level
            })

          return childPromise
        },
        run: this.#runFnFactory!(step.id, childSignal),
      }

      try {
        // Race between abort signal and callback execution
        const abortPromise = waitForAbort(stepSignal)

        // Execute callback within the span context so that child spans inherit the trace
        const currentStepSpan = step?.id ? this.#stepSpans.get(step.id) : undefined
        const spanContext = currentStepSpan
          ? trace.setSpan(context.active(), currentStepSpan)
          : context.active()
        if (!this.#lifecycle.accepting) {
          throw new ActionCancelError(this.#actionName, this.#jobId)
        }
        stepSignal.throwIfAborted()
        const callbackPromise = this.#lifecycle.run(
          () =>
            context.with(spanContext, () => {
              // Recheck at actual invocation, after the ledger's queued continuation.
              if (!this.#lifecycle.accepting) {
                throw new ActionCancelError(this.#actionName, this.#jobId)
              }
              stepSignal.throwIfAborted()
              return cb(stepContext)
            }),
          // User code: a stop() it awaits is excluded from the drain (see Lifecycle.stop).
          { userCode: true },
        )
        this.#callbacks.add(callbackPromise)
        const untrack = () => this.#callbacks.delete(callbackPromise)
        callbackPromise.then(untrack, untrack)

        let result: any = null
        let aborted = false
        let callbackError: Error | null = null

        await Promise.race([
          // waitForAbort rejects with the abort reason: record the abort, then fall through
          // to the abort branch below, which waits for the child steps before rethrowing.
          abortPromise.promise.then(
            () => {
              aborted = true
            },
            () => {
              aborted = true
            },
          ),
          callbackPromise
            .then((res) => {
              if (res !== undefined && res !== null) {
                result = res
              }
            })
            .catch((err) => {
              callbackError = err
            })
            .finally(() => {
              abortPromise.release()
            }),
        ])

        // If callback threw an error, abort children and wait for them before re-throwing
        if (callbackError) {
          if (childSteps.length > 0) {
            // Abort all children with the callback error as reason
            childAbortController.abort(callbackError)
            // Wait for the started children to settle
            await Promise.allSettled(startedChildren(childSteps))
          }
          throw callbackError
        }

        // If aborted, wait for child steps to settle before propagating
        if (aborted) {
          // Wait for the started child steps to settle (aborted via signal propagation)
          if (childSteps.length > 0) {
            await Promise.allSettled(startedChildren(childSteps))
          }
          // Re-throw the abort reason
          throw stepSignal.reason
        }

        // After parent callback returns, check for pending children
        const unsettledChildren = childSteps.filter((c) => !c.settled)
        if (unsettledChildren.length > 0) {
          this.#logger.warn(
            {
              jobId: this.#jobId,
              actionName: this.#actionName,
              stepName: name,
              stepId: step.id,
              pendingCount: unsettledChildren.length,
            },
            '[StepManager] Parent step completed with unhandled child steps - aborting children',
          )

          // Abort all pending children
          const unhandledError = new UnhandledChildStepsError(name, unsettledChildren.length, {
            stepId: step.id,
            parentStepId,
            jobId: this.#jobId,
            actionName: this.#actionName,
          })
          childAbortController.abort(unhandledError)

          // Wait for the started children to settle (they'll reject with cancellation)
          await Promise.allSettled(startedChildren(unsettledChildren))

          // Now throw the error
          throw unhandledError
        }

        // Update step as completed
        const completed = await this.#stepStore.updateStatus(step.id, 'completed', result)
        if (!completed) {
          throw new Error(
            `Failed to complete step "${name}" for job "${this.#jobId}" action "${this.#actionName}"`,
          )
        }

        // End step span successfully
        const stepSpan = this.#stepSpans.get(step.id)
        if (stepSpan) {
          stepSpan.setStatus({ code: SpanStatusCode.OK })
          stepSpan.end()
          this.#stepSpans.delete(step.id)
        }

        // Log step completion
        this.#logger.debug(
          { jobId: this.#jobId, actionName: this.#actionName, stepName: name, stepId: step.id },
          '[StepManager] Step finished executing',
        )

        return result as TResult
      } finally {
        clearTimeout(timeoutId)
      }
    }

    // Apply retry logic - skip retries for NonRetriableError
    return pRetry(executeStep, {
      retries: retryOptions.limit,
      factor: retryOptions.factor,
      randomize: false,
      signal: abortSignal,
      minTimeout: retryOptions.minTimeout,
      maxTimeout: retryOptions.maxTimeout,
      onFailedAttempt: async (ctx) => {
        const error = ctx.error as any
        // Don't retry if error is non-retriable
        if (
          isNonRetriableError(error) ||
          (error.cause && isNonRetriableError(error.cause)) ||
          (error instanceof Error && error.name === 'AbortError')
        ) {
          const err = isNonRetriableError(error)
            ? error
            : error instanceof Error && error.name === 'AbortError'
              ? new NonRetriableError(error.message, { cause: error.cause })
              : (error.cause as NonRetriableError)

          if (Object.keys(err.metadata).length === 0) {
            err.setMetadata({
              stepId: step?.id,
              parentStepId,
              jobId: this.#jobId,
              actionName: this.#actionName,
            })
          }
          throw err
        }

        if (ctx.retriesLeft > 0 && step) {
          this.#clearHistoryForStep(step.id)
          const delayed = await this.#stepStore.delay(
            step.id,
            ctx.finalDelay,
            serializeError(error),
          )
          if (!delayed) {
            throw new Error(
              `Failed to delay step "${name}" for job "${this.#jobId}" action "${this.#actionName}"`,
            )
          }
        } else {
          if (isTimeoutError(error)) {
            ;(error as any).nonRetriable = true
            throw error
          }

          const errorMessage = error instanceof Error ? error.message : String(error)
          const err = new NonRetriableError(errorMessage, { cause: error })
          err.setMetadata({
            stepId: step?.id,
            parentStepId,
            jobId: this.#jobId,
            actionName: this.#actionName,
          })
          throw err
        }
      },
    }).catch(async (error) => {
      if (step) {
        // End step span with error/cancelled status
        const stepSpan = this.#stepSpans.get(step.id)
        if (stepSpan) {
          if (isCancelError(error)) {
            stepSpan.setStatus({ code: SpanStatusCode.ERROR, message: 'Step cancelled' })
          } else {
            stepSpan.setStatus({
              code: SpanStatusCode.ERROR,
              message: error instanceof Error ? error.message : String(error),
            })
            if (error instanceof Error) {
              stepSpan.recordException(error)
            }
          }
          stepSpan.end()
          this.#stepSpans.delete(step.id)
        }

        const stepId = step.id
        if (this.#releasing) {
          // Released job: the step keeps its stored status for the next run.
          this.#skipped.push(
            isCancelError(error)
              ? { stepId, status: STEP_STATUS_CANCELLED }
              : { stepId, status: STEP_STATUS_FAILED, error: serializeError(error) },
          )
        } else if (isCancelError(error)) {
          await this.#stepStore.updateStatus(stepId, STEP_STATUS_CANCELLED)
        } else {
          await this.#stepStore.updateStatus(
            stepId,
            STEP_STATUS_FAILED,
            null,
            serializeError(error),
          )
        }
      }
      throw error
    })
  }

  /**
   * Clear the history of nested steps for a given step.
   * We do't need to clear the history for the root step because it's not a parent step, it's the action itself.
   * @param stepId - The ID of the step to clear the history for
   */
  #clearHistoryForStep(stepId: string): void {
    this.#historySteps.forEach((stepKey) => {
      if (stepKey.startsWith(stepId)) {
        this.#historySteps.delete(stepKey)
      }
    })
  }
}

// ============================================================================
// ActionContext Class
// ============================================================================

/**
 * ActionContext provides the context for action handlers.
 * It implements ActionHandlerContext and provides access to input, variables, logger, and the step function.
 */
class ActionContext<
  TInput extends StandardSchemaV1,
  TOutput extends StandardSchemaV1,
  TVariables = Record<string, unknown>,
> implements ActionHandlerContext<TInput, TVariables> {
  #stepManager: StepManager
  #variables: TVariables
  #abortSignal: AbortSignal
  #logger: Logger
  #input: StandardSchemaV1.InferOutput<TInput>
  #jobId: string
  #groupKey: string = '@default'
  #action: Action<TInput, TOutput, TVariables>
  #telemetryContext: TelemetryContext

  // ============================================================================
  // Constructor
  // ============================================================================

  constructor(
    stepManager: StepManager,
    job: { id: string; input: StandardSchemaV1.InferOutput<TInput>; groupKey?: string },
    action: Action<TInput, TOutput, TVariables>,
    variables: TVariables,
    abortSignal: AbortSignal,
    logger: Logger,
    telemetryContext: TelemetryContext,
  ) {
    this.#stepManager = stepManager
    this.#variables = variables
    this.#abortSignal = abortSignal
    this.#logger = logger
    this.#action = action
    this.#jobId = job.id
    this.#groupKey = job.groupKey ?? '@default'
    this.#telemetryContext = telemetryContext
    // Input is already validated - job.input is InferOutput<TInput>
    this.#input = job.input ?? ({} as StandardSchemaV1.InferOutput<TInput>)
    this.step = this.step.bind(this)
    this.run = this.run.bind(this)
    // Set the run function factory so inline steps can call step definitions with correct parent
    this.#stepManager.setRunFnFactory((parentStepId, signal) => {
      return (stepDef, input, options) =>
        this.#runInternal(stepDef, input, options, parentStepId, signal)
    })
  }

  static async create<
    TInput extends StandardSchemaV1,
    TOutput extends StandardSchemaV1,
    TVariables = Record<string, unknown>,
  >(
    stepManager: StepManager,
    job: { id: string; input: unknown; groupKey?: string },
    action: Action<TInput, TOutput, TVariables>,
    variables: TVariables,
    abortSignal: AbortSignal,
    logger: Logger,
    telemetryContext: TelemetryContext,
  ): Promise<ActionContext<TInput, TOutput, TVariables>> {
    // Validate input if schema is provided
    const validatedInput = action.input
      ? await validateSchema(action.input, job.input)
      : (job.input as StandardSchemaV1.InferOutput<TInput>)
    // Create a job-like object with validated input
    const validatedJob = { ...job, input: validatedInput }
    return new ActionContext(
      stepManager,
      validatedJob,
      action,
      variables,
      abortSignal,
      logger,
      telemetryContext,
    )
  }

  // ============================================================================
  // Public API Methods
  // ============================================================================

  /**
   * Get the input data for this action.
   */
  get input(): StandardSchemaV1.InferOutput<TInput> {
    return this.#input
  }

  /**
   * Get the job ID for this action context.
   *
   * @returns The job ID
   */
  get jobId(): string {
    return this.#jobId
  }

  /**
   * Get the group key for this action context.
   *
   * @returns The group key
   */
  get groupKey(): string {
    return this.#groupKey
  }

  /**
   * Get the variables available to this action.
   */
  get var(): TVariables {
    return this.#variables
  }

  /**
   * Get the logger for this action job.
   */
  get logger(): Logger {
    return this.#logger
  }

  /**
   * Get the telemetry context for recording metrics and span data.
   */
  get telemetry(): TelemetryContext {
    return this.#telemetryContext
  }

  /**
   * Execute a step within the action.
   * This creates a root step (no parent).
   *
   * @param name - The name of the step
   * @param cb - The step handler function
   * @param options - Optional step options (will be merged with defaults)
   * @returns Promise resolving to the step result
   */
  async step<TResult>(
    name: string,
    cb: (ctx: StepHandlerContext) => Promise<TResult>,
    options: StepOptionsInput = {},
  ): Promise<TResult> {
    const parsedOptions = StepOptionsSchema.parse({
      ...this.#action.steps,
      ...options,
    })

    return this.#stepManager.push({
      name,
      cb,
      options: parsedOptions,
      abortSignal: this.#abortSignal,
      parentStepId: null, // Root steps have no parent
      parallel: parsedOptions.parallel, // Pass parallel option
    })
  }

  /**
   * Execute a reusable step definition created with createStep().
   * This is the public method called from action handlers.
   *
   * @param stepDef - The step definition to execute
   * @param input - The input data for the step (validated against the step's input schema)
   * @param options - Optional step configuration overrides
   * @returns Promise resolving to the step result
   */
  async run<TStepInput extends StandardSchemaV1, TResult>(
    stepDef: StepDefinition<TStepInput, TResult, TVariables>,
    input: StandardSchemaV1.InferInput<TStepInput>,
    options: Partial<StepOptionsInput> = {},
  ): Promise<TResult> {
    return this.#runInternal(stepDef, input, options, null, this.#abortSignal)
  }

  /**
   * Internal method to execute a step definition with explicit parent step ID and abort signal.
   * Used by both the public run method and the run functions passed to step contexts.
   */
  async #runInternal<TStepInput extends StandardSchemaV1, TResult>(
    stepDef: StepDefinition<TStepInput, TResult, TVariables>,
    input: StandardSchemaV1.InferInput<TStepInput>,
    options: Partial<StepOptionsInput> = {},
    parentStepId: string | null,
    abortSignal: AbortSignal,
  ): Promise<TResult> {
    // Validate input against the step's schema if provided
    const validatedInput: StandardSchemaV1.InferOutput<TStepInput> = stepDef.input
      ? await validateSchema(stepDef.input, input)
      : (input as StandardSchemaV1.InferOutput<TStepInput>)

    // Resolve step name (static or dynamic)
    // If it's a function, pass the full context including input, variables, jobId, and parentStepId
    const stepName =
      typeof stepDef.name === 'function'
        ? stepDef.name({
            input: validatedInput,
            var: this.#variables,
            jobId: this.#jobId,
            parentStepId,
          })
        : stepDef.name

    // Merge options: action defaults -> step definition -> call-time overrides
    const mergedOptions = {
      ...this.#action.steps,
      ...(stepDef.retry !== undefined && { retry: stepDef.retry }),
      ...(stepDef.expire !== undefined && { expire: stepDef.expire }),
      ...(stepDef.parallel !== undefined && { parallel: stepDef.parallel }),
      ...options,
    }

    const parsedOptions = StepOptionsSchema.parse(mergedOptions)

    // Create a wrapper callback that provides the extended context
    const wrappedCb = async (baseCtx: StepHandlerContext): Promise<TResult> => {
      const extendedCtx: StepDefinitionHandlerContext<TStepInput, TVariables> = {
        ...baseCtx,
        input: validatedInput,
        var: this.#variables,
        logger: this.#logger,
        jobId: this.#jobId,
      }
      return stepDef.handler(extendedCtx)
    }

    return this.#stepManager.push({
      name: stepName,
      cb: wrappedCb,
      options: parsedOptions,
      abortSignal,
      parentStepId,
      parallel: parsedOptions.parallel,
    })
  }
}
