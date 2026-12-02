import {
  context,
  type Span,
  SpanKind,
  SpanStatusCode,
  type Tracer,
  type TracerProvider,
  trace,
} from '@opentelemetry/api'
import type { Logger } from 'pino'

import type { Action } from './action.js'
import type { Adapter } from './adapters/adapter.js'
import {
  ActionCancelError,
  ActionTimeoutError,
  isCancelError,
  isTimeoutError,
  serializeError,
} from './errors.js'
import { lifecycleFor } from './lifecycle.js'
import { validateSchema } from './standard-schema.js'
import { StepManager } from './step-manager.js'
import waitForAbort from './utils/wait-for-abort.js'

export interface ActionJobOptions<TAction extends Action<any, any, any>> {
  job: { id: string; input: any; groupKey: string; timeoutMs: number; actionName: string }
  action: TAction
  database: Adapter
  tracer: Tracer
  tracerProvider?: TracerProvider
  variables: Record<string, unknown>
  logger: Logger
}

/**
 * ActionJob represents a single job execution for an action.
 * Manages the execution lifecycle, timeout handling, and cancellation.
 *
 * @template TAction - The action type being executed
 */
export class ActionJob<TAction extends Action<any, any, any>> {
  #job: { id: string; input: any; groupKey: string; timeoutMs: number; actionName: string }
  #action: TAction
  #database: Adapter
  #tracer: Tracer
  #variables: Record<string, unknown>
  #logger: Logger
  #stepManager: StepManager
  #abortController: AbortController
  #timeoutId: NodeJS.Timeout | null = null
  #done: Promise<void>
  #resolve: (() => void) | null = null
  #handler: Promise<unknown> = Promise.resolve()
  /** The action handler was called (a release can only complete a job whose handler ran). */
  #handlerInvoked = false
  /** An explicit cancellation (cancelJob) aborted the job: it ends cancelled. */
  #cancelled = false
  /** A graceful stop aborted the job: it is returned to the queue (see `release`). */
  #releasing = false
  /** Resolved by `cancel()`: a released job that waits for its handler is cancelled at once. */
  #cancelRequested = Promise.withResolvers<'cancelled'>()
  #jobSpan!: Span

  // ============================================================================
  // Constructor
  // ============================================================================

