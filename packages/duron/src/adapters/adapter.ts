import { EventEmitter } from 'node:events'

import type { Logger } from 'pino'
import * as z from 'zod/mini'

import {
  JOB_STATUS_CANCELLED,
  JOB_STATUS_COMPLETED,
  JOB_STATUS_FAILED,
  type JobStatus,
  STEP_STATUS_CANCELLED,
} from '../constants.js'
import { StopGateError, isStopFailure, lifecycleFor } from '../lifecycle.js'
import { heldJobIdsOf, scopeRecovery } from '../recovery-scope.js'

import {
  ArchiveStatsSchema,
  BooleanResultSchema,
  CancelJobOptionsSchema,
  CancelJobStepOptionsSchema,
  CompleteJobOptionsSchema,
  CompleteJobStepOptionsSchema,
  CreateJobOptionsSchema,
  CreateOrRecoverJobStepOptionsSchema,
  CreateOrRecoverJobStepResultNullableSchema,
  DelayJobStepOptionsSchema,
  DeleteJobOptionsSchema,
  DeleteJobsOptionsSchema,
  FailJobOptionsSchema,
  FailJobStepOptionsSchema,
  FetchOptionsSchema,
  GetActionsResultSchema,
  GetJobStepsOptionsSchema,
  GetJobStepsResultSchema,
  GetJobsOptionsSchema,
  GetJobsResultSchema,
  JobIdResultSchema,
  JobSchema,
  JobStatusResultSchema,
  JobStepSchema,
  JobStepStatusResultSchema,
  JobsArrayResultSchema,
  NumberResultSchema,
  PruneArchiveOptionsSchema,
  RecoverJobsOptionsSchema,
  ReleaseJobOptionsSchema,
  RetryJobOptionsSchema,
  TimeTravelJobOptionsSchema,
} from './schemas.js'
import type {
  ArchiveStats,
  CancelJobOptions,
  CancelJobStepOptions,
  CompleteJobOptions,
  CompleteJobStepOptions,
  CreateJobOptions,
  CreateOrRecoverJobStepOptions,
  CreateOrRecoverJobStepResult,
  DelayJobStepOptions,
  DeleteJobOptions,
  DeleteJobsOptions,
  FailJobOptions,
  FailJobStepOptions,
  FetchOptions,
  GetActionsResult,
  GetJobStepsOptions,
  GetJobStepsResult,
  GetJobsOptions,
  GetJobsResult,
  Job,
  JobStatusResult,
  JobStep,
  JobStepStatusResult,
  PruneArchiveOptions,
  RecoverJobsOptions,
  ReleaseJobOptions,
  RetryJobOptions,
  StepFinalization,
  TimeTravelJobOptions,
} from './schemas.js'

// Re-export types from schemas for backward compatibility
export type {
  ActionStats,
  ArchiveStats,
  CancelJobOptions,
  CancelJobStepOptions,
  CompleteJobOptions,
  CompleteJobStepOptions,
  CreateJobOptions,
  CreateOrRecoverJobStepOptions,
  CreateOrRecoverJobStepResult,
  DelayJobStepOptions,
  DeleteJobOptions,
  DeleteJobsOptions,
  FailJobOptions,
  FailJobStepOptions,
  FetchOptions,
  GetActionsResult,
  GetJobStepsOptions,
  GetJobStepsResult,
  GetJobsOptions,
  GetJobsResult,
  Job,
  JobFilters,
  JobSort,
  JobSortField,
  JobStatusResult,
  JobStep,
  JobStepStatusResult,
  PruneArchiveOptions,
  RecoverJobsOptions,
  ReleaseJobOptions,
  RetryJobOptions,
  SortOrder,
  StepFinalization,
  TimeTravelJobOptions,
} from './schemas.js'

// ============================================================================
// Adapter Events
// ============================================================================

export interface AdapterEvents {
  'job-status-changed': [
    {
      jobId: string
      status: JobStatus | 'retried'
      clientId: string
    },
  ]
  'job-available': [
    {
      jobId: string
    },
  ]
}

// ============================================================================
// Abstract Adapter Class
// ============================================================================

/**
 * Abstract base class for database adapters.
 * All adapters must extend this class and implement its abstract methods.
 */
