import type { Tracer } from '@opentelemetry/api'
import fastq from 'fastq'
import type { Logger } from 'pino'

import { ActionJob } from './action-job.js'
import type { Action } from './action.js'
import type { Adapter, Job } from './adapters/adapter.js'
import { lifecycleFor } from './lifecycle.js'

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
  variables: Record<string, unknown>
  logger: Logger
  concurrencyLimit: number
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
  #variables: Record<string, unknown>
  #logger: Logger
  #queue: fastq.queueAsPromised<QueueEntry, void>
  #unstarted = new Set<QueueEntry>()
  #concurrencyLimit: number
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
    this.#variables = options.variables
    this.#logger = options.logger
    this.#concurrencyLimit = options.concurrencyLimit

    // Create fastq queue with action concurrency limit
    this.#queue = fastq.promise(async (entry: QueueEntry) => {
      this.#unstarted.delete(entry)
      if (this.#stopped || !lifecycleFor(this.#database).accepting) {
        entry.settle(Promise.resolve())
        return
      }

      let actionJob: ActionJob<TAction> | undefined
      try {
        await lifecycleFor(this.#database).run(() =>
          this.#executeJob(entry.job, (created) => {
            actionJob = created
          }),
        )
      } finally {
        entry.settle(actionJob?.settled() ?? Promise.resolve())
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
   * Cancel all active jobs.
   */
  abortAll(): void {
    for (const actionJob of this.#activeJobs.values()) {
      actionJob.cancel()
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
   * Wait for the queue to drain (all jobs completed).
   *
   * @returns Promise that resolves when the queue is drained
   */
  async drain(): Promise<void> {
    return this.#queue.drain()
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
    this.abortAll()
    const drained = this.#queue.killAndDrain()
    // Killed queue entries never start a handler; their local accounting settles now.
    for (const entry of this.#unstarted) entry.settle(Promise.resolve())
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
   * Execute a job by creating an ActionJob and running it.
   *
   * @param job - The job to execute
   */
  async #executeJob(job: Job, created: (actionJob: ActionJob<TAction>) => void) {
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
      variables: this.#variables,
      logger: this.#logger,
    })
    this.#activeJobs.set(job.id, actionJob)
    created(actionJob)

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
