import type { Tracer, TracerProvider } from '@opentelemetry/api'
import fastq from 'fastq'
import type { Logger } from 'pino'

import { ActionJob } from './action-job.js'
import type { Action } from './action.js'
import type { Adapter, Job } from './adapters/adapter.js'
import { lifecycleFor } from './lifecycle.js'
import type { LocalCancellation } from './local-cancellation.js'

export interface QueuedJob {
  /** Execution outcome, as before: rejects when execution throws. */
  done: Promise<void>
  /** Actual local settlement across queued, running and finalizing stages. Never rejects. */
  settled: Promise<void>
}

interface QueueEntry {
  job: Job
  settle: (settlement: Promise<void>) => void
}

export interface ActionManagerOptions<TAction extends Action<any, any, any>> {
  action: TAction
  database: Adapter
  tracer: Tracer
  tracerProvider?: TracerProvider
  variables: Record<string, unknown>
  logger: Logger
  concurrencyLimit: number
  /** The owning Client's local cancellation state (queued-window suppression). */
  cancellation: LocalCancellation
}

/**
 * ActionManager manages the execution of jobs for a specific action.
 * Uses a fastq queue to control concurrency and process jobs.
 *
 * @template TAction - The action type being managed
 */
export class ActionManager<TAction extends Action<any, any, any>> {
  #action: TAction
  #database: Adapter
  #tracer: Tracer
  #tracerProvider: TracerProvider | undefined
  #variables: Record<string, unknown>
  #logger: Logger
  #queue: fastq.queueAsPromised<QueueEntry, void>
  #unstarted = new Set<QueueEntry>()
  #concurrencyLimit: number
  #cancellation: LocalCancellation
  #activeJobs = new Map<string, ActionJob<TAction>>()
  #stopped: boolean = false

  // ============================================================================
  // Constructor
  // ============================================================================