export abstract class Adapter extends EventEmitter<AdapterEvents> {
  #id!: string
  #closed = false
  #lifecycle = lifecycleFor(this)
  #logger: Logger | null = null
  #clientMigrateOnStart = true

  constructor() {
    super()
    this.#lifecycle.obligation(
      'adapter database cleanup',
      'database cleanup',
      () => this._stop(),
      () => this._canCleanup(),
    )
    this.#lifecycle.obligation('adapter owned resources', 'owned close', async () => {
      await this._close()
      this.#closed = true
    })
  }

  /** Start once; failed startup automatically enters cleanup-only state. */
  async start(): Promise<boolean> {
    return this.#lifecycle.start(
      this,
      async () => {
        if (!this.#id) throw new Error('Adapter ID is not set')
        await this._start()
      },
      () => this.stop(),
    )
  }

  /** Join the shared four-phase cleanup attempt. Never reopen admission. */
  async stop(): Promise<boolean> {
    return this.#lifecycle.stop()
  }

  // ============================================================================
  // Configuration Methods
  // ============================================================================

  /**
   * Set the unique identifier for this adapter instance.
   * Used for instance identification, heartbeat liveness, and job ownership.
   *
   * @param id - The unique identifier for this adapter instance
   */
  setId(id: string) {
    try {
      this.#id = id
    } catch (error) {
      this.#logger?.error(error, 'Error in Adapter.setId()')
      throw error
    }
  }

  /**
   * Set the logger instance for this adapter.
   *
   * @param logger - The logger instance to use for logging
   */
  setLogger(logger: Logger) {
    try {
      this.#logger = logger
    } catch (error) {
      this.#logger?.error(error, 'Error in Adapter.setLogger()')
      throw error
    }
  }

  /**
   * Apply the Client's `migrateOnStart` option. With `false`, the adapter does not run
   * migrations when it starts, whatever its own `migrateOnStart` option is. With `true`, the
   * adapter's own option decides. Migrations run at start only when neither option is `false`.
   *
   * @param migrateOnStart - The Client's `migrateOnStart` option
   */
  setMigrateOnStart(migrateOnStart: boolean) {
    this.#clientMigrateOnStart = migrateOnStart
  }

  /**
   * The Client's `migrateOnStart` option (`true` when no Client set it). An adapter that runs
   * migrations at start runs them only when this is `true` and its own option allows them.
   */
  protected get clientMigrateOnStart(): boolean {
    return this.#clientMigrateOnStart
  }

  /**
   * Get the unique identifier for this adapter instance.
   *
   * @returns The unique identifier for this adapter instance
   */
  get id(): string {
    return this.#id
  }

  /**
   * Get the logger instance for this adapter.
   *
   * @returns The logger instance, or `null` if not set
   */
  get logger(): Logger | null {
    return this.#logger
  }

  /**
   * Run a public operation: admitted by the lifecycle (refused once stop began), after
   * starting the adapter unless `start` is false (refused when it does not start), and with
   * its error logged as `Error in Adapter.<name>()` (or by `log`) and rethrown.
   */
  #op<T>(
    name: string,
    work: () => Promise<T>,
    options: { start?: boolean; log?: (error: unknown) => void } = {},
  ): Promise<T> {
    return this.#lifecycle.run(async () => {
      try {
        if (options.start !== false && !(await this.start()) && !this.#lifecycle.isStarted(this)) {
          throw new StopGateError('adapter not accepting')
        }
        return await work()
      } catch (error) {
        if (options.log) options.log(error)
        else this.#logger?.error(error, `Error in Adapter.${name}()`)
        throw error
      }
    })
  }

  // ============================================================================
  // Job Methods
  // ============================================================================

  /**
   * Create a new job in the database.
   *
   * @returns Promise resolving to the job ID, or `null` if creation failed
   */
  async createJob(options: CreateJobOptions): Promise<string | null> {
    return this.#op('createJob', async () => {
      const parsedOptions = CreateJobOptionsSchema.parse(options)
      const result = await this._createJob(parsedOptions)
      const jobId = JobIdResultSchema.parse(result)
      if (jobId !== null) {
        await this._notify('job-available', { jobId })
      }
      return jobId
    })
  }

  /**
   * Mark a job as completed. `steps` (optional) are final statuses of its active steps,
   * written with the completion (see `_finishesStepsWithJob`).
   *
   * @returns Promise resolving to `true` if completed, `false` otherwise
   */
  async completeJob(options: CompleteJobOptions): Promise<boolean> {
    return this.#op('completeJob', async () => {
      const parsedOptions = CompleteJobOptionsSchema.parse(options)
      const result = await this._completeJob(await this.#stepsWithJob(parsedOptions))
      const success = BooleanResultSchema.parse(result)
      if (success) {
        await this._notify('job-status-changed', {
          jobId: parsedOptions.jobId,
          status: JOB_STATUS_COMPLETED,
          clientId: this.id,
        })
      }
      return success
    })
  }

  /**
   * Mark a job as failed. `steps` (optional) are final statuses of its active steps, written
   * with the failure (see `_finishesStepsWithJob`).
   *
   * @returns Promise resolving to `true` if failed, `false` otherwise
   */
  async failJob(options: FailJobOptions): Promise<boolean> {
    return this.#op('failJob', async () => {
      const parsedOptions = FailJobOptionsSchema.parse(options)
      const result = await this._failJob(await this.#stepsWithJob(parsedOptions))
      const success = BooleanResultSchema.parse(result)
      if (success) {
        await this._notify('job-status-changed', {
          jobId: parsedOptions.jobId,
          status: JOB_STATUS_FAILED,
          clientId: this.id,
        })
      }
      return success
    })
  }

  /**
   * Cancel a job.
   *
   * @returns Promise resolving to `true` if cancelled, `false` otherwise
   */
  async cancelJob(options: CancelJobOptions): Promise<boolean> {
    return this.#op('cancelJob', async () => {
      const parsedOptions = CancelJobOptionsSchema.parse(options)
      const result = await this._cancelJob(parsedOptions)
      const success = BooleanResultSchema.parse(result)
      if (success) {
        await this._notify('job-status-changed', {
          jobId: parsedOptions.jobId,
          status: JOB_STATUS_CANCELLED,
          clientId: this.id,
        })
      }
      return success
    })
  }

  /**
   * Return an active job of this adapter's client id to the queue (status `created`, its
   * start, expiry and owner cleared), so any worker can claim it again. Its steps are kept,
   * as recovery keeps them: completed steps are reused and active steps run again. A graceful
   * `Client.stop()` releases the jobs it did not finish. An expired job is not released
   * (recovery archives it as failed).
   *
   * @returns Promise resolving to `true` if released, `false` otherwise
   */
  async releaseJob(options: ReleaseJobOptions): Promise<boolean> {
    return this.#op('releaseJob', async () => {
      const parsedOptions = ReleaseJobOptionsSchema.parse(options)
      const result = await this._releaseJob(parsedOptions)
      const success = BooleanResultSchema.parse(result)
      if (success) {
        await this._notify('job-available', { jobId: parsedOptions.jobId })
      }
      return success
    })
  }

  /**
   * Retry a failed job by creating a copy of it with status 'created' and cleared output/error.
   *
   * @returns Promise resolving to the job ID, or `null` if creation failed
   */
  async retryJob(options: RetryJobOptions): Promise<string | null> {
    return this.#op('retryJob', async () => {
      const parsedOptions = RetryJobOptionsSchema.parse(options)
      const result = await this._retryJob(parsedOptions)
      const jobId = JobIdResultSchema.parse(result)
      if (jobId !== null) {
        await this._notify('job-available', { jobId })
      }
      return jobId
    })
  }

  /**
   * Time travel a job to restart from a specific step.
   * The job must be in completed, failed, or cancelled status.
   * Resets the job and ancestor steps to active status, deletes subsequent steps,
   * and preserves completed parallel siblings.
   *
   * @returns Promise resolving to `true` if time travel succeeded, `false` otherwise
   */
  async timeTravelJob(options: TimeTravelJobOptions): Promise<boolean> {
    return this.#op('timeTravelJob', async () => {
      const parsedOptions = TimeTravelJobOptionsSchema.parse(options)
      const result = await this._timeTravelJob(parsedOptions)
      const success = BooleanResultSchema.parse(result)
      if (success) {
        await this._notify('job-available', { jobId: parsedOptions.jobId })
      }
      return success
    })
  }

  /**
   * Delete a job by its ID.
   * Active jobs cannot be deleted.
   *
   * @returns Promise resolving to `true` if deleted, `false` otherwise
   */
  async deleteJob(options: DeleteJobOptions): Promise<boolean> {
    return this.#op('deleteJob', async () => {
      const parsedOptions = DeleteJobOptionsSchema.parse(options)
      const result = await this._deleteJob(parsedOptions)
      return BooleanResultSchema.parse(result)
    })
  }

  /**
   * Delete multiple jobs using the same filters as getJobs.
   * Active jobs cannot be deleted and will be excluded from deletion.
   *
   * @returns Promise resolving to the number of jobs deleted
   */
  async deleteJobs(options?: DeleteJobsOptions): Promise<number> {
    return this.#op('deleteJobs', async () => {
      const parsedOptions = options ? DeleteJobsOptionsSchema.parse(options) : undefined
      const result = await this._deleteJobs(parsedOptions)
      return NumberResultSchema.parse(result)
    })
  }

  /**
   * Fetch jobs from the database respecting concurrency limits per group.
   *
   * @returns Promise resolving to an array of fetched jobs
   */
  async fetch(options: FetchOptions): Promise<Job[]> {
    return this.#op(
      'fetch',
      async () => {
        const parsedOptions = FetchOptionsSchema.parse(options)
        const result = await this._fetch(parsedOptions)
        return JobsArrayResultSchema.parse(result)
      },
      {
        // A claim that stopping made fail (a conflict it no longer retries, a stop-gate
        // refusal) is part of a normal shutdown: debug level. Other errors stay errors.
        log: (error) => {
          if (!this.#lifecycle.accepting && isStopFailure(error)) {
            this.#logger?.debug(error, 'Error in Adapter.fetch()')
          } else {
            this.#logger?.error(error, 'Error in Adapter.fetch()')
          }
        },
      },
    )
  }

  /**
   * Recover stuck jobs (jobs that were active but the process that owned them is no longer running).
   *
   * A direct call on an adapter used by a Client skips the adapter's own id (it cannot tell
   * which own jobs the Client is running); a call on an adapter without a Client includes it
   * (its own running jobs too). Only the Client's own recoveries rescue the adapter's own
   * jobs that the Client does not hold.
   *
   * @returns Promise resolving to the number of jobs recovered
   */
  async recoverJobs(options: RecoverJobsOptions): Promise<number> {
    return this.#op('recoverJobs', async () => {
      const parsedOptions = RecoverJobsOptionsSchema.parse(options)
      scopeRecovery(this, options, parsedOptions)
      const result = await this._recoverJobs(parsedOptions)
      return NumberResultSchema.parse(result)
    })
  }

  /**
   * Renew this instance's liveness record.
   * Should be called periodically by the owner (e.g., the Client) to signal
   * that this instance is still alive. Other instances use the liveness
   * record to detect dead owners during recovery.
   *
   * @returns Promise resolving to `void`
   */
  async heartbeat(): Promise<void> {
    return this.#op('heartbeat', async () => {
      await this._heartbeat()
    })
  }

  // ============================================================================
  // Step Methods
  // ============================================================================

  /**
   * Create or recover a job step by creating or resetting a step record in the database.
   *
   * @returns Promise resolving to the step, or `null` if creation failed
   */
  async createOrRecoverJobStep(
    options: CreateOrRecoverJobStepOptions,
  ): Promise<CreateOrRecoverJobStepResult | null> {
    return this.#op('createOrRecoverJobStep', async () => {
      const parsedOptions = CreateOrRecoverJobStepOptionsSchema.parse(options)
      const result = await this._createOrRecoverJobStep(parsedOptions)
      return CreateOrRecoverJobStepResultNullableSchema.parse(result)
    })
  }

  /**
   * Mark a job step as completed.
   *
   * @returns Promise resolving to `true` if completed, `false` otherwise
   */
  async completeJobStep(options: CompleteJobStepOptions): Promise<boolean> {
    return this.#op('completeJobStep', async () => {
      const parsedOptions = CompleteJobStepOptionsSchema.parse(options)
      const result = await this._completeJobStep(parsedOptions)
      return BooleanResultSchema.parse(result)
    })
  }

  /**
   * Mark a job step as failed.
   *
   * @returns Promise resolving to `true` if failed, `false` otherwise
   */
  async failJobStep(options: FailJobStepOptions): Promise<boolean> {
    return this.#op('failJobStep', async () => {
      const parsedOptions = FailJobStepOptionsSchema.parse(options)
      const result = await this._failJobStep(parsedOptions)
      return BooleanResultSchema.parse(result)
    })
  }

  /**
   * Delay a job step.
   *
   * @returns Promise resolving to `true` if delayed, `false` otherwise
   */
  async delayJobStep(options: DelayJobStepOptions): Promise<boolean> {
    return this.#op('delayJobStep', async () => {
      const parsedOptions = DelayJobStepOptionsSchema.parse(options)
      const result = await this._delayJobStep(parsedOptions)
      return BooleanResultSchema.parse(result)
    })
  }

  /**
   * Cancel a job step.
   *
   * @returns Promise resolving to `true` if cancelled, `false` otherwise
   */
  async cancelJobStep(options: CancelJobStepOptions): Promise<boolean> {
    return this.#op('cancelJobStep', async () => {
      const parsedOptions = CancelJobStepOptionsSchema.parse(options)
      const result = await this._cancelJobStep(parsedOptions)
      return BooleanResultSchema.parse(result)
    })
  }

  // ============================================================================
  // Private Job Methods (to be implemented by adapters)
  // ============================================================================

  /**
   * Internal method to create a new job in the database.
   *
   * @param options - Validated job creation options
   * @returns Promise resolving to the job ID, or `null` if creation failed
   */
  protected abstract _createJob(options: CreateJobOptions): Promise<string | null>

  /**
   * Whether `_completeJob` and `_failJob` write `options.steps` (final statuses of active
   * steps) in the transaction that ends the job, after its row lock, so that no step changes
   * when the job does not end. The built-in adapters return `true`.
   *
   * The default, `false`, keeps custom adapters as they were: `completeJob` and `failJob`
   * first write each step with `_cancelJobStep` or `_failJobStep`, then call `_completeJob` or
   * `_failJob` without `steps`. That is not atomic: when the job write then fails (a graceful
   * stop then returns the job to the queue), the steps keep the written status, and the job's
   * next run fails on such a step ("Cannot recover a cancelled step"). Override it to return
   * `true` once `_completeJob` and `_failJob` apply `steps`.
   */
  protected get _finishesStepsWithJob(): boolean {
    return false
  }

  /** The options for `_completeJob`/`_failJob`: see `_finishesStepsWithJob`. */
  async #stepsWithJob<T extends { steps?: StepFinalization[] | undefined }>(
    options: T,
  ): Promise<T> {
    const { steps, ...rest } = options
    if (!steps?.length) return rest as T
    if (this._finishesStepsWithJob) return options
    await Promise.all(
      steps.map(({ stepId, status, error }) =>
        status === STEP_STATUS_CANCELLED
          ? this._cancelJobStep({ stepId })
          : this._failJobStep({ stepId, error }),
      ),
    )
    return rest as T
  }

  /**
   * Internal method to mark a job as completed.
   *
   * @param options - Validated job completion options. `steps` is set only when
   *   `_finishesStepsWithJob` is `true`: write them in the same transaction.
   * @returns Promise resolving to `true` if completed, `false` otherwise
   */
  protected abstract _completeJob(options: CompleteJobOptions): Promise<boolean>

  /**
   * Internal method to mark a job as failed.
   *
   * @param options - Validated job failure options. `steps` is set only when
   *   `_finishesStepsWithJob` is `true`: write them in the same transaction.
   * @returns Promise resolving to `true` if failed, `false` otherwise
   */
  protected abstract _failJob(options: FailJobOptions): Promise<boolean>

  /**
   * Internal method to cancel a job.
   *
   * @param options - Validated job cancellation options
   * @returns Promise resolving to `true` if cancelled, `false` otherwise
   */
  protected abstract _cancelJob(options: CancelJobOptions): Promise<boolean>

  /**
   * Internal method to return an active job of this adapter's client id to the queue (see
   * `releaseJob`). The default releases nothing and returns `false`: the job stays active and
   * recovery requeues it once this client's liveness is gone. Override it in a custom adapter.
   *
   * @param options - Validated job release options
   * @returns Promise resolving to `true` if released, `false` otherwise
   */
  protected async _releaseJob(_options: ReleaseJobOptions): Promise<boolean> {
    return false
  }

  /**
   * Internal method to retry a failed job by creating a copy of it with status 'created' and cleared output/error.
   *
   * @param options - Validated job retry options
   * @returns Promise resolving to the job ID, or `null` if creation failed
   */
  protected abstract _retryJob(options: RetryJobOptions): Promise<string | null>

  /**
   * Internal method to time travel a job to restart from a specific step.
   * The job must be in completed, failed, or cancelled status.
   * Resets the job and ancestor steps to active status, deletes subsequent steps,
   * and preserves completed parallel siblings.
   *
   * @param options - Validated time travel options
   * @returns Promise resolving to `true` if time travel succeeded, `false` otherwise
   */
  protected abstract _timeTravelJob(options: TimeTravelJobOptions): Promise<boolean>

  /**
   * Internal method to delete a job by its ID.
   * Active jobs cannot be deleted.
   *
   * @param options - Validated job deletion options
   * @returns Promise resolving to `true` if deleted, `false` otherwise
   */
  protected abstract _deleteJob(options: DeleteJobOptions): Promise<boolean>

  /**
   * Internal method to delete multiple jobs using the same filters as getJobs.
   * Active jobs cannot be deleted and will be excluded from deletion.
   *
   * @param options - Validated deletion options (same as GetJobsOptions)
   * @returns Promise resolving to the number of jobs deleted
   */
  protected abstract _deleteJobs(options?: DeleteJobsOptions): Promise<number>

  /**
   * Internal method to fetch jobs from the database respecting concurrency limits per group.
   *
   * @param options - Validated fetch options
   * @returns Promise resolving to an array of fetched jobs
   */
  protected abstract _fetch(options: FetchOptions): Promise<Job[]>

  /**
   * Internal method to recover stuck jobs (jobs that were active but the process that owned them is no longer running).
   *
   * @param options - Validated recovery options
   * @returns Promise resolving to the number of jobs recovered
   */
  protected abstract _recoverJobs(options: RecoverJobsOptions): Promise<number>

  /**
   * The job ids that the recovery of `options` must leave alone, for a `_recoverJobs`
   * implementation: pass it the options object `_recoverJobs` received.
   *
   * - An array: the adapter's own id counts as an unresponsive owner too (its jobs left by an
   *   earlier process are rescued), except these jobs, which its Client holds locally
   *   (claimed, queued, running or finalizing). A Client's own recovery passes them; a direct
   *   `recoverJobs()` call on an adapter without a Client gets `[]`.
   * - `null`: skip the adapter's own id entirely (a direct call on an adapter used by a
   *   Client, which cannot know the held jobs, or a Client recovery while a claim reply is
   *   pending).
   */
  protected _heldJobIds(options: RecoverJobsOptions): readonly string[] | null {
    return heldJobIdsOf(this, options)
  }

  // ============================================================================
  // Private Step Methods (to be implemented by adapters)
  // ============================================================================

  /**
   * Internal method to create or recover a job step by creating or resetting a step record in the database.
   *
   * @param options - Validated step creation options
   * @returns Promise resolving to the step, or `null` if creation failed
   */
  protected abstract _createOrRecoverJobStep(
    options: CreateOrRecoverJobStepOptions,
  ): Promise<CreateOrRecoverJobStepResult | null>

  /**
   * Internal method to mark a job step as completed.
   *
   * @param options - Validated step completion options
   * @returns Promise resolving to `true` if completed, `false` otherwise
   */
  protected abstract _completeJobStep(options: CompleteJobStepOptions): Promise<boolean>

  /**
   * Internal method to mark a job step as failed.
   *
   * @param options - Validated step failure options
   * @returns Promise resolving to `true` if failed, `false` otherwise
   */
  protected abstract _failJobStep(options: FailJobStepOptions): Promise<boolean>

  /**
   * Internal method to delay a job step.
   *
   * @param options - Validated step delay options
   * @returns Promise resolving to `true` if delayed, `false` otherwise
   */
  protected abstract _delayJobStep(options: DelayJobStepOptions): Promise<boolean>

  /**
   * Internal method to cancel a job step.
   *
   * @param options - Validated step cancellation options
   * @returns Promise resolving to `true` if cancelled, `false` otherwise
   */
  protected abstract _cancelJobStep(options: CancelJobStepOptions): Promise<boolean>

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
    return this.#op(
      'getJobById',
      async () => {
        const parsedJobId = z.string().parse(jobId)
        const result = await this._getJobById(parsedJobId)
        if (result === null) {
          return null
        }
        return JobSchema.parse(result)
      },
      { start: false },
    )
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
    return this.#op(
      'getJobSteps',
      async () => {
        const parsedOptions = GetJobStepsOptionsSchema.parse(options)
        const result = await this._getJobSteps(parsedOptions)
        return GetJobStepsResultSchema.parse(result)
      },
      { start: false },
    )
  }

  /**
   * Get jobs with global pagination, filtering, and sorting across active and archive storage.
   * Includes job output, but not step information.
   *
   * @param options - Query options including pagination, filters, and sort
   * @returns Promise resolving to jobs result with pagination info
   */
  async getJobs(options?: GetJobsOptions): Promise<GetJobsResult> {
    return this.#op(
      'getJobs',
      async () => {
        const parsedOptions = options ? GetJobsOptionsSchema.parse(options) : undefined
        const result = await this._getJobs(parsedOptions)
        return GetJobsResultSchema.parse(result)
      },
      { start: false },
    )
  }

  /**
   * Get a step by its ID with all information.
   *
   * @param stepId - The ID of the step to retrieve
   * @returns Promise resolving to the step, or `null` if not found
   */
  async getJobStepById(stepId: string): Promise<JobStep | null> {
    return this.#op(
      'getJobStepById',
      async () => {
        const parsedStepId = z.string().parse(stepId)
        const result = await this._getJobStepById(parsedStepId)
        if (result === null) {
          return null
        }
        return JobStepSchema.parse(result)
      },
      { start: false },
    )
  }

  /**
   * Get job status and updatedAt timestamp.
   *
   * @param jobId - The ID of the job
   * @returns Promise resolving to job status result, or `null` if not found
   */
  async getJobStatus(jobId: string): Promise<JobStatusResult | null> {
    return this.#op(
      'getJobStatus',
      async () => {
        const parsedJobId = z.string().parse(jobId)
        const result = await this._getJobStatus(parsedJobId)
        if (result === null) {
          return null
        }
        return JobStatusResultSchema.parse(result)
      },
      { start: false },
    )
  }

  /**
   * Get job step status and updatedAt timestamp.
   *
   * @param stepId - The ID of the step
   * @returns Promise resolving to step status result, or `null` if not found
   */
  async getJobStepStatus(stepId: string): Promise<JobStepStatusResult | null> {
    return this.#op(
      'getJobStepStatus',
      async () => {
        const parsedStepId = z.string().parse(stepId)
        const result = await this._getJobStepStatus(parsedStepId)
        if (result === null) {
          return null
        }
        return JobStepStatusResultSchema.parse(result)
      },
      { start: false },
    )
  }

  /**
   * Get action statistics including counts and last job created date.
   *
   * @returns Promise resolving to action statistics
   */
  async getActions(): Promise<GetActionsResult> {
    return this.#op(
      'getActions',
      async () => {
        const result = await this._getActions()
        return GetActionsResultSchema.parse(result)
      },
      { start: false },
    )
  }

  // ============================================================================
  // Private Query Methods (to be implemented by adapters)
  // ============================================================================

  /**
   * Internal method to get a job by its ID. Does not include step information.
   *
   * @param jobId - The validated ID of the job to retrieve
   * @returns Promise resolving to the job, or `null` if not found
   */
  protected abstract _getJobById(jobId: string): Promise<Job | null>

  /**
   * Internal method to get all matching steps, ordered by created_at ASC (ties by id), without
   * pagination.
   * Search matches step names or output; results omit output.
   * updatedAfter applies a strict millisecond boundary to every match.
   *
   * @param options - Validated query options including jobId, search, and updatedAfter
   * @returns Promise resolving to { steps, total }, where total is the number of matching steps
   */
  protected abstract _getJobSteps(options: GetJobStepsOptions): Promise<GetJobStepsResult>

  /**
   * Internal method to get jobs with global pagination, filtering, and sorting.
   * Includes job output, but not step information.
   *
   * @param options - Validated query options including pagination, filters, and sort
   * @returns Promise resolving to jobs result with pagination info
   */
  protected abstract _getJobs(options?: GetJobsOptions): Promise<GetJobsResult>

  /**
   * Internal method to get a step by its ID with all information.
   *
   * @param stepId - The validated ID of the step to retrieve
   * @returns Promise resolving to the step, or `null` if not found
   */
  protected abstract _getJobStepById(stepId: string): Promise<JobStep | null>

  /**
   * Internal method to get job status and updatedAt timestamp.
   *
   * @param jobId - The validated ID of the job
   * @returns Promise resolving to job status result, or `null` if not found
   */
  protected abstract _getJobStatus(jobId: string): Promise<JobStatusResult | null>

  /**
   * Internal method to get job step status and updatedAt timestamp.
   *
   * @param stepId - The validated ID of the step
   * @returns Promise resolving to step status result, or `null` if not found
   */
  protected abstract _getJobStepStatus(stepId: string): Promise<JobStepStatusResult | null>

  /**
   * Internal method to get action statistics including counts and last job created date.
   *
   * @returns Promise resolving to action statistics
   */
  protected abstract _getActions(): Promise<GetActionsResult>

  // ============================================================================
  // Archive Methods
  // ============================================================================

  /**
   * Prune archived jobs older than the specified threshold.
   *
   * @param options - Prune options including olderThan, batchSize, maxBatches
   * @returns Promise resolving to the number of jobs deleted
   */
  async pruneArchive(options: PruneArchiveOptions): Promise<number> {
    return this.#op('pruneArchive', async () => {
      const parsedOptions = PruneArchiveOptionsSchema.parse(options)
      const result = await this._pruneArchive(parsedOptions)
      return NumberResultSchema.parse(result)
    })
  }

  /**
   * Truncate all archive tables (nuclear option).
   *
   * @returns Promise resolving to void
   */
  async truncateArchive(): Promise<void> {
    return this.#op('truncateArchive', async () => {
      await this._truncateArchive()
    })
  }

  /**
   * Get archive statistics.
   *
   * @returns Promise resolving to archive stats
   */
  async getArchiveStats(): Promise<ArchiveStats> {
    return this.#op('getArchiveStats', async () => {
      const result = await this._getArchiveStats()
      return ArchiveStatsSchema.parse(result)
    })
  }

  // ============================================================================
  // Private Archive Methods (to be implemented by adapters)
  // ============================================================================

  /**
   * Internal method to prune archived jobs.
   *
   * @param options - Validated prune options
   * @returns Promise resolving to the number of jobs deleted
   */
  protected abstract _pruneArchive(options: PruneArchiveOptions): Promise<number>

  /**
   * Internal method to truncate all archive tables.
   *
   * @returns Promise resolving to void
   */
  protected abstract _truncateArchive(): Promise<void>

  /**
   * Internal method to get archive statistics.
   *
   * @returns Promise resolving to archive stats
   */
  protected abstract _getArchiveStats(): Promise<ArchiveStats>

  // ============================================================================
  // Protected Abstract Methods (to be implemented by adapters)
  // ============================================================================

  /**
   * Start the adapter.
   * Performs any necessary initialization, such as running migrations or setting up listeners.
   *
   * @returns Promise resolving to `void`
   */
  protected abstract _start(): Promise<void>

  /**
   * Stop the adapter.
   * Performs cleanup, such as closing database connections.
   *
   * @returns Promise resolving to `void`
   */
  protected abstract _stop(): Promise<void>

  protected _canCleanup(): boolean {
    return !this.#closed && !this.#lifecycle.closing
  }

  /** Release owned resources after database cleanup, including when cleanup fails. */
  protected async _close(): Promise<void> {}

  /**
   * Send a notification event.
   * This is adapter-specific (e.g., PostgreSQL NOTIFY).
   *
   * @param event - The event name
   * @param data - The data to send
   * @returns Promise resolving to `void`
   */
  protected abstract _notify(event: string, data: any): Promise<void>

  /**
   * Renew this instance's liveness record (heartbeat).
   *
   * @returns Promise resolving to `void`
   */
  protected abstract _heartbeat(): Promise<void>
}
