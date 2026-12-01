import { describe, expect, it } from 'bun:test'

import { defineAction } from '../src/action.js'
import { Client } from '../src/client.js'

import { type Adapter, pgliteFactory, postgresFactory } from './adapters.js'

// An aborted step's own status write must happen before its job's terminal write:
// 1. a job that fails waits for its running steps to settle (StepManager.drain);
// 2. a parent step that times out waits for its children before it settles itself.
// Otherwise a slow step write loses the race, returns false (job no longer active) and the
// step is archived as 'active' under a finished job. Fault-injected: the step's failure
// write is held for a while, as on a slow database.

const TEST_MS = 30_000

// A long step body that ends when the step is aborted (so stop does not wait for it).
function sleepUntilAborted(signal: AbortSignal, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

type Trace = {
  ids: Map<string, string>
  created: Map<string, PromiseWithResolvers<void>>
  events: string[]
}

// Pass-through wrappers on public Adapter methods: record step ids by name, and hold the
// failure write of `held` for `holdMs`.
function instrument(adapter: Adapter, held: string, holdMs: number): Trace {
  const trace: Trace = { ids: new Map(), created: new Map(), events: [] }
  const create = adapter.createOrRecoverJobStep.bind(adapter)
  adapter.createOrRecoverJobStep = async (options) => {
    const step = await create(options)
    if (step) {
      trace.ids.set(step.id, options.name)
      void created(trace, options.name)
      trace.created.get(options.name)!.resolve()
    }
    return step
  }
  const fail = adapter.failJobStep.bind(adapter)
  adapter.failJobStep = async (options) => {
    const name = trace.ids.get(options.stepId) ?? '?'
    trace.events.push(`fail-step:${name}:start`)
    if (name === held) await Bun.sleep(holdMs)
    const result = await fail(options)
    trace.events.push(`fail-step:${name}:${result}`)
    return result
  }
  const failJob = adapter.failJob.bind(adapter)
  adapter.failJob = async (options) => {
    trace.events.push('fail-job')
    return failJob(options)
  }
  return trace
}

function created(trace: Trace, name: string): Promise<void> {
  let entry = trace.created.get(name)
  if (!entry) {
    entry = Promise.withResolvers<void>()
    trace.created.set(name, entry)
  }
  return entry.promise
}

for (const factory of [
  pgliteFactory,
  ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
]) {
  describe(`Aborted step settlement with ${factory.name}`, () => {
    it(
      'a failing job waits for a running step to write its own failure first',
      async () => {
        const instance = await factory.create()
        const trace = instrument(instance.adapter, 'slow', 300)
        const action = defineAction()({
          name: 'job-fails-while-step-runs',
          handler: async (ctx) => {
            const slow = ctx.step('slow', async ({ signal }) => {
              await sleepUntilAborted(signal, 5_000)
            })
            slow.catch(() => undefined)
            // The step row exists before the handler fails.
            await created(trace, 'slow')
            throw new Error('handler failure')
          },
        })
        const client = new Client({
          database: instance.adapter,
          actions: { action },
          syncPattern: false,
          recoverJobsOnStart: false,
          logger: 'silent',
        })
        try {
          expect(await client.start()).toBe(true)
          const jobId = await client.runAction('action', {})
          await client.fetch()
          const job = await client.waitForJob(jobId, { timeout: 10_000 })
          expect(job?.status).toBe('failed')
          const steps = (await client.getJobSteps({ jobId })).steps
          expect(steps.map((step) => [step.name, step.status])).toEqual([['slow', 'failed']])
          expect(trace.events).toEqual(['fail-step:slow:start', 'fail-step:slow:true', 'fail-job'])
        } finally {
          await client.stop().catch(() => undefined)
          await instance.deleteDb()
        }
      },
      TEST_MS,
    )

    it(
      'a parent step that times out waits for its child to write its own failure first',
      async () => {
        const instance = await factory.create()
        const trace = instrument(instance.adapter, 'child', 300)
        const action = defineAction()({
          name: 'parent-times-out',
          steps: { retry: { limit: 0 } },
          handler: async (ctx) => {
            await ctx.step(
              'parent',
              async (stepCtx) => {
                await stepCtx.step(
                  'child',
                  async ({ signal }) => {
                    await sleepUntilAborted(signal, 5_000)
                  },
                  { expire: 10_000 },
                )
              },
              { expire: 200 },
            )
          },
        })
        const client = new Client({
          database: instance.adapter,
          actions: { action },
          syncPattern: false,
          recoverJobsOnStart: false,
          logger: 'silent',
        })
        try {
          expect(await client.start()).toBe(true)
          const jobId = await client.runAction('action', {})
          await client.fetch()
          const job = await client.waitForJob(jobId, { timeout: 10_000 })
          expect(job?.status).toBe('failed')
          const steps = (await client.getJobSteps({ jobId })).steps
          expect(Object.fromEntries(steps.map((step) => [step.name, step.status]))).toEqual({
            parent: 'failed',
            child: 'failed',
          })
          // The child's write finished before the parent wrote, and both before the job.
          expect(trace.events).toEqual([
            'fail-step:child:start',
            'fail-step:child:true',
            'fail-step:parent:start',
            'fail-step:parent:true',
            'fail-job',
          ])
        } finally {
          await client.stop().catch(() => undefined)
          await instance.deleteDb()
        }
      },
      TEST_MS,
    )
  })
}
