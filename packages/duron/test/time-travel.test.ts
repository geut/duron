import { afterEach, beforeEach, describe, expect, it } from 'bun:test'

import { type SQL, sql } from 'drizzle-orm'
import postgres from 'postgres'
import { z } from 'zod/mini'

import { defineAction } from '../src/action.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import { Client } from '../src/client.js'
import {
  JOB_STATUS_ACTIVE,
  JOB_STATUS_CANCELLED,
  JOB_STATUS_COMPLETED,
  JOB_STATUS_CREATED,
  JOB_STATUS_FAILED,
  STEP_STATUS_ACTIVE,
  STEP_STATUS_COMPLETED,
} from '../src/constants.js'

import {
  type Adapter,
  type AdapterFactory,
  type AdapterInstance,
  pgliteFactory,
  postgresFactory,
} from './adapters.js'
import { expectToBeDefined } from './asserts.js'
import { getPostgresConnection } from './docker.js'

// ============================================================================
// time-travel
// ============================================================================
{
  // =============================================================================
  // Test Actions for Time Travel
  // =============================================================================

  /**
   * Time travel keeps a completed step only if it was created strictly before the target step
   * (by created_at). PGLite's clock has millisecond resolution, so two sequential steps created
   * in the same millisecond tie and the earlier one is not "before" the target. Steps that a
   * test expects to be kept wait for the next millisecond before returning, so the next step is
   * always created in a later millisecond.
   */
  async function waitForNextMillisecond() {
    const start = Date.now()
    while (Date.now() <= start) await Bun.sleep(1)
  }

  /**
   * Simple linear action with 3 steps
   */
  const linearAction = defineAction()({
    name: 'linear-action',
    version: '1.0.0',
    input: z.object({
      failAtStep: z.optional(z.number()),
    }),
    output: z.object({
      steps: z.array(z.string()),
    }),
    steps: {
      concurrency: 10,
      retry: { limit: 0, factor: 2, minTimeout: 100, maxTimeout: 500 },
      expire: 60000,
    },
    handler: async (ctx) => {
      const steps: string[] = []

      await ctx.step('step-1', async () => {
        if (ctx.input['failAtStep'] === 1) throw new Error('Step 1 failed')
        steps.push('step-1')
        await waitForNextMillisecond()
        return { completed: 'step-1' }
      })

      await ctx.step('step-2', async () => {
        if (ctx.input['failAtStep'] === 2) throw new Error('Step 2 failed')
        steps.push('step-2')
        await waitForNextMillisecond()
        return { completed: 'step-2' }
      })

      await ctx.step('step-3', async () => {
        if (ctx.input['failAtStep'] === 3) throw new Error('Step 3 failed')
        steps.push('step-3')
        return { completed: 'step-3' }
      })

      return { steps }
    },
  })

  /**
   * Action with nested steps for testing time travel from nested step
   */
  const nestedAction = defineAction()({
    name: 'nested-action',
    version: '1.0.0',
    input: z.object({
      failAtStep: z.optional(z.string()),
    }),
    output: z.object({
      executed: z.array(z.string()),
    }),
    steps: {
      concurrency: 10,
      retry: { limit: 0, factor: 2, minTimeout: 100, maxTimeout: 500 },
      expire: 60000,
    },
    handler: async (ctx) => {
      const executed: string[] = []

      await ctx.step('parent-1', async (stepCtx) => {
        executed.push('parent-1-start')

        await stepCtx.step('child-1-1', async () => {
          if (ctx.input['failAtStep'] === 'child-1-1') throw new Error('child-1-1 failed')
          executed.push('child-1-1')
          await waitForNextMillisecond()
          return { done: true }
        })

        await stepCtx.step('child-1-2', async () => {
          if (ctx.input['failAtStep'] === 'child-1-2') throw new Error('child-1-2 failed')
          executed.push('child-1-2')
          return { done: true }
        })

        executed.push('parent-1-end')
        await waitForNextMillisecond()
        return { completed: true }
      })

      await ctx.step('parent-2', async () => {
        if (ctx.input['failAtStep'] === 'parent-2') throw new Error('parent-2 failed')
        executed.push('parent-2')
        return { completed: true }
      })

      return { executed }
    },
  })

  /**
   * Action with parallel steps for testing parallel step preservation during time travel
   */
  const branchAction = defineAction()({
    name: 'branch-action',
    version: '1.0.0',
    input: z.object({
      failAtStep: z.optional(z.string()),
    }),
    output: z.object({
      executed: z.array(z.string()),
    }),
    steps: {
      concurrency: 10,
      retry: { limit: 0, factor: 2, minTimeout: 100, maxTimeout: 500 },
      expire: 60000,
    },
    handler: async (ctx) => {
      const executed: string[] = []

      // Two root-level parallel steps
      const branchA = ctx.step(
        'branch-a',
        async () => {
          executed.push('branch-a')
          return { result: 'a' }
        },
        { parallel: true },
      )
      const branchB = ctx.step(
        'branch-b',
        async () => {
          if (ctx.input['failAtStep'] === 'branch-b') {
            // Fail only once branch-a has completed: the failure aborts every running sibling,
            // so without this the completed sibling the tests rely on depends on timing.
            await branchA
            throw new Error('branch-b failed')
          }
          executed.push('branch-b')
          return { result: 'b' }
        },
        { parallel: true },
      )
      await Promise.all([branchA, branchB])

      await ctx.step('final-step', async () => {
        if (ctx.input['failAtStep'] === 'final-step') throw new Error('final-step failed')
        executed.push('final-step')
        return { done: true }
      })

      return { executed }
    },
  })

  /**
   * Action with nested parallel steps - parallel steps that contain nested steps
   * This tests the edge case where time travel targets a step inside a parallel step
   * and sibling parallel steps with their own children should be preserved
   */
  const nestedBranchAction = defineAction()({
    name: 'nested-branch-action',
    version: '1.0.0',
    input: z.object({
      failAtStep: z.optional(z.string()),
    }),
    output: z.object({
      executed: z.array(z.string()),
    }),
    steps: {
      concurrency: 10,
      retry: { limit: 0, factor: 2, minTimeout: 100, maxTimeout: 500 },
      expire: 60000,
    },
    handler: async (ctx) => {
      const executed: string[] = []

      // Parent step with multiple parallel children, each with nested steps
      await ctx.step('parent', async (parentCtx) => {
        executed.push('parent-start')

        await Promise.all([
          // Branch A with nested steps
          parentCtx.step(
            'branch-a',
            async (branchACtx) => {
              executed.push('branch-a-start')
              await branchACtx.step('child-a-1', async () => {
                executed.push('child-a-1')
                return { done: true }
              })
              await branchACtx.step('child-a-2', async () => {
                executed.push('child-a-2')
                return { done: true }
              })
              executed.push('branch-a-end')
              return { result: 'a' }
            },
            { parallel: true },
          ),
          // Branch B with nested steps (target for time travel)
          parentCtx.step(
            'branch-b',
            async (branchBCtx) => {
              executed.push('branch-b-start')
              await branchBCtx.step('child-b-1', async () => {
                if (ctx.input['failAtStep'] === 'child-b-1') throw new Error('child-b-1 failed')
                executed.push('child-b-1')
                await waitForNextMillisecond()
                return { done: true }
              })
              await branchBCtx.step('child-b-2', async () => {
                if (ctx.input['failAtStep'] === 'child-b-2') throw new Error('child-b-2 failed')
                executed.push('child-b-2')
                return { done: true }
              })
              executed.push('branch-b-end')
              return { result: 'b' }
            },
            { parallel: true },
          ),
          // Branch C with nested steps
          parentCtx.step(
            'branch-c',
            async (branchCCtx) => {
              executed.push('branch-c-start')
              await branchCCtx.step('child-c-1', async () => {
                executed.push('child-c-1')
                return { done: true }
              })
              executed.push('branch-c-end')
              return { result: 'c' }
            },
            { parallel: true },
          ),
        ])

        executed.push('parent-end')
        return { completed: true }
      })

      return { executed }
    },
  })

  // =============================================================================
  // Test Suite Runner
  // =============================================================================

  function runTests(name: string, factory: AdapterFactory) {
    describe(`Time Travel Tests with ${name}`, () => {
      let adapterInstance: AdapterInstance
      let client: Client<any, any>

      beforeEach(async () => {
        adapterInstance = await factory.create()
        client = new Client({
          database: adapterInstance.adapter,
          actions: { linearAction, nestedAction, branchAction, nestedBranchAction },
          syncPattern: false, // Manual fetching for tests
          logger: 'silent',
        })
        await client.start()
      })

      afterEach(async () => {
        await client?.stop()
        await adapterInstance?.deleteDb()
      })

      // =========================================================================
      // Basic Time Travel Tests
      // =========================================================================

      describe('Basic Time Travel', () => {
        it.each([false, true])('preserves custom Adapter time-travel result %s', async (result) => {
          const jobId = crypto.randomUUID()
          const stepId = crypto.randomUUID()
          // The Adapter is a public extension boundary. Client must not bypass a
          // custom implementation or reinterpret its result as a built-in SQL operation.
          adapterInstance.adapter.timeTravelJob = async (options) => {
            expect(options).toEqual({ jobId, stepId })
            return result
          }
          expect(await client.timeTravelJob(jobId, stepId)).toBe(result)
        })

        it('should time travel from a root step in completed job', async () => {
          // Run a successful job
          const jobId = await client.runAction('linearAction', {})
          await client.fetch({ batchSize: 1 })
          const job = await client.waitForJob(jobId, { timeout: 5000 })
          expectToBeDefined(job)
          expect(job?.status).toBe(JOB_STATUS_COMPLETED)

          // Get steps
          const { steps } = await client.getJobSteps({ jobId })
          expect(steps.length).toBe(3)
          const step2 = steps.find((s) => s.name === 'step-2')
          expectToBeDefined(step2)

          // Time travel to step-2
          const success = await client.timeTravelJob(jobId, step2!.id)
          expect(success).toBe(true)

          // Job should be reset to created
          const resetJob = await client.getJobById(jobId)
          expectToBeDefined(resetJob)
          expect(resetJob?.status).toBe(JOB_STATUS_CREATED)

          // step-1 should still be completed, step-2 and step-3 should be reset/deleted
          const { steps: stepsAfter } = await client.getJobSteps({ jobId })
          const step1After = stepsAfter.find((s) => s.name === 'step-1')
          const step2After = stepsAfter.find((s) => s.name === 'step-2')
          const step3After = stepsAfter.find((s) => s.name === 'step-3')

          expectToBeDefined(step1After)
          expect(step1After?.status).toBe(STEP_STATUS_COMPLETED) // Kept
          expectToBeDefined(step2After)
          expect(step2After?.status).toBe(STEP_STATUS_ACTIVE) // Reset
          expect(step3After).toBeUndefined() // Deleted
        })

        it('should time travel from a step in failed job', async () => {
          // Run a job that fails at step 2
          const jobId = await client.runAction('linearAction', { failAtStep: 2 })
          await client.fetch({ batchSize: 1 })
          const job = await client.waitForJob(jobId, { timeout: 5000 })
          expectToBeDefined(job)
          expect(job?.status).toBe(JOB_STATUS_FAILED)

          // Get steps
          const { steps } = await client.getJobSteps({ jobId })
          expect(steps.length).toBe(2) // step-1 and step-2

          const step2 = steps.find((s) => s.name === 'step-2')
          expectToBeDefined(step2)

          // Time travel to step-2 (the failed step)
          const success = await client.timeTravelJob(jobId, step2!.id)
          expect(success).toBe(true)

          // Job should be reset to created
          const resetJob = await client.getJobById(jobId)
          expectToBeDefined(resetJob)
          expect(resetJob?.status).toBe(JOB_STATUS_CREATED)
        })
      })

      // =========================================================================
      // Nested Steps Time Travel Tests
      // =========================================================================

      describe('Nested Steps Time Travel', () => {
        it('should time travel from nested child step (ancestors re-run)', async () => {
          // Run a successful job with nested steps
          const jobId = await client.runAction('nestedAction', {})
          await client.fetch({ batchSize: 1 })
          const job = await client.waitForJob(jobId, { timeout: 5000 })
          expectToBeDefined(job)
          expect(job?.status).toBe(JOB_STATUS_COMPLETED)

          // Get steps
          const { steps } = await client.getJobSteps({ jobId })
          expect(steps.length).toBe(4) // parent-1, child-1-1, child-1-2, parent-2

          const child11 = steps.find((s) => s.name === 'child-1-1')
          const parent1 = steps.find((s) => s.name === 'parent-1')
          expectToBeDefined(child11)
          expectToBeDefined(parent1)

          // Time travel to child-1-1
          const success = await client.timeTravelJob(jobId, child11!.id)
          expect(success).toBe(true)

          // Job should be reset to created
          const resetJob = await client.getJobById(jobId)
          expectToBeDefined(resetJob)
          expect(resetJob?.status).toBe(JOB_STATUS_CREATED)

          // parent-1 should be reset (ancestor)
          // child-1-1 should be reset (target)
          // child-1-2 and parent-2 should be deleted
          const { steps: stepsAfter } = await client.getJobSteps({ jobId })

          const parent1After = stepsAfter.find((s) => s.name === 'parent-1')
          const child11After = stepsAfter.find((s) => s.name === 'child-1-1')
          const child12After = stepsAfter.find((s) => s.name === 'child-1-2')
          const parent2After = stepsAfter.find((s) => s.name === 'parent-2')

          expectToBeDefined(parent1After)
          expect(parent1After?.status).toBe(STEP_STATUS_ACTIVE) // Ancestor - reset
          expectToBeDefined(child11After)
          expect(child11After?.status).toBe(STEP_STATUS_ACTIVE) // Target - reset
          expect(child12After).toBeUndefined() // Deleted (came after)
          expect(parent2After).toBeUndefined() // Deleted (came after)
        })

        it('should time travel to second child step', async () => {
          // Run a successful job with nested steps
          const jobId = await client.runAction('nestedAction', {})
          await client.fetch({ batchSize: 1 })
          const job = await client.waitForJob(jobId, { timeout: 5000 })
          expectToBeDefined(job)
          expect(job?.status).toBe(JOB_STATUS_COMPLETED)

          // Get steps
          const { steps } = await client.getJobSteps({ jobId })

          const child12 = steps.find((s) => s.name === 'child-1-2')
          expectToBeDefined(child12)

          // Time travel to child-1-2
          const success = await client.timeTravelJob(jobId, child12!.id)
          expect(success).toBe(true)

          // Check steps after time travel
          const { steps: stepsAfter } = await client.getJobSteps({ jobId })

          const parent1After = stepsAfter.find((s) => s.name === 'parent-1')
          const child11After = stepsAfter.find((s) => s.name === 'child-1-1')
          const child12After = stepsAfter.find((s) => s.name === 'child-1-2')
          const parent2After = stepsAfter.find((s) => s.name === 'parent-2')

          expectToBeDefined(parent1After)
          expect(parent1After?.status).toBe(STEP_STATUS_ACTIVE) // Ancestor - reset
          expectToBeDefined(child11After)
          expect(child11After?.status).toBe(STEP_STATUS_COMPLETED) // Completed before target - kept
          expectToBeDefined(child12After)
          expect(child12After?.status).toBe(STEP_STATUS_ACTIVE) // Target - reset
          expect(parent2After).toBeUndefined() // Deleted (came after parent-1)
        })

        it('keeps an earlier sibling created less than a millisecond before the target', async () => {
          // On native PostgreSQL, sequential steps can be created in the same millisecond with
          // distinct microseconds. Restoring the archived job must keep those microseconds:
          // otherwise both siblings tie, and the strict "created before the target" rule deletes
          // the completed earlier one.
          const jobId = await client.runAction('nestedAction', {})
          await client.fetch({ batchSize: 1 })
          const job = await client.waitForJob(jobId, { timeout: 5000 })
          expect(job?.status).toBe(JOB_STATUS_COMPLETED)

          const { steps } = await client.getJobSteps({ jobId })
          const child12 = steps.find((s) => s.name === 'child-1-2')
          expectToBeDefined(child12)

          // Completed jobs are archived; set sub-millisecond creation times there.
          await elapsedSql(
            adapterInstance.adapter,
            sql`
          UPDATE duron.job_steps_archive
          SET created_at = CASE name
            WHEN 'parent-1' THEN '2026-01-01T00:00:00.000000Z'::timestamptz
            WHEN 'child-1-1' THEN '2026-01-01T00:00:00.000100Z'::timestamptz
            WHEN 'child-1-2' THEN '2026-01-01T00:00:00.000900Z'::timestamptz
            WHEN 'parent-2' THEN '2026-01-01T00:00:00.002000Z'::timestamptz
          END
          WHERE job_id = ${jobId}
        `,
          )

          expect(await client.timeTravelJob(jobId, child12!.id)).toBe(true)

          const after = await elapsedSql<{
            name: string
            status: string
            output: unknown
            us: string
          }>(
            adapterInstance.adapter,
            sql`
          SELECT name, status, output, to_char(created_at AT TIME ZONE 'UTC', 'SS.US') AS us
          FROM duron.job_steps_active WHERE job_id = ${jobId} ORDER BY created_at
        `,
          )
          expect(after).toEqual([
            { name: 'parent-1', status: STEP_STATUS_ACTIVE, output: null, us: '00.000000' },
            {
              name: 'child-1-1',
              status: STEP_STATUS_COMPLETED,
              output: { done: true },
              us: '00.000100',
            },
            { name: 'child-1-2', status: STEP_STATUS_ACTIVE, output: null, us: '00.000900' },
          ])
        })
      })

      // =========================================================================
      // Branch Steps Time Travel Tests
      // =========================================================================

      describe('Branch Steps Time Travel', () => {
        it('should preserve completed parallel siblings during time travel', async () => {
          // Run a job that fails at final-step
          const jobId = await client.runAction('branchAction', { failAtStep: 'final-step' })
          await client.fetch({ batchSize: 1 })
          const job = await client.waitForJob(jobId, { timeout: 5000 })
          expectToBeDefined(job)
          expect(job?.status).toBe(JOB_STATUS_FAILED)

          // Get steps
          const { steps } = await client.getJobSteps({ jobId })

          // Find the final-step
          const finalStep = steps.find((s) => s.name === 'final-step')
          expectToBeDefined(finalStep)

          // Time travel to final-step
          const success = await client.timeTravelJob(jobId, finalStep!.id)
          expect(success).toBe(true)

          // Check steps after time travel
          const { steps: stepsAfter } = await client.getJobSteps({ jobId })

          const branchAAfter = stepsAfter.find((s) => s.name === 'branch-a')
          const branchBAfter = stepsAfter.find((s) => s.name === 'branch-b')
          const finalStepAfter = stepsAfter.find((s) => s.name === 'final-step')

          // Both parallel steps should be preserved (completed before final-step)
          expectToBeDefined(branchAAfter)
          expect(branchAAfter?.status).toBe(STEP_STATUS_COMPLETED)
          expectToBeDefined(branchBAfter)
          expect(branchBAfter?.status).toBe(STEP_STATUS_COMPLETED)

          // final-step should be reset
          expectToBeDefined(finalStepAfter)
          expect(finalStepAfter?.status).toBe(STEP_STATUS_ACTIVE)
        })

        it('should keep parallel sibling when time traveling to another parallel step', async () => {
          // Run a job that fails at branch-b
          const jobId = await client.runAction('branchAction', { failAtStep: 'branch-b' })
          await client.fetch({ batchSize: 1 })
          const job = await client.waitForJob(jobId, { timeout: 5000 })
          expectToBeDefined(job)
          expect(job?.status).toBe(JOB_STATUS_FAILED)

          // Get steps - branch-a should be completed, branch-b should be failed
          const { steps } = await client.getJobSteps({ jobId })

          const branchA = steps.find((s) => s.name === 'branch-a')
          const branchB = steps.find((s) => s.name === 'branch-b')
          expectToBeDefined(branchA)
          expectToBeDefined(branchB)

          // Time travel to branch-b
          const success = await client.timeTravelJob(jobId, branchB!.id)
          expect(success).toBe(true)

          // Check steps after time travel
          const { steps: stepsAfter } = await client.getJobSteps({ jobId })

          const branchAAfter = stepsAfter.find((s) => s.name === 'branch-a')
          const branchBAfter = stepsAfter.find((s) => s.name === 'branch-b')

          // branch-a should be preserved (completed parallel sibling)
          expectToBeDefined(branchAAfter)
          expect(branchAAfter?.status).toBe(STEP_STATUS_COMPLETED)

          // branch-b should be reset (target)
          expectToBeDefined(branchBAfter)
          expect(branchBAfter?.status).toBe(STEP_STATUS_ACTIVE)
        })

        it('should preserve sibling parallel steps AND their children when time traveling to nested step in a parallel step', async () => {
          // This tests the edge case from processOrder: time traveling to a step inside
          // a parallel step should preserve sibling parallel steps AND all their nested children
          // Complete the graph first: an early parallel failure can fail unfinished
          // siblings, which are not covered by the completed-sibling retention rule.
          const jobId = await client.runAction('nestedBranchAction', {})
          await client.fetch({ batchSize: 1 })
          const job = await client.waitForJob(jobId, { timeout: 10000 })
          expectToBeDefined(job)
          expect(job?.status).toBe(JOB_STATUS_COMPLETED)

          // Get steps before time travel
          const { steps } = await client.getJobSteps({ jobId })

          // Verify initial state: parallel siblings and their children are completed
          const branchA = steps.find((s) => s.name === 'branch-a')
          const childA1 = steps.find((s) => s.name === 'child-a-1')
          const childA2 = steps.find((s) => s.name === 'child-a-2')
          const branchC = steps.find((s) => s.name === 'branch-c')
          const childC1 = steps.find((s) => s.name === 'child-c-1')
          const childB1 = steps.find((s) => s.name === 'child-b-1')
          const childB2 = steps.find((s) => s.name === 'child-b-2')

          expectToBeDefined(branchA)
          expectToBeDefined(childA1)
          expectToBeDefined(childA2)
          expectToBeDefined(branchC)
          expectToBeDefined(childC1)
          expectToBeDefined(childB1)
          expectToBeDefined(childB2)
          // Preservation requires completed siblings, not merely existing steps.
          for (const step of [branchA, childA1, childA2, branchC, childC1]) {
            expect(step.status).toBe(STEP_STATUS_COMPLETED)
          }

          // Time travel to child-b-2 (nested inside parallel step b)
          const success = await client.timeTravelJob(jobId, childB2!.id)
          expect(success).toBe(true)

          // Check steps after time travel
          const { steps: stepsAfter } = await client.getJobSteps({ jobId })

          // branch-a should be preserved WITH its children
          const branchAAfter = stepsAfter.find((s) => s.name === 'branch-a')
          const childA1After = stepsAfter.find((s) => s.name === 'child-a-1')
          const childA2After = stepsAfter.find((s) => s.name === 'child-a-2')

          expectToBeDefined(branchAAfter)
          expect(branchAAfter?.status).toBe(STEP_STATUS_COMPLETED)
          expectToBeDefined(childA1After)
          expect(childA1After?.status).toBe(STEP_STATUS_COMPLETED)
          expectToBeDefined(childA2After)
          expect(childA2After?.status).toBe(STEP_STATUS_COMPLETED)

          // branch-c should be preserved WITH its children
          const branchCAfter = stepsAfter.find((s) => s.name === 'branch-c')
          const childC1After = stepsAfter.find((s) => s.name === 'child-c-1')

          expectToBeDefined(branchCAfter)
          expect(branchCAfter?.status).toBe(STEP_STATUS_COMPLETED)
          expectToBeDefined(childC1After)
          expect(childC1After?.status).toBe(STEP_STATUS_COMPLETED)

          // branch-b should be reset to active (ancestor of target)
          const branchBAfter = stepsAfter.find((s) => s.name === 'branch-b')
          expectToBeDefined(branchBAfter)
          expect(branchBAfter?.status).toBe(STEP_STATUS_ACTIVE)

          // child-b-1 should be preserved (sibling before target in same parallel step, completed)
          const childB1After = stepsAfter.find((s) => s.name === 'child-b-1')
          expectToBeDefined(childB1After)
          expect(childB1After?.status).toBe(STEP_STATUS_COMPLETED)

          // child-b-2 should be reset (target)
          const childB2After = stepsAfter.find((s) => s.name === 'child-b-2')
          expectToBeDefined(childB2After)
          expect(childB2After?.status).toBe(STEP_STATUS_ACTIVE)

          // parent should be reset (ancestor of target)
          const parentAfter = stepsAfter.find((s) => s.name === 'parent')
          expectToBeDefined(parentAfter)
          expect(parentAfter?.status).toBe(STEP_STATUS_ACTIVE)
        })
      })

      // =========================================================================
      // Re-execution After Time Travel Tests
      // =========================================================================

      describe('Re-execution After Time Travel', () => {
        it('should complete job after time travel and re-execution', async () => {
          const jobId = await client.runAction('linearAction', {})
          await client.fetch({ batchSize: 1 })
          const job = await client.waitForJob(jobId, { timeout: 5000 })
          expect(job?.status).toBe(JOB_STATUS_COMPLETED)
          expect(job?.output).toEqual({ steps: ['step-1', 'step-2', 'step-3'] })

          const { steps } = await client.getJobSteps({ jobId })
          const step1 = steps.find((s) => s.name === 'step-1')
          const step2 = steps.find((s) => s.name === 'step-2')
          expectToBeDefined(step1)
          expectToBeDefined(step2)
          expect(await client.timeTravelJob(jobId, step2.id)).toBe(true)

          // The job runs again from step-2: the kept step-1 returns its stored output
          // without running its handler.
          await client.fetch({ batchSize: 1 })
          const rerun = await client.waitForJob(jobId, { timeout: 5000 })
          expect(rerun?.status).toBe(JOB_STATUS_COMPLETED)
          expect(rerun?.output).toEqual({ steps: ['step-2', 'step-3'] })
          const { steps: stepsAfter } = await client.getJobSteps({ jobId })
          expect(stepsAfter.map((s) => s.name).toSorted()).toEqual(['step-1', 'step-2', 'step-3'])
          expect(stepsAfter.find((s) => s.name === 'step-1')?.id).toBe(step1.id)
          expect(stepsAfter.every((s) => s.status === STEP_STATUS_COMPLETED)).toBe(true)
        })
      })
    })
  }

  // Public Adapter fixtures: foreign parent IDs are accepted inputs, not StepManager graphs.
  async function createActiveJob(adapter: Adapter, groupKey: string) {
    const jobId = await adapter.createJob({
      queue: 'time-travel-isolation',
      groupKey,
      input: {},
      timeoutMs: 60000,
      checksum: 'isolation',
      concurrencyLimit: 10,
      concurrencyStepLimit: 10,
    })
    expectToBeDefined(jobId)
    expect((await adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([jobId])
    return jobId
  }

  async function createCompletedStep(
    adapter: Adapter,
    jobId: string,
    name: string,
    parentStepId: string | null = null,
    parallel = false,
  ) {
    const step = await adapter.createOrRecoverJobStep({
      jobId,
      name,
      parentStepId,
      parallel,
      timeoutMs: 60000,
      retriesLimit: 3,
    })
    expectToBeDefined(step)
    expect(await adapter.completeJobStep({ stepId: step.id, output: { saved: name } })).toBe(true)
    return step.id
  }

  // Agreed native observation seam: public detail lookup intentionally hides storage
  // membership. Read only the default test schema; all fixture mutations remain public.
  async function getJobStorage(adapter: Adapter, jobId: string) {
    type Membership = { active: boolean; archived: boolean }
    const { db } = adapter as unknown as {
      db: { execute: (query: SQL) => Promise<Membership[] | { rows: Membership[] }> }
    }
    const result = await db.execute(sql`
    SELECT
      EXISTS(SELECT 1 FROM duron.jobs_active WHERE id = ${jobId}) AS active,
      EXISTS(SELECT 1 FROM duron.jobs_archive WHERE id = ${jobId}) AS archived
  `)
    return ('rows' in result ? result.rows : result)[0]
  }

  function runIsolationTests(factory: AdapterFactory) {
    describe(`Time Travel Job Isolation (${factory.name})`, () => {
      it.each(['direct parent', 'ancestor after a same-job hop'])(
        'stops at a foreign %s without changing its job or step',
        async (relationship) => {
          const { adapter, deleteDb } = await factory.create({ logger: 'silent' })
          try {
            adapter.setId(crypto.randomUUID())
            const foreignJobId = await createActiveJob(adapter, 'foreign')
            const foreignStepId = await createCompletedStep(adapter, foreignJobId, 'foreign-root')
            const foreignJobBefore = await adapter.getJobById(foreignJobId)
            const foreignStepBefore = await adapter.getJobStepById(foreignStepId)
            expect(foreignJobBefore?.status).toBe(JOB_STATUS_ACTIVE)
            expect(foreignStepBefore?.output).toEqual({ saved: 'foreign-root' })
            expect(foreignStepBefore?.finishedAt).toBeInstanceOf(Date)

            const jobId = await createActiveJob(adapter, 'requested')
            const parentId =
              relationship === 'direct parent'
                ? foreignStepId
                : await createCompletedStep(adapter, jobId, 'same-job-parent', foreignStepId)
            const targetId = await createCompletedStep(adapter, jobId, 'target', parentId)
            // This later root is NOT a sibling of target. Traversing the foreign root
            // would incorrectly preserve it as that ancestor's parallel sibling,
            // even if the ancestor UPDATE alone were guarded by job_id.
            const laterRootId = await createCompletedStep(adapter, jobId, 'later-root', null, true)
            expect(await adapter.completeJob({ jobId, output: { saved: 'requested-job' } })).toBe(
              true,
            )

            expect(await adapter.timeTravelJob({ jobId, stepId: targetId })).toBe(true)
            expect(await adapter.getJobById(foreignJobId)).toEqual(foreignJobBefore)
            expect(await adapter.getJobStepById(foreignStepId)).toEqual(foreignStepBefore)
            expect(await adapter.getJobStepById(laterRootId)).toBeNull()
            expect(await adapter.getJobStepById(targetId)).toMatchObject({
              status: STEP_STATUS_ACTIVE,
              output: null,
              finishedAt: null,
              parentStepId: parentId,
            })
            if (relationship !== 'direct parent') {
              expect(await adapter.getJobStepById(parentId)).toMatchObject({
                status: STEP_STATUS_ACTIVE,
                output: null,
                finishedAt: null,
                parentStepId: foreignStepId,
              })
            }
            expect(await adapter.getJobById(jobId)).toMatchObject({
              status: JOB_STATUS_CREATED,
              output: null,
              finishedAt: null,
            })
          } finally {
            await adapter.stop()
            await deleteDb()
          }
        },
      )

      it('returns false for an active job and leaves the job and its steps unchanged', async () => {
        const { adapter, deleteDb } = await factory.create({ logger: 'silent' })
        try {
          adapter.setId(crypto.randomUUID())
          const jobId = await createActiveJob(adapter, 'active-target')
          const stepId = await createCompletedStep(adapter, jobId, 'saved-step')
          const jobBefore = await adapter.getJobById(jobId)
          const stepBefore = await adapter.getJobStepById(stepId)
          expect(jobBefore?.status).toBe(JOB_STATUS_ACTIVE)

          expect(await adapter.timeTravelJob({ jobId, stepId })).toBe(false)
          expect(await adapter.getJobById(jobId)).toEqual(jobBefore)
          expect(await adapter.getJobStepById(stepId)).toEqual(stepBefore)
        } finally {
          await adapter.stop()
          await deleteDb()
        }
      })

      it.each([JOB_STATUS_COMPLETED, JOB_STATUS_FAILED, JOB_STATUS_CANCELLED])(
        'keeps an archived %s job archived when time travel returns false for a missing target',
        async (status) => {
          const { adapter, deleteDb } = await factory.create({ logger: 'silent' })
          try {
            adapter.setId(crypto.randomUUID())
            const jobId = await createActiveJob(adapter, 'invalid-target')
            const stepId = await createCompletedStep(adapter, jobId, 'saved-step')
            if (status === JOB_STATUS_COMPLETED) {
              expect(await adapter.completeJob({ jobId, output: { saved: 'job-output' } })).toBe(
                true,
              )
            } else if (status === JOB_STATUS_FAILED) {
              expect(await adapter.failJob({ jobId, error: { message: 'saved-error' } })).toBe(true)
            } else {
              expect(await adapter.cancelJob({ jobId })).toBe(true)
            }
            const jobBefore = await adapter.getJobById(jobId)
            const stepBefore = await adapter.getJobStepById(stepId)
            expect(jobBefore?.status).toBe(status)
            expect(await getJobStorage(adapter, jobId)).toEqual({ active: false, archived: true })
            const missingStepId = crypto.randomUUID()
            expect(await adapter.getJobStepById(missingStepId)).toBeNull()

            expect(await adapter.timeTravelJob({ jobId, stepId: missingStepId })).toBe(false)
            expect(await adapter.getJobById(jobId)).toEqual(jobBefore)
            expect(await adapter.getJobStepById(stepId)).toEqual(stepBefore)
            // The false result rolled the restore back: the job and step stay archived.
            expect(await getJobStorage(adapter, jobId)).toEqual({ active: false, archived: true })
          } finally {
            await adapter.stop()
            await deleteDb()
          }
        },
      )
    })
  }

  // Seeded/native precision seam: Date results cannot expose the sub-millisecond
  // differences under test. Keep PostgreSQL on one query session for SET/reset;
  // provisioning and normal database deletion use the existing factory helper.
  async function createElapsedFixture(factory: AdapterFactory): Promise<AdapterInstance> {
    if (factory.name === 'pglite') return factory.create()
    const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
    const connection = new URL(CONNECTION_URL)
    return {
      adapter: new PostgresAdapter({
        connection: {
          host: connection.hostname,
          port: Number(connection.port),
          database: connection.pathname.slice(1),
          username: connection.username,
          password: connection.password,
          max: 1,
        },
      }),
      connectionUrl: CONNECTION_URL,
      deleteDb,
    }
  }

  // Move an archived job and its steps to active storage unchanged (legacy stranded state).
  async function strandInActiveStorage(adapter: Adapter, jobId: string): Promise<void> {
    const jobColumns = sql.raw(`id, action_name, group_key, description, status, checksum, input,
    output, error, timeout_ms, expires_at, started_at, finished_at, client_id, concurrency_limit,
    concurrency_step_limit, created_at, updated_at`)
    const stepColumns = sql.raw(`id, job_id, parent_step_id, parallel, name, status, output, error,
    started_at, finished_at, timeout_ms, expires_at, retries_limit, retries_count, delayed_ms,
    history_failed_attempts, created_at, updated_at`)
    await elapsedSql(
      adapter,
      sql`INSERT INTO duron.jobs_active (${jobColumns})
      SELECT ${jobColumns} FROM duron.jobs_archive WHERE id = ${jobId}`,
    )
    await elapsedSql(
      adapter,
      sql`INSERT INTO duron.job_steps_active (${stepColumns})
      SELECT ${stepColumns} FROM duron.job_steps_archive WHERE job_id = ${jobId}`,
    )
    await elapsedSql(adapter, sql`DELETE FROM duron.jobs_archive WHERE id = ${jobId}`)
  }

  async function elapsedSql<Row>(adapter: Adapter, query: SQL): Promise<Row[]> {
    const { db } = adapter as unknown as {
      db: { execute: (query: SQL) => Promise<Row[] | { rows: Row[] }> }
    }
    const result = await db.execute(query)
    return 'rows' in result ? result.rows : result
  }

  type RetainedTimes = {
    id: string
    start: string
    finish: string | null
    created: string
    expires: string | null
    history: unknown
    status: string
    output: unknown
    updated: string
  }

  function runElapsedTests(factory: AdapterFactory) {
    describe(`Time Travel Elapsed Shift (${factory.name}; seeded/native precision)`, () => {
      const transitions = [
        {
          zone: 'UTC',
          start: '2024-03-10 06:30:00.123456+00',
          finish: '2024-03-10 07:30:00.654321+00',
        },
        {
          zone: 'UTC',
          start: '2024-11-03 05:30:00.123456+00',
          finish: '2024-11-03 06:30:00.654321+00',
        },
        {
          zone: 'America/New_York',
          start: '2024-03-10 06:30:00.123456+00',
          finish: '2024-03-10 07:30:00.654321+00',
        },
        {
          zone: 'America/New_York',
          start: '2024-11-03 05:30:00.123456+00',
          finish: '2024-11-03 06:30:00.654321+00',
        },
        {
          zone: 'Australia/Lord_Howe',
          start: '2024-10-05 15:00:00.123456+00',
          finish: '2024-10-05 16:00:00.654321+00',
        },
        {
          zone: 'Australia/Lord_Howe',
          start: '2024-04-06 14:30:00.123456+00',
          finish: '2024-04-06 15:30:00.654321+00',
        },
      ]
      it.each(
        transitions.flatMap((transition) => [
          { ...transition, storage: 'active' },
          { ...transition, storage: 'archive' },
        ]),
      )(
        'preserves elapsed endpoints in $zone from $start ($storage)',
        async ({ zone, start, finish, storage }) => {
          const { adapter, deleteDb } = await createElapsedFixture(factory)
          let originalZone: string | undefined
          try {
            adapter.setId(crypto.randomUUID())
            const jobId = await createActiveJob(adapter, 'elapsed-shift')
            const retainedId = await createCompletedStep(adapter, jobId, 'retained', null, true)
            const unfinished = await adapter.createOrRecoverJobStep({
              jobId,
              name: 'unfinished-descendant',
              parentStepId: retainedId,
              timeoutMs: 60000,
              retriesLimit: 3,
            })
            expectToBeDefined(unfinished)
            const targetId = await createCompletedStep(adapter, jobId, 'target')
            expect(await adapter.completeJob({ jobId, output: { saved: 'elapsed-job' } })).toBe(
              true,
            )
            if (storage === 'active') {
              // Seeded SQL (labelled): a terminal graph in active storage, as an older version's
              // false time travel left it (a false result now rolls back).
              await strandInActiveStorage(adapter, jobId)
            }
            expect(await getJobStorage(adapter, jobId)).toEqual({
              active: storage === 'active',
              archived: storage === 'archive',
            })
            const table = sql.identifier(`job_steps_${storage}`)
            const [session] = await elapsedSql<{ zone: string; pid: number }>(
              adapter,
              sql`
          SELECT current_setting('TimeZone') AS zone, pg_backend_pid() AS pid
        `,
            )
            originalZone = session!.zone
            await elapsedSql(adapter, sql`SELECT set_config('TimeZone', ${zone}, false)`)
            await elapsedSql(
              adapter,
              sql`
          UPDATE duron.${table} SET
            started_at = CASE WHEN id = ${retainedId} THEN ${start}::timestamptz
              ELSE ${finish}::timestamptz + interval '1.580246 seconds' END,
            finished_at = CASE WHEN id = ${retainedId} THEN ${finish}::timestamptz ELSE NULL END,
            history_failed_attempts = '{"opaque":"retained-history"}'::jsonb
          WHERE id IN (${retainedId}, ${unfinished!.id})
        `,
            )
            // Archive restoration is SQL-native, so both storages keep microseconds.
            const readTimes = (source: ReturnType<typeof sql.identifier>) =>
              elapsedSql<RetainedTimes>(
                adapter,
                sql`
            SELECT id, (extract(epoch FROM started_at) * 1000000)::bigint::text AS start,
              (extract(epoch FROM finished_at) * 1000000)::bigint::text AS finish,
              created_at::text AS created, expires_at::text AS expires,
              history_failed_attempts AS history, status, output,
              (extract(epoch FROM updated_at) * 1000000)::bigint::text AS updated
            FROM duron.${source}
            WHERE id IN (${retainedId}, ${unfinished!.id}) ORDER BY id
          `,
              )
            const before = await readTimes(table)
            expect(before).toHaveLength(2)
            expect(await adapter.timeTravelJob({ jobId, stepId: targetId })).toBe(true)
            const after = await readTimes(sql.identifier('job_steps_active'))
            expect(after).toHaveLength(2)
            const retained = after.find((step) => step.id === retainedId)!
            // Independent literal: one elapsed hour plus the original fractional difference,
            // from active and archive storage alike.
            expect(BigInt(retained.finish!) - BigInt(retained.start)).toBe(3600530865n)
            const [reference] = await elapsedSql<{ time: string; zone: string; pid: number }>(
              adapter,
              sql`
          SELECT (extract(epoch FROM started_at) * 1000000)::bigint::text AS time,
            current_setting('TimeZone') AS zone, pg_backend_pid() AS pid
          FROM duron.job_steps_active WHERE id = ${targetId}
        `,
            )
            expect(reference!.zone).toBe(zone)
            expect(reference!.pid).toBe(session!.pid)
            expect(retained.start).toBe(reference!.time)
            const earliest = BigInt(before.find((step) => step.id === retainedId)!.start)
            for (const [index, step] of after.entries()) {
              const previous = before[index]!
              expect(step.id).toBe(previous.id)
              expect(BigInt(step.start) - BigInt(reference!.time)).toBe(
                BigInt(previous.start) - earliest,
              )
              if (previous.finish === null) expect(step.finish).toBeNull()
              else
                expect(BigInt(step.finish!) - BigInt(reference!.time)).toBe(
                  BigInt(previous.finish) - earliest,
                )
              expect(step).toMatchObject({
                created: previous.created,
                expires: previous.expires,
                history: previous.history,
                status: previous.status,
                output: previous.output,
                updated: reference!.time,
              })
            }
            expect(await adapter.getJobById(jobId)).toMatchObject({ status: JOB_STATUS_CREATED })
            expect(await adapter.getJobStepById(targetId)).toMatchObject({
              status: STEP_STATUS_ACTIVE,
              output: null,
              finishedAt: null,
            })
          } finally {
            try {
              if (originalZone !== undefined) {
                const [restored] = await elapsedSql<{ zone: string }>(
                  adapter,
                  sql`
              SELECT set_config('TimeZone', ${originalZone}, false) AS zone
            `,
                )
                expect(restored!.zone).toBe(originalZone)
              }
            } finally {
              await adapter.stop()
              await deleteDb()
            }
          }
        },
      )
    })
  }

  // =============================================================================
  // Run Tests for Each Adapter
  // =============================================================================

  runTests('pglite', pgliteFactory)
  runIsolationTests(pgliteFactory)
  runElapsedTests(pgliteFactory)
  // oxlint-disable-next-line useLiteralKeys
  if (process.env['POSTGRES_TEST'] === 'true') {
    runTests('postgres', postgresFactory)
    runIsolationTests(postgresFactory)
    runElapsedTests(postgresFactory)
  }
}

// ============================================================================
// time-travel-archive-lock
// ============================================================================
{
  // Native: time travel locks the archived job row before it copies the job and its steps.
  // A concurrent prune (here an uncommitted DELETE of the archived row) makes it wait; once
  // the prune commits, the time travel finds nothing to restore and returns false. Without
  // the lock it would copy the job from its snapshot and resurrect a pruned job.

  if (process.env['POSTGRES_TEST'] === 'true') {
    it('time travel waits for a concurrent prune of the archived job and restores nothing', async () => {
      const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
      const adapter = new PostgresAdapter({ connection: CONNECTION_URL })
      adapter.setId('tt-archive-lock')
      const pruner = postgres(CONNECTION_URL, { max: 1 })
      const commit = Promise.withResolvers<void>()
      const deleted = Promise.withResolvers<void>()
      let pruning: Promise<unknown> | undefined
      try {
        expect(await adapter.start()).toBe(true)
        const jobId = (await adapter.createJob({
          queue: 'tt-archive-lock',
          groupKey: 'one',
          input: {},
          timeoutMs: 60_000,
          checksum: 'tt',
          concurrencyLimit: 1,
          concurrencyStepLimit: 1,
        }))!
        expect((await adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([jobId])
        const step = await adapter.createOrRecoverJobStep({
          jobId,
          name: 'target',
          timeoutMs: 60_000,
          retriesLimit: 0,
        })
        expect(await adapter.completeJobStep({ stepId: step!.id, output: 1 })).toBe(true)
        expect(await adapter.completeJob({ jobId, output: {} })).toBe(true)

        // A prune holds the archived row (and, by cascade, its steps) until it commits.
        pruning = pruner.begin(async (tx) => {
          await tx`DELETE FROM duron.jobs_archive WHERE id = ${jobId}`
          deleted.resolve()
          await commit.promise
        })
        pruning.catch((error: unknown) => deleted.reject(error))
        await deleted.promise

        let settled = false
        const travel = adapter.timeTravelJob({ jobId, stepId: step!.id }).finally(() => {
          settled = true
        })
        await Bun.sleep(300)
        // It waits on the archive row lock instead of copying a snapshot of the job.
        expect(settled).toBe(false)
        commit.resolve()
        await pruning
        expect(await travel).toBe(false)
        expect(await adapter.getJobById(jobId)).toBeNull()
        expect(await adapter.getJobStepById(step!.id)).toBeNull()
      } finally {
        commit.resolve()
        await pruning?.catch(() => undefined)
        await adapter.stop()
        await pruner.end({ timeout: 5 })
        await deleteDb()
      }
    }, 30_000)
  }
}