  /**
   * Create a new ActionJob instance.
   *
   * @param options - Configuration options for the action job
   */
  constructor(options: ActionJobOptions<TAction>) {
    this.#job = options.job
    this.#action = options.action
    this.#database = options.database
    this.#tracer = options.tracer
    this.#variables = options.variables
    this.#logger = options.logger
    this.#abortController = new AbortController()

    // Create StepManager for this job
    this.#stepManager = new StepManager({
      jobId: options.job.id,
      actionName: options.job.actionName,
      adapter: options.database,
      tracer: options.tracer,
      ...(options.tracerProvider ? { tracerProvider: options.tracerProvider } : {}),
      logger: options.logger,
      concurrencyLimit: options.action.steps.concurrency,
    })

    this.#done = new Promise((resolve) => {
      this.#resolve = resolve
    })
  }

  // ============================================================================
  // Public API Methods
  // ============================================================================

  /**
   * Execute the action job.
   * Creates the action context, sets up timeout, executes the handler,
   * validates output, and marks the job as completed or failed.
   *
   * @returns Promise resolving to the action result
   * @throws ActionTimeoutError if the job times out
   * @throws ActionCancelError if the job is cancelled
   * @throws Error if the job fails or output validation fails
   */
  async execute() {
    // Start job span - uses no-op tracer if no SDK is configured
    this.#jobSpan = this.#tracer.startSpan(`job:${this.#action.name}`, {
      kind: SpanKind.INTERNAL,
      attributes: {
        'duron.job.id': this.#job.id,
        'duron.action.name': this.#action.name,
        'duron.group.key': this.#job.groupKey,
      },
    })

    // Set the job span on the step manager
    this.#stepManager.setJobSpan(this.#jobSpan)

    try {
      // Create a child logger for this job
      const jobLogger = this.#logger.child({
        jobId: this.#job.id,
        actionName: this.#action.name,
      })

      // Create action context with step manager
      const ctx = await this.#stepManager.createActionContext(
        this.#job,
        this.#action,
        this.#variables as any,
        this.#abortController.signal,
        jobLogger,
      )

      if (!lifecycleFor(this.#database).accepting) {
        throw new ActionCancelError(this.#action.name, this.#job.id)
      }
      this.#abortController.signal.throwIfAborted()

      this.#timeoutId = setTimeout(() => {
        const timeoutError = new ActionTimeoutError(
          this.#action.name,
          this.#job.id,
          this.#job.timeoutMs,
        )
        this.#abortController.abort(timeoutError)
      }, this.#job.timeoutMs)

      this.#timeoutId?.unref?.()

      // Execute handler with timeout - race between handler and abort signal
      const abortWaiter = waitForAbort(this.#abortController.signal)
      let result: any = null

      // Execute handler within the job span context so that child spans inherit the trace
      const spanContext = trace.setSpan(context.active(), this.#jobSpan)

      // Keep the raw handler promise: an abort/timeout can settle the race first.
      const handler = lifecycleFor(this.#database).run(
        () =>
          context.with(spanContext, () => {
            // The tracked invocation is deferred. Stop can win after preparation.
            if (!lifecycleFor(this.#database).accepting) {
              throw new ActionCancelError(this.#action.name, this.#job.id)
            }
            this.#abortController.signal.throwIfAborted()
            this.#handlerInvoked = true
            return this.#action.handler(ctx)
          }),
        // User code: a stop() it awaits is excluded from the drain (see Lifecycle.stop).
        { userCode: true },
      )
      this.#handler = handler
      await Promise.race([
        handler
          .then((res) => {
            if (res !== undefined) {
              result = res
            }
          })
          .finally(() => {
            abortWaiter.release()
          }),
        abortWaiter.promise,
      ])

      // Validate output if schema is provided
      if (this.#action.output) {
        result = await validateSchema(this.#action.output, result)
      }

      // Complete job
      const completed = await this.#database.completeJob({ jobId: this.#job.id, output: result })
      if (!completed) {
        throw new Error('Job not completed')
      }

      // Log action completion
      this.#logger.debug(
        { jobId: this.#job.id, actionName: this.#action.name },
        '[ActionJob] Action finished executing',
      )

      // End job span successfully
      this.#jobSpan.setStatus({ code: SpanStatusCode.OK })
      this.#jobSpan.end()

      return result
    } catch (error) {
      // Abort all running steps when an error occurs
      // This ensures cascading failure and stops any steps still running
      if (!this.#abortController.signal.aborted) {
        this.#abortController.abort(error)
      }

      // Wait for step manager to drain (all steps to settle)
      await this.#stepManager.drain()

      if (this.#releasing && !this.#cancelled && !isTimeoutError(error)) {
        return await this.#finishReleased()
      }

      if (
        isCancelError(error) ||
        (error instanceof Error && error.name === 'AbortError' && isCancelError(error.cause))
      ) {
        return await this.#finishCancelled()
      }

      // A failing job keeps no active step: write the final step statuses that a release
      // left unwritten (a step timeout that raced with the stop; a no-op otherwise).
      await this.#stepManager.writeSkipped()
      await this.#finishFailed(error)
      throw error
    } finally {
      this.#clear()
      this.#resolve?.()
    }
  }

  /**
   * Wait for the job execution to complete.
   * Returns a promise that resolves when the job finishes (successfully or with error).
   *
   * @returns Promise that resolves when the job is done
   */
  waitForDone(): Promise<void> {
    return this.#done
  }

  /**
   * Actual local settlement: execution/finalization finished and the raw handler promise
   * settled, even when an abort or timeout won the race. Never rejects.
   */
  settled(): Promise<void> {
    return Promise.allSettled([this.#done, this.#handler]).then(() => undefined)
  }

  /**
   * Cancel the job execution.
   * Clears the timeout and aborts the action handler.
   */
  cancel() {
    this.#cancelled = true
    this.#cancelRequested.resolve('cancelled')
    this.#clear()
    const cancelError = new ActionCancelError(this.#action.name, this.#job.id)
    this.#abortController.abort(cancelError)
  }

  /**
   * Graceful stop: abort the handler like `cancel()` (its signal's reason is an
   * ActionCancelError), but return the job to the queue instead of cancelling it, unless its
   * handler still completes (see `#finishReleased`). A later `cancel()` still cancels it.
   *
   * A job that an earlier abort already ends (its handler failed, it timed out or it was
   * cancelled) keeps that outcome: it is not released, and its steps are written as usual.
   */
  release() {
    if (this.#abortController.signal.aborted) return
    this.#releasing = true
    this.#stepManager.release()
    this.#clear()
    if (!this.#abortController.signal.aborted) {
      this.#abortController.abort(new ActionCancelError(this.#action.name, this.#job.id))
    }
  }

  // ============================================================================
  // Private Methods
  // ============================================================================

  /**
   * End a job that a graceful stop aborted. Waits for its raw handler:
   * - A handler that resolves completes the job normally. The steps that ended after the
   *   release are first written with the status they would have had without it (see
   *   `StepManager.writeSkipped`), so no step of the finished job stays active. An output that
   *   fails validation fails the job: a new run would produce the same result.
   * - A handler that rejects, or a completion that fails, returns the job to the queue
   *   (`releaseJob`) once its step callbacks settled too. Its steps keep their stored status
   *   (see `StepManager.release`).
   * - An explicit `cancel()` cancels the job, also while this waits for a handler or a step
   *   callback that does not settle. A handler or step that awaits `stop()` itself cannot
   *   settle before stop does: that job is cancelled, as before, so that it does not stop the
   *   next worker that claims it.
   */
  async #finishReleased(): Promise<void> {
    const handled = this.#cancelled
      ? 'cancelled'
      : await Promise.race([
          lifecycleFor(this.#database).settledOrExcluded(this.#handler),
          this.#cancelRequested.promise,
        ])
    if (handled !== 'settled' || this.#cancelled) return await this.#finishCancelled()
    const [settled] = await Promise.allSettled([this.#handler])
    if (this.#handlerInvoked && settled.status === 'fulfilled') {
      let output: unknown = settled.value ?? null
      try {
        if (this.#action.output) output = await validateSchema(this.#action.output, output)
      } catch (error) {
        await this.#stepManager.writeSkipped()
        await this.#finishFailed(error)
        throw error
      }
      try {
        await this.#stepManager.writeSkipped()
        if (await this.#database.completeJob({ jobId: this.#job.id, output })) {
          this.#logger.debug(
            { jobId: this.#job.id, actionName: this.#action.name },
            '[ActionJob] Action finished executing during stop',
          )
          this.#jobSpan.setStatus({ code: SpanStatusCode.OK })
          this.#jobSpan.end()
          return
        }
      } catch (error) {
        // Known limit: writeSkipped() may already have stored some steps' statuses (for
        // example `cancelled`) when completeJob fails. The release below keeps them, so the
        // job's next run fails on such a step ("Cannot recover a cancelled step") unless its
        // handler catches that. It needs two faults (a failed completion, then a successful
        // release); making both one transaction would need an adapter API change.
        this.#logger.warn(
          { error, jobId: this.#job.id, actionName: this.#action.name, stepsWritten: true },
          '[ActionJob] Job not completed during stop; releasing it',
        )
      }
    }
    // Release only once no step callback of the job runs here, so that the job does not run
    // on another worker at the same time. A callback that awaits stop() cancels the job.
    const callbacks = await Promise.race([
      this.#stepManager.callbacksSettled(),
      this.#cancelRequested.promise,
    ])
    if (callbacks !== 'settled' || this.#cancelled) return await this.#finishCancelled()
    await this.#finishRelease()
  }

  /** Return the job to the queue. Never rejects: a job not released stays for recovery. */
  async #finishRelease(): Promise<void> {
    const log = { jobId: this.#job.id, actionName: this.#action.name }
    let released = false
    try {
      released = await this.#database.releaseJob({ jobId: this.#job.id })
      if (released) {
        this.#logger.info(log, '[ActionJob] Job released to the queue on stop')
      } else {
        // The default of a custom adapter, or a job that is no longer this worker's active job
        // (finished, cancelled or recovered elsewhere, or expired).
        this.#logger.warn(
          log,
          '[ActionJob] Job not released on stop: an active job is left to recovery',
        )
      }
    } catch (error) {
      this.#logger.warn(
        { ...log, error },
        '[ActionJob] Could not release job on stop: it is left active for recovery',
      )
    }
    this.#jobSpan.setStatus({
      code: SpanStatusCode.ERROR,
      message: released ? 'Job released' : 'Job not released',
    })
    this.#jobSpan.end()
  }

  async #finishCancelled(): Promise<void> {
    this.#logger.warn(
      { jobId: this.#job.id, actionName: this.#action.name },
      '[ActionJob] Job cancelled',
    )
    await this.#database.cancelJob({ jobId: this.#job.id })
    this.#jobSpan.setStatus({ code: SpanStatusCode.ERROR, message: 'Job cancelled' })
    this.#jobSpan.end()
  }

  async #finishFailed(error: unknown): Promise<void> {
    const message = isTimeoutError(error) ? '[ActionJob] Job timed out' : '[ActionJob] Job failed'
    this.#logger.error({ jobId: this.#job.id, actionName: this.#action.name }, message)
    await this.#database.failJob({ jobId: this.#job.id, error: serializeError(error) })
    this.#jobSpan.setStatus({
      code: SpanStatusCode.ERROR,
      message: error instanceof Error ? error.message : String(error),
    })
    if (error instanceof Error) {
      this.#jobSpan.recordException(error)
    }
    this.#jobSpan.end()
  }

  /**
   * Clear the timeout timer.
   */
  #clear() {
    if (this.#timeoutId) {
      clearTimeout(this.#timeoutId)
      this.#timeoutId = null
    }
  }
}