  /**
   * Create a new ActionManager instance.
   *
   * @param options - Configuration options for the action manager
   */
  constructor(options: ActionManagerOptions<TAction>) {
    this.#action = options.action
    this.#database = options.database
    this.#tracer = options.tracer
    this.#tracerProvider = options.tracerProvider
    this.#variables = options.variables
    this.#logger = options.logger
    this.#concurrencyLimit = options.concurrencyLimit
    this.#cancellation = options.cancellation

    // Create fastq queue with action concurrency limit
    this.#queue = fastq.promise(async (entry: QueueEntry) => {
      this.#unstarted.delete(entry)
      let settlement: (() => Promise<void>) | undefined
      try {
        if (this.#stopped || !lifecycleFor(this.#database).accepting) {
          // Stop began before this claimed job started: return it to the queue.
          settlement = () => this.#releaseUnstarted(entry.job.id)
          return
        }
        // A root context: the queue can start this job from another job's settlement.
        await lifecycleFor(this.#database).run(
          () =>
            this.#executeJob(entry.job, (settled) => {
              settlement = settled
            }),
          { root: true },
        )
      } finally {
        // Dequeued without reaching #executeJob (early return or rejected admission): release
        // its queued state and any cancellation flag; settle once their writes settle.
        entry.settle(settlement?.() ?? this.#cancellation.consumeQueued(entry.job.id))
      }
    }, this.#concurrencyLimit)
  }

  // ============================================================================
  // Public API Methods
  // ============================================================================

  /**
   * Queue a job for execution.
   *
   * @param job - The job to queue
   * @returns The execution outcome and its actual local settlement
   */
  push(job: Job): QueuedJob {
    let settle!: (settlement: Promise<void>) => void
    const settled = new Promise<void>((resolve) => {
      settle = (settlement) => {
        void settlement.then(resolve, resolve)
      }
    })
    const entry: QueueEntry = { job, settle }
    this.#unstarted.add(entry)
    return { done: this.#queue.push(entry), settled }
  }

  /**
   * Cancel a specific job by ID.
   *
   * @param jobId - The ID of the job to cancel
   * @returns If the manager has the job, it will be cancelled and true will be returned. Otherwise, false will be returned.
   */
  cancelJob(jobId: string) {
    const actionJob = this.#activeJobs.get(jobId)
    if (actionJob) {
      actionJob.cancel()
      return true
    }
    return false
  }

  /**
   * Graceful stop of all active jobs: abort their handlers and return the jobs that do not
   * complete to the queue (see ActionJob.release).
   */
  releaseAll(): void {
    for (const actionJob of this.#activeJobs.values()) {
      actionJob.release()
    }
  }

  /**
   * Check if the queue is idle (no jobs being processed).
   *
   * @returns Promise resolving to `true` if idle, `false` otherwise
   */
  async idle(): Promise<boolean> {
    return this.#queue.idle()
  }

  /**
   * Stop the action manager.
   * Aborts all active jobs and waits for the queue to drain.
   *
   * @returns Promise that resolves when the action manager is stopped
   */
  async stop(): Promise<void> {
    if (this.#stopped) {
      return
    }

    this.#stopped = true
    this.releaseAll()
    const drained = this.#queue.killAndDrain()
    // Killed queue entries never start a handler: they are returned to the queue. Their local
    // accounting settles once that write and the cancellation writes of a suppressed entry
    // settle. Killed push promises never settle.
    for (const entry of this.#unstarted) {
      entry.settle(this.#releaseUnstarted(entry.job.id))
    }
    this.#unstarted.clear()
    await drained
    await Promise.all(
      Array.from(this.#activeJobs.values()).map((actionJob) => actionJob.waitForDone()),
    )
  }

  // ============================================================================
  // Private Methods
  // ============================================================================

  /**
   * A claimed job that will not start because stop began: return it to the queue, and settle
   * its queued state and any cancellation flag. A job with a pending explicit cancellation is
   * left to that cancellation. Never rejects.
   */
  #releaseUnstarted(jobId: string): Promise<void> {
    if (this.#cancellation.cancelling(jobId)) return this.#cancellation.consumeQueued(jobId)
    const released = this.#database.releaseJob({ jobId }).then(
      (done) => {
        // The default of a custom adapter, or a job no longer this worker's active job.
        if (!done) {
          this.#logger.warn(
            { jobId },
            `[ActionManager] Job ${jobId} not released on stop: an active job is left to recovery`,
          )
        }
      },
      (error: unknown) => {
        this.#logger.warn(
          { error, jobId },
          `[ActionManager] Could not release job ${jobId}: it is left active for recovery`,
        )
      },
    )
    return Promise.all([released, this.#cancellation.consumeQueued(jobId)]).then(() => undefined)
  }

  /**
   * Execute a job by creating an ActionJob and running it.
   *
   * @param job - The job to execute
   */
  async #executeJob(job: Job, track: (settled: () => Promise<void>) => void) {
    // Same synchronous segment as #activeJobs.set: a cancelled queued entry is suppressed here,
    // without an ActionJob or another cancellation write.
    const suppressed = this.#cancellation.startQueued(job.id)
    if (suppressed) {
      this.#logger.debug(
        { jobId: job.id },
        `[ActionManager] Cancelled queued job ${job.id} not started`,
      )
      track(() => suppressed)
      return
    }

    // Create ActionJob for this job
    const actionJob = new ActionJob({
      job: {
        id: job.id,
        input: job.input,
        groupKey: job.groupKey,
        timeoutMs: job.timeoutMs,
        actionName: job.actionName,
      },
      action: this.#action,
      database: this.#database,
      tracer: this.#tracer,
      ...(this.#tracerProvider ? { tracerProvider: this.#tracerProvider } : {}),
      variables: this.#variables,
      logger: this.#logger,
    })
    this.#activeJobs.set(job.id, actionJob)
    track(() => actionJob.settled())
    // Dequeued just before stop() began (its releaseAll did not see this job): release it like
    // the others, instead of letting it fail the lifecycle check and be cancelled.
    if (this.#stopped) actionJob.release()

    try {
      // Execute the job - all error handling is done inside ActionJob.execute()
      await actionJob.execute()
    } finally {
      // Always cleanup, even if the job failed or was cancelled
      // Errors are already handled in ActionJob.execute() (logging, failing job, etc.)
      this.#activeJobs.delete(job.id)
    }
  }
}
