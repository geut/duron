import { describe, expect, it } from 'bun:test'

import pino from 'pino'

import { ActionManager } from '../src/action-manager.js'
import { defineAction } from '../src/action.js'
import type { Adapter, Job } from '../src/adapters/adapter.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import { Client } from '../src/client.js'
import * as packageRoot from '../src/index.js'
import { lifecycleFor } from '../src/lifecycle.js'
import {
  inspectLocalCancellation,
  LocalCancellation,
  type LocalCancellationSnapshot,
} from '../src/local-cancellation.js'

import {
  type AdapterFactory,
  type AdapterInstance,
  pgliteFactory,
  postgresFactory,
} from './adapters.js'

// ============================================================================
// local-cancellation
// ============================================================================
{
  // Local undispatched cancellation (issue 12b). Public Client outcomes are decisive. Control
  // classes, labelled per test:
  // - public-only: public Client/Adapter calls and public reads; held handler gates.
  // - held: an instance-level pass-through wrapper on a public Adapter method (fetch/cancelJob/
  //   recoverJobs) that pauses before or after the real call. Override dispatch is preserved.
  // - fault-injected: a wrapper rejects before the real call (rejected) or after the real call
  //   committed (uncertain).
  // - direct: a public Adapter call outside the Client (another Client's claim or cancellation).
  // - inspected: the internal, non-exported inspectLocalCancellation() read, always alongside
  //   public outcomes.

  const OBSERVE_MS = 2_000
  const TEST_MS = 30_000

  async function eventually(check: () => boolean | Promise<boolean>, message: string) {
    const end = performance.now() + OBSERVE_MS
    while (!(await check())) {
      if (performance.now() >= end) throw new Error(`Bounded observation exceeded: ${message}`)
      await Bun.sleep(5)
    }
  }

  /** Bounded wait for a single held event (claim reply, wrapper entry, barrier). */
  async function within<T>(promise: Promise<T>, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`Bounded observation exceeded: ${message}`)),
            OBSERVE_MS,
          )
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  // Every hold installed on an adapter registers its release here; the harness close() releases
  // them all before stopping the Client, so a failed assertion never leaves admitted work held.
  const holds = new WeakMap<Adapter, Set<() => void>>()

  function registerHold(adapter: Adapter, release: () => void) {
    let set = holds.get(adapter)
    if (!set) {
      set = new Set()
      holds.set(adapter, set)
    }
    set.add(release)
  }

  function releaseHolds(adapter: Adapter) {
    for (const release of holds.get(adapter) ?? []) release()
    holds.delete(adapter)
  }

  async function status(adapter: Adapter, jobId: string) {
    return (await adapter.getJobById(jobId))?.status
  }

  const QUIESCENT = { issuedFetches: 0, queued: [], intents: [] }

  // Old-code controls set LOCAL_CANCELLATION_PUBLIC_ONLY=true so the internal inspection (absent
  // on Base) does not mask the public outcome that decides red/green.
  const PUBLIC_ONLY = process.env['LOCAL_CANCELLATION_PUBLIC_ONLY'] === 'true'

  function expectState(client: Client<any, any>, expected: unknown, part?: 'intents') {
    if (PUBLIC_ONLY) return
    const snapshot = inspectLocalCancellation(client)
    expect(part ? snapshot?.[part] : snapshot).toEqual(expected as any)
  }

  /** Bounded wait for an internal state; public-only controls wait a fixed 100 ms instead. */
  async function stateReached(
    client: Client<any, any>,
    check: (snapshot: LocalCancellationSnapshot | undefined) => boolean,
    message: string,
  ) {
    if (PUBLIC_ONLY) return Bun.sleep(100)
    await eventually(() => check(inspectLocalCancellation(client)), message)
  }

  type Mode = 'quick' | 'hold' | 'ignore-abort' | 'step' | 'step-after-gate' | 'nested-cancel'
  // 'ignore-abort' names the intent in finalization tests; both held modes ignore the abort.
  type Input = { mode?: Mode; target?: string }

  // Held: pass-through wrapper on public Adapter.fetch. The real claim runs (and commits) first;
  // a reply containing `jobId` is then held until released.
  function holdReplyFor(adapter: Adapter, jobId: () => string | null) {
    const real = adapter.fetch.bind(adapter)
    const reached = Promise.withResolvers<Job[]>()
    const gate = Promise.withResolvers<void>()
    let calls = 0
    adapter.fetch = async (options) => {
      calls++
      const jobs = await real(options)
      const target = jobId()
      if (target && jobs.some((job) => job.id === target)) {
        reached.resolve(jobs)
        await gate.promise
      }
      return jobs
    }
    registerHold(adapter, () => gate.resolve())
    return {
      reached: reached.promise,
      release: () => gate.resolve(),
      get calls() {
        return calls
      },
    }
  }

  // Held: pass-through wrapper on public Adapter.fetch that pauses before the real claim.
  function holdFetchBeforeClaim(adapter: Adapter) {
    const real = adapter.fetch.bind(adapter)
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    adapter.fetch = async (options) => {
      entered.resolve()
      await gate.promise
      return real(options)
    }
    registerHold(adapter, () => gate.resolve())
    return { entered: entered.promise, release: () => gate.resolve() }
  }

  type CancelBehavior = 'pass' | 'hold' | 'reject' | 'uncertain'
  type CancelCall = {
    jobId: string
    behavior: CancelBehavior
    release: () => void
    settled: Promise<void>
    result?: boolean
    error?: unknown
  }

  const injected = () => new Error('injected cancellation write failure')

  // Held / fault-injected: pass-through wrapper on public Adapter.cancelJob. Behaviours are taken in
  // call order: hold before the real call, reject before it, or reject after it committed.
  function controlCancel(adapter: Adapter) {
    const real = adapter.cancelJob.bind(adapter)
    const calls: CancelCall[] = []
    const plan: CancelBehavior[] = []
    const planned = new Map<string, CancelBehavior[]>()
    let released = false
    adapter.cancelJob = async (options) => {
      const behavior = planned.get(options.jobId)?.shift() ?? plan.shift() ?? 'pass'
      const gate = Promise.withResolvers<void>()
      const done = Promise.withResolvers<void>()
      const call: CancelCall = {
        jobId: options.jobId,
        behavior,
        release: () => gate.resolve(),
        settled: done.promise,
      }
      calls.push(call)
      if (released) call.release()
      try {
        if (behavior === 'hold' && !released) await gate.promise
        if (behavior === 'reject') throw injected()
        call.result = await real(options)
        if (behavior === 'uncertain') throw injected()
        return call.result
      } catch (error) {
        call.error = error
        throw error
      } finally {
        done.resolve()
      }
    }
    registerHold(adapter, () => {
      released = true
      for (const call of calls) call.release()
    })
    return {
      calls,
      plan: (...behaviors: CancelBehavior[]) => plan.push(...behaviors),
      planFor: (jobId: string, ...behaviors: CancelBehavior[]) => {
        planned.set(jobId, [...(planned.get(jobId) ?? []), ...behaviors])
      },
      for: (jobId: string) => calls.filter((call) => call.jobId === jobId),
      releaseAll: () => {
        for (const call of calls) call.release()
      },
    }
  }

  // Held: pass-through wrapper on public Adapter.recoverJobs, paused until released.
  function holdRecovery(adapter: Adapter) {
    const real = adapter.recoverJobs.bind(adapter)
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    adapter.recoverJobs = async (options) => {
      entered.resolve()
      await gate.promise
      return real(options)
    }
    registerHold(adapter, () => gate.resolve())
    return { entered: entered.promise, release: () => gate.resolve() }
  }

  function countCalls(adapter: Adapter, name: 'failJob' | 'completeJob') {
    const target = adapter as any
    const real = target[name].bind(adapter)
    const calls: string[] = []
    target[name] = async (options: { jobId: string }) => {
      calls.push(options.jobId)
      return real(options)
    }
    return calls
  }

  // Records each call of `name` with its job id and result.
  function recordResults(adapter: Adapter, name: 'releaseJob' | 'completeJob') {
    const target = adapter as any
    const real = target[name].bind(adapter)
    const calls: Array<{ jobId: string; result: unknown }> = []
    target[name] = async (options: { jobId: string }) => {
      const result = await real(options)
      calls.push({ jobId: options.jobId, result })
      return result
    }
    return calls
  }

  function captureLogs() {
    const entries: Array<Record<string, any>> = []
    const logger = pino(
      { level: 'warn' },
      { write: (line: string) => entries.push(JSON.parse(line)) },
    )
    return { logger, entries }
  }

  interface HarnessOptions {
    syncPattern?: 'pull' | false
    pullInterval?: number
    batchSize?: number
    actionConcurrencyLimit?: number
    recoverJobsOnStart?: boolean
    recoverJobsInterval?: number
    logger?: pino.Logger
    shutdownTimeout?: number
  }

  interface Harness {
    instance: AdapterInstance
    adapter: Adapter
    client: Client<any, any>
    /** Job IDs whose handler started, in start order. */
    starts: string[]
    /** Settled handler outcomes by job ID. */
    outcomes: Map<string, 'fulfilled' | 'rejected'>
    errors: Map<string, unknown>
    nested: Map<string, Promise<boolean>>
    /** Job the nested-cancel handler cancels when aborted. */
    nestedTarget: { value: string }
    gate(jobId: string): PromiseWithResolvers<void>
    run(input?: Input, action?: string): Promise<string>
    /** Claim and run a quick sentinel to completion; FIFO-orders it after earlier pushes. */
    sentinel(): Promise<string>
    close(): Promise<void>
  }

  async function harness(factory: AdapterFactory, options: HarnessOptions = {}): Promise<Harness> {
    const instance = await factory.create()
    const starts: string[] = []
    const outcomes = new Map<string, 'fulfilled' | 'rejected'>()
    const errors = new Map<string, unknown>()
    const nested = new Map<string, Promise<boolean>>()
    const nestedTarget = { value: '' }
    const gates = new Map<string, PromiseWithResolvers<void>>()
    const gate = (jobId: string) => {
      let entry = gates.get(jobId)
      if (!entry) {
        entry = Promise.withResolvers<void>()
        gates.set(jobId, entry)
      }
      return entry
    }
    let client: Client<any, any> | null = null
    const handler = async (ctx: any) => {
      const input = ctx.input as Input
      starts.push(ctx.jobId)
      try {
        // Held handlers wait for their test gate; tests release gates explicitly (also after a
        // stop, whose drain observes the raw handler promise).
        switch (input.mode ?? 'quick') {
          case 'hold':
          case 'ignore-abort':
            await gate(ctx.jobId).promise
            break
          case 'step':
            await ctx.step('s1', async () => ({}))
            break
          case 'step-after-gate':
            await gate(ctx.jobId).promise
            await ctx.step('s1', async () => ({}))
            break
          case 'nested-cancel': {
            await gate(ctx.jobId).promise
            // Continues in the handler's operation context, inside the drain window.
            const call = client!.cancelJob(input.target ?? nestedTarget.value)
            nested.set(ctx.jobId, call)
            await call.catch(() => undefined)
            break
          }
        }
        outcomes.set(ctx.jobId, 'fulfilled')
        return {}
      } catch (error) {
        outcomes.set(ctx.jobId, 'rejected')
        errors.set(ctx.jobId, error)
        throw error
      }
    }
    const work = defineAction()({ name: 'work', handler })
    const short = defineAction()({ name: 'short', expire: 300, handler })
    client = new Client({
      database: instance.adapter,
      actions: { work, short },
      syncPattern: options.syncPattern ?? false,
      pullInterval: options.pullInterval ?? 60_000,
      batchSize: options.batchSize ?? 10,
      actionConcurrencyLimit: options.actionConcurrencyLimit ?? 100,
      recoverJobsOnStart: options.recoverJobsOnStart ?? false,
      recoverJobsInterval: options.recoverJobsInterval ?? 0,
      logger: options.logger ?? 'silent',
      // Tests that wait for the drain budget to expire do not need five seconds of it.
      shutdownTimeout: options.shutdownTimeout ?? 5_000,
    })
    expect(await client.start()).toBe(true)
    const c = client
    return {
      instance,
      adapter: instance.adapter,
      client: c,
      starts,
      outcomes,
      errors,
      nested,
      nestedTarget,
      gate,
      run: (input = { mode: 'quick' }, action = 'work') => c.runAction(action, input),
      async sentinel() {
        const id = await c.runAction('work', { mode: 'quick' })
        if (options.syncPattern !== 'pull') {
          await eventually(async () => {
            if ((await status(instance.adapter, id)) === 'created') await c.fetch()
            return (await status(instance.adapter, id)) !== 'created'
          }, 'sentinel claimed')
        }
        await eventually(
          async () => (await status(instance.adapter, id)) === 'completed',
          'sentinel completes',
        )
        return id
      },
      async close() {
        releaseHolds(instance.adapter)
        for (const entry of gates.values()) entry.resolve()
        await c.stop().catch(() => undefined)
        await instance.deleteDb()
      },
    }
  }

  /** A held handler occupying the only action slot (actionConcurrencyLimit: 1). */
  async function occupySlot(h: Harness): Promise<string> {
    const blocker = await h.run({ mode: 'hold' })
    expect((await h.client.fetch()).map((job) => job.id)).toEqual([blocker])
    await eventually(() => h.starts.includes(blocker), 'blocker handler started')
    return blocker
  }

  const factories: AdapterFactory[] = [
    pgliteFactory,
    ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
  ]

  for (const factory of factories) {
    describe(`Local undispatched cancellation with ${factory.name}`, () => {
      // ------------------------------------------------------------------------
      // Claim-reply-pending window
      // ------------------------------------------------------------------------

      it(
        'E3a: reply released after cancelJob returned never starts the handler (held, inspected)',
        async () => {
          const h = await harness(factory)
          try {
            let target: string | null = null
            const reply = holdReplyFor(h.adapter, () => target)
            const cancels = controlCancel(h.adapter)
            target = await h.run()
            const fetching = h.client.fetch()
            await within(reply.reached, 'claim reply held')
            expect(await status(h.adapter, target)).toBe('active')

            expect(await h.client.cancelJob(target)).toBe(false)
            expect(await status(h.adapter, target)).toBe('cancelled')
            expect(cancels.for(target).map((call) => call.result)).toEqual([true])
            // The settled call still leaves suppression with the pending reply's token.
            expectState(
              h.client,
              [{ jobId: target, pendingWrites: 0, overlapping: 1, queuedItemPending: false }],
              'intents',
            )

            reply.release()
            // Manual fetch keeps returning its actual claimed jobs, including the suppressed one.
            expect((await fetching).map((job) => job.id)).toEqual([target])
            // Released after the fetch's token was removed.
            expectState(h.client, QUIESCENT)

            await h.sentinel()
            expect(h.starts).not.toContain(target)
            expect(await status(h.adapter, target)).toBe('cancelled')
            expect(cancels.for(target)).toHaveLength(1)
          } finally {
            await h.close()
          }
        },
        TEST_MS,
      )

      it(
        'E3c: a fetch issued while the cancellation write is pending is suppressed (held, inspected)',
        async () => {
          const h = await harness(factory)
          try {
            const cancels = controlCancel(h.adapter)
            const target = await h.run()
            cancels.plan('hold')
            const cancelling = h.client.cancelJob(target)
            await eventually(() => cancels.for(target).length === 1, 'cancel write entered')

            // The claim commits and replies while the write has not been issued yet.
            expect((await h.client.fetch()).map((job) => job.id)).toEqual([target])
            expect(await status(h.adapter, target)).toBe('active')
            expectState(
              h.client,
              [{ jobId: target, pendingWrites: 1, overlapping: 0, queuedItemPending: false }],
              'intents',
            )

            cancels.releaseAll()
            expect(await cancelling).toBe(false)
            expect(cancels.for(target)[0]!.result).toBe(true)
            await h.sentinel()
            expect(h.starts).not.toContain(target)
            expect(await status(h.adapter, target)).toBe('cancelled')
            expectState(h.client, QUIESCENT)
          } finally {
            await h.close()
          }
        },
        TEST_MS,
      )

      it(
        'E3d: a later call on a retained intent reseeds issued fetches and adds its own write (held, fault-injected, inspected)',
        async () => {
          const h = await harness(factory)
          try {
            let target: string | null = null
            const reply = holdReplyFor(h.adapter, () => target)
            const cancels = controlCancel(h.adapter)
            target = await h.run()
            const fetching = h.client.fetch()
            await within(reply.reached, 'claim reply held')

            cancels.plan('reject')
            await expect(h.client.cancelJob(target)).rejects.toThrow(
              'injected cancellation write failure',
            )
            // Retained by the pending reply's token after its write rejected.
            expectState(
              h.client,
              [{ jobId: target, pendingWrites: 0, overlapping: 1, queuedItemPending: false }],
              'intents',
            )
            expect(await status(h.adapter, target)).toBe('active')

            cancels.plan('hold')
            const second = h.client.cancelJob(target)
            await eventually(() => cancels.for(target).length === 2, 'second write entered')
            expectState(
              h.client,
              [{ jobId: target, pendingWrites: 1, overlapping: 1, queuedItemPending: false }],
              'intents',
            )

            reply.release()
            expect((await fetching).map((job) => job.id)).toEqual([target])
            cancels.releaseAll()
            expect(await second).toBe(false)
            expect(cancels.for(target).map((call) => call.result)).toEqual([undefined, true])
            await h.sentinel()
            expect(h.starts).not.toContain(target)
            expect(await status(h.adapter, target)).toBe('cancelled')
            expectState(h.client, QUIESCENT)
          } finally {
            await h.close()
          }
        },
        TEST_MS,
      )

      it(
        'E4: two explicit calls keep two Adapter dispatches and their own results; suppression is shared (held, fault-injected)',
        async () => {
          const h = await harness(factory)
          try {
            let target: string | null = null
            const reply = holdReplyFor(h.adapter, () => target)
            const cancels = controlCancel(h.adapter)
            target = await h.run()
            const fetching = h.client.fetch()
            await within(reply.reached, 'claim reply held')

            cancels.plan('hold', 'hold')
            const first = h.client.cancelJob(target)
            const second = h.client.cancelJob(target)
            await eventually(() => cancels.for(target).length === 2, 'both writes entered')
            reply.release()
            await fetching

            cancels.calls[0]!.release()
            expect(await first).toBe(false)
            expectState(
              h.client,
              [{ jobId: target, pendingWrites: 1, overlapping: 0, queuedItemPending: false }],
              'intents',
            )
            cancels.calls[1]!.release()
            expect(await second).toBe(false)
            // Each call reached the Adapter with its own result: the loser finds nothing to cancel.
            expect(cancels.for(target).map((call) => call.result)).toEqual([true, false])

            await h.sentinel()
            expect(h.starts).not.toContain(target)
            expectState(h.client, QUIESCENT)
          } finally {
            await h.close()
          }
        },
        TEST_MS,
      )

      it(
        'E4: a per-call rejection reaches only its own caller (held, fault-injected)',
        async () => {
          const h = await harness(factory)
          try {
            let target: string | null = null
            const reply = holdReplyFor(h.adapter, () => target)
            const cancels = controlCancel(h.adapter)
            target = await h.run()
            const fetching = h.client.fetch()
            await within(reply.reached, 'claim reply held')

            cancels.plan('hold', 'reject')
            const first = h.client.cancelJob(target)
            const second = h.client.cancelJob(target)
            await expect(second).rejects.toThrow('injected cancellation write failure')
            reply.release()
            await fetching
            cancels.releaseAll()
            expect(await first).toBe(false)
            expect(cancels.for(target)).toHaveLength(2)
            await h.sentinel()
            expect(h.starts).not.toContain(target)
            expect(await status(h.adapter, target)).toBe('cancelled')
          } finally {
            await h.close()
          }
        },
        TEST_MS,
      )

      // ------------------------------------------------------------------------
      // Rejected / uncertain writes (E5)
      // ------------------------------------------------------------------------

      it(
        'E5: a rejected write suppresses without replay; periodic recovery later requeues the unexpired job (fault-injected, default recoverJobsOnStart)',
        async () => {
          // Startup recovery on (the default): the own id stays in every later recovery.
          const h = await harness(factory, { recoverJobsOnStart: true, recoverJobsInterval: 1_500 })
          const startedAt = performance.now()
          try {
            let target: string | null = null
            const reply = holdReplyFor(h.adapter, () => target)
            const cancels = controlCancel(h.adapter)
            const fails = countCalls(h.adapter, 'failJob')
            target = await h.run()
            const fetching = h.client.fetch()
            await within(reply.reached, 'claim reply held')

            cancels.plan('reject')
            await expect(h.client.cancelJob(target)).rejects.toThrow(
              'injected cancellation write failure',
            )
            reply.release()
            await fetching
            await h.sentinel()
            expect(h.starts).not.toContain(target)
            expect(await status(h.adapter, target)).toBe('active')
            expectState(h.client, QUIESCENT)
            // No replay or compensating mutation.
            expect(cancels.for(target)).toHaveLength(1)
            expect(fails).not.toContain(target)

            // A direct call cannot see this Client's held jobs, so it skips the own id.
            await h.adapter.recoverJobs({
              checksums: [h.client.getConfig().actions!['work'].checksum],
              staleTimeoutMs: 15_000,
            })
            expect(await status(h.adapter, target)).toBe('active')

            // The next due periodic recovery requeues this Client's own unheld active job, and
            // the same discovery turn claims it again: the claim is not suppressed.
            await Bun.sleep(Math.max(0, startedAt + 1_600 - performance.now()))
            expect((await h.client.fetch()).map((job) => job.id)).toEqual([target])
            await eventually(
              async () => (await status(h.adapter, target!)) === 'completed',
              'requeued job runs',
            )
            expect(h.starts).toContain(target)
          } finally {
            await h.close()
          }
        },
        TEST_MS,
      )

      it(
        'E5: an uncertain write (committed, then rejected) still suppresses (fault-injected)',
        async () => {
          const h = await harness(factory)
          try {
            let target: string | null = null
            const reply = holdReplyFor(h.adapter, () => target)
            const cancels = controlCancel(h.adapter)
            target = await h.run()
            const fetching = h.client.fetch()
            await within(reply.reached, 'claim reply held')
            cancels.plan('uncertain')
            await expect(h.client.cancelJob(target)).rejects.toThrow(
              'injected cancellation write failure',
            )
            expect(cancels.for(target)[0]!.result).toBe(true)
            reply.release()
            await fetching
            await h.sentinel()
            expect(h.starts).not.toContain(target)
            expect(await status(h.adapter, target)).toBe('cancelled')
            expect(cancels.for(target)).toHaveLength(1)
            expectState(h.client, QUIESCENT)
          } finally {
            await h.close()
          }
        },
        TEST_MS,
      )

      it(
        'E5: after a rejected write an expired job is archived failed by periodic recovery (fault-injected, default recoverJobsOnStart)',
        async () => {
          const h = await harness(factory, { recoverJobsOnStart: true, recoverJobsInterval: 1_500 })
          const startedAt = performance.now()
          try {
            let target: string | null = null
            const reply = holdReplyFor(h.adapter, () => target)
            const cancels = controlCancel(h.adapter)
            target = await h.run({ mode: 'quick' }, 'short')
            const fetching = h.client.fetch()
            await within(reply.reached, 'claim reply held')
            cancels.plan('reject')
            await expect(h.client.cancelJob(target)).rejects.toThrow()
            reply.release()
            await fetching
            await h.sentinel()
            expect(h.starts).not.toContain(target)
            // Past the job's 300 ms expiry and the 1500 ms recovery interval: the discovery turn
            // of this fetch archives the expired own job before it claims.
            await Bun.sleep(Math.max(400, startedAt + 1_600 - performance.now()))
            expect(await h.client.fetch()).toEqual([])
            expect(await status(h.adapter, target)).toBe('failed')
            expect(cancels.for(target)).toHaveLength(1)
          } finally {
            await h.close()
          }
        },
        TEST_MS,
      )

      // ------------------------------------------------------------------------
      // Queued window
      // ------------------------------------------------------------------------

      it(
        'E2a: a queued job cancelled while its write is pending at dequeue never starts (held, inspected)',
        async () => {
          const h = await harness(factory, { actionConcurrencyLimit: 1 })
          try {
            const cancels = controlCancel(h.adapter)
            const blocker = await occupySlot(h)
            const target = await h.run()
            expect((await h.client.fetch()).map((job) => job.id)).toEqual([target])

            cancels.plan('hold')
            const cancelling = h.client.cancelJob(target)
            await eventually(() => cancels.for(target).length === 1, 'write entered')
            expectState(
              h.client,
              [{ jobId: target, pendingWrites: 1, overlapping: 0, queuedItemPending: true }],
              'intents',
            )

            h.gate(blocker).resolve()
            await stateReached(
              h.client,
              (state) => state?.intents[0]?.queuedItemPending === false,
              'queued item consumed',
            )
            cancels.releaseAll()
            expect(await cancelling).toBe(false)
            await h.sentinel()
            expect(h.starts).not.toContain(target)
            expect(await status(h.adapter, target)).toBe('cancelled')
            expectState(h.client, QUIESCENT)
          } finally {
            await h.close()
          }
        },
        TEST_MS,
      )

      it(
        'E2b: a queued job whose write settled before dequeue never starts (public-only, inspected)',
        async () => {
          const h = await harness(factory, { actionConcurrencyLimit: 1 })
          try {
            const blocker = await occupySlot(h)
            const target = await h.run()
            expect((await h.client.fetch()).map((job) => job.id)).toEqual([target])
            expect(await h.client.cancelJob(target)).toBe(false)
            expect(await status(h.adapter, target)).toBe('cancelled')
            expectState(
              h.client,
              [{ jobId: target, pendingWrites: 0, overlapping: 0, queuedItemPending: true }],
              'intents',
            )

            h.gate(blocker).resolve()
            await h.sentinel()
            expect(h.starts).not.toContain(target)
            expect(await status(h.adapter, target)).toBe('cancelled')
            expectState(h.client, QUIESCENT)
          } finally {
            await h.close()
          }
        },
        TEST_MS,
      )

      it(
        'E2c: stop releases queued work, completes a finished handler and observes the pending write (held, inspected)',
        async () => {
          const h = await harness(factory, { actionConcurrencyLimit: 1 })
          try {
            const cancels = controlCancel(h.adapter)
            const fails = countCalls(h.adapter, 'failJob')
            const releases = recordResults(h.adapter, 'releaseJob')
            const completions = recordResults(h.adapter, 'completeJob')
            const blocker = await occupySlot(h)
            const target = await h.run()
            const other = await h.run()
            expect((await h.client.fetch()).map((job) => job.id).toSorted()).toEqual(
              [target, other].toSorted(),
            )
            cancels.plan('hold')
            const cancelling = h.client.cancelJob(target)
            await eventually(() => cancels.for(target).length === 1, 'write entered')

            expect(await status(h.adapter, other)).toBe('active')
            let stopped = false
            const stopping = h.client.stop().then((result) => {
              stopped = true
              return result
            })
            // The aborted blocker's raw handler resolves; the pending write still holds the drain.
            h.gate(blocker).resolve()
            await stateReached(
              h.client,
              (state) => state?.queued.length === 0,
              'queued state released at kill',
            )
            expectState(
              h.client,
              [{ jobId: target, pendingWrites: 1, overlapping: 0, queuedItemPending: false }],
              'intents',
            )
            await Bun.sleep(100)
            expect(stopped).toBe(false)

            cancels.for(target)[0]!.release()
            expect(await cancelling).toBe(false)
            expect(await stopping).toBe(true)
            expect(h.starts).toEqual([blocker])
            // The pending write cancelled the killed job; stop left it to that write and returned
            // the other killed item to the queue. The blocker's handler resolved after the abort,
            // so it completed instead of being released.
            expect(cancels.for(target)[0]!.result).toBe(true)
            expect(cancels.calls.map((call) => call.jobId)).toEqual([target])
            expect(releases).toEqual([{ jobId: other, result: true }])
            expect(completions).toEqual([{ jobId: blocker, result: true }])
            expect(fails).toEqual([])
            expectState(h.client, QUIESCENT)
          } finally {
            await h.close()
          }
        },
        TEST_MS,
      )

      it(
        'runActionAndWait timeout cancels a queued job through the local path (public-only, held)',
        async () => {
          const h = await harness(factory, { actionConcurrencyLimit: 1 })
          try {
            const cancels = controlCancel(h.adapter)
            const blocker = await occupySlot(h)
            const waiting = h.client.runActionAndWait('work', { mode: 'quick' }, { timeout: 500 })
            let target: string | undefined
            await eventually(async () => {
              target ??= (await h.client.fetch())[0]?.id
              return target !== undefined
            }, 'waited job claimed behind the blocker')
            await expect(waiting).rejects.toThrow('Operation timed out')
            await eventually(() => cancels.for(target!).length === 1, 'fire-and-forget cancel')
            await within(cancels.for(target!)[0]!.settled, 'background cancel settled')

            h.gate(blocker).resolve()
            await h.sentinel()
            expect(h.starts).not.toContain(target)
            expect(await status(h.adapter, target!)).toBe('cancelled')
            expect(cancels.for(target!)).toHaveLength(1)
          } finally {
            await h.close()
          }
        },
        TEST_MS,
      )

      it(
        'waitForJob timeout and abort settle only the waiter and never cancel (public-only, held)',
        async () => {
          const h = await harness(factory)
          try {
            const cancels = controlCancel(h.adapter)
            const target = await h.run()
            expect(await h.client.waitForJob(target, { timeout: 50 })).toBeNull()
            const controller = new AbortController()
            const waiting = h.client.waitForJob(target, { signal: controller.signal })
            controller.abort()
            expect(await waiting).toBeNull()
            expect(cancels.calls).toEqual([])
            expect(await status(h.adapter, target)).toBe('created')
          } finally {
            await h.close()
          }
        },
        TEST_MS,
      )

      // ------------------------------------------------------------------------
      // Ledger, automatic ceiling and coordinator independence
      // ------------------------------------------------------------------------

      it(
        'a suppressed claim keeps exactly one automatic unit until all its writes settle (held, inspected)',
        async () => {
          const h = await harness(factory, { syncPattern: 'pull', pullInterval: 20, batchSize: 1 })
          try {
            let target: string | null = null
            const reply = holdReplyFor(h.adapter, () => target)
            const cancels = controlCancel(h.adapter)
            target = await h.run()
            await within(reply.reached, 'claim reply held')
            cancels.plan('hold', 'hold')
            const first = h.client.cancelJob(target)
            await eventually(() => cancels.for(target!).length === 1, 'first write entered')
            reply.release()
            await stateReached(
              h.client,
              (state) => state?.issuedFetches === 0,
              'suppressed reply processed',
            )

            const next = await h.run()
            const claimsBefore = reply.calls
            await Bun.sleep(200)
            // Ceiling B=1 is still held by the suppressed claim: no automatic claim is issued.
            expect(reply.calls).toBe(claimsBefore)
            expect(await status(h.adapter, next)).toBe('created')

            // A later call joins the same suppression without a new unit.
            const second = h.client.cancelJob(target)
            await eventually(() => cancels.for(target!).length === 2, 'second write entered')
            cancels.calls[0]!.release()
            expect(await first).toBe(false)
            await Bun.sleep(100)
            expect(reply.calls).toBe(claimsBefore)
            expect(await status(h.adapter, next)).toBe('created')

            cancels.calls[1]!.release()
            expect(await second).toBe(false)
            await eventually(
              async () => (await status(h.adapter, next)) === 'completed',
              'unit released after both writes settled',
            )
            expect(h.starts).toEqual([next])
            // A periodic fetch issued while a write was pending joins the intent and may still be in
            // flight here: the intent must drain once that fetch's token is removed.
            await stateReached(h.client, (state) => state?.intents.length === 0, 'intents drain')
          } finally {
            await h.close()
          }
        },
        TEST_MS,
      )

      it(
        'E6: an unknown job ID consumes no unit and returns false (held, inspected)',
        async () => {
          const h = await harness(factory, { syncPattern: 'pull', pullInterval: 20, batchSize: 1 })
          try {
            const cancels = controlCancel(h.adapter)
            const unknown = globalThis.crypto.randomUUID()
            cancels.plan('hold')
            const cancelling = h.client.cancelJob(unknown)
            await eventually(() => cancels.for(unknown).length === 1, 'write entered')
            const next = await h.run()
            await eventually(
              async () => (await status(h.adapter, next)) === 'completed',
              'automatic claim proceeds while the unknown-ID write is pending',
            )
            cancels.releaseAll()
            expect(await cancelling).toBe(false)
            expect(cancels.for(unknown)[0]!.result).toBe(false)
            // A periodic fetch issued while a write was pending joins the intent and may still be in
            // flight here: the intent must drain once that fetch's token is removed.
            await stateReached(h.client, (state) => state?.intents.length === 0, 'intents drain')
          } finally {
            await h.close()
          }
        },
        TEST_MS,
      )

      it(
        'E6: a job claimed outside this Client takes the database branch and returns false (direct, inspected)',
        async () => {
          const h = await harness(factory)
          try {
            const cancels = controlCancel(h.adapter)
            const target = await h.run()
            // Direct claim outside the Client coordinator (models another worker's claim).
            expect((await h.adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([target])
            expect(await h.client.cancelJob(target)).toBe(false)
            expect(cancels.for(target)[0]!.result).toBe(true)
            expect(await status(h.adapter, target)).toBe('cancelled')
            expect(h.starts).toEqual([])
            expectState(h.client, QUIESCENT)
          } finally {
            await h.close()
          }
        },
        TEST_MS,
      )

      it(
        'cancelJob does not wait for a held claim chain (held)',
        async () => {
          const h = await harness(factory)
          try {
            const target = await h.run()
            const held = holdFetchBeforeClaim(h.adapter)
            const fetching = h.client.fetch()
            await within(held.entered, 'claim held')
            expect(await h.client.cancelJob(target)).toBe(false)
            expect(await status(h.adapter, target)).toBe('cancelled')
            held.release()
            expect(await fetching).toEqual([])
            expectState(h.client, QUIESCENT)
          } finally {
            await h.close()
          }
        },
        TEST_MS,
      )

      it(
        'cancelJob does not wait for a held due recovery (held)',
        async () => {
          const h = await harness(factory, { recoverJobsInterval: 1 })
          try {
            const target = await h.run()
            const recovery = holdRecovery(h.adapter)
            await Bun.sleep(5)
            const fetching = h.client.fetch()
            await within(recovery.entered, 'recovery held')
            expect(await h.client.cancelJob(target)).toBe(false)
            expect(await status(h.adapter, target)).toBe('cancelled')
            recovery.release()
            expect(await fetching).toEqual([])
          } finally {
            await h.close()
          }
        },
        TEST_MS,
      )

      // ------------------------------------------------------------------------
      // Return values (RV) and remote continuation (F)
      // ------------------------------------------------------------------------

      it(
        'RV: running stays true through finalization; the database branch stays false (public-only, held)',
        async () => {
          const h = await harness(factory)
          try {
            const cancels = controlCancel(h.adapter)
            const running = await h.run({ mode: 'ignore-abort' })
            await h.client.fetch()
            await eventually(() => h.starts.includes(running), 'handler started')
            expect(await h.client.cancelJob(running)).toBe(true)
            // Finalizing: the abort no longer has an effect, the result is still true.
            expect(await h.client.cancelJob(running)).toBe(true)
            h.gate(running).resolve()
            await eventually(
              async () => (await status(h.adapter, running)) === 'cancelled',
              'ActionJob finalizes the cancellation',
            )
            // Only the ActionJob wrote its cancellation.
            expect(cancels.for(running)).toHaveLength(1)

            // Successful database cancellation of an unclaimed job still returns false.
            const unclaimed = await h.run()
            expect(await h.client.cancelJob(unclaimed)).toBe(false)
            expect(cancels.for(unclaimed)[0]!.result).toBe(true)
            expect(await status(h.adapter, unclaimed)).toBe('cancelled')
            expectState(h.client, QUIESCENT)
          } finally {
            await h.close()
          }
        },
        TEST_MS,
      )

      it(
        'F: a cancellation from elsewhere does not abort the running handler (direct, preserve)',
        async () => {
          const logs = captureLogs()
          const h = await harness(factory, { logger: logs.logger })
          try {
            const fails = countCalls(h.adapter, 'failJob')
            const target = await h.run({ mode: 'step-after-gate' })
            await h.client.fetch()
            await eventually(() => h.starts.includes(target), 'handler started')
            // Direct database-branch cancellation (models another Client).
            expect(await h.adapter.cancelJob({ jobId: target })).toBe(true)
            await Bun.sleep(50)
            expect(h.outcomes.has(target)).toBe(false)
            h.gate(target).resolve()
            await eventually(() => fails.includes(target), 'existing failed-job path')
            expect(h.outcomes.get(target)).toBe('rejected')
            expect(String(h.errors.get(target))).toContain('Failed to create step')
            expect(logs.entries.some((entry) => entry['msg'] === '[ActionJob] Job failed')).toBe(
              true,
            )
            expect(await status(h.adapter, target)).toBe('cancelled')
          } finally {
            await h.close()
          }
        },
        TEST_MS,
      )

      // ------------------------------------------------------------------------
      // Lifecycle (Q)
      // ------------------------------------------------------------------------

      it(
        'Q: an external cancelJob after stop rejects without an Adapter call (public-only)',
        async () => {
          const h = await harness(factory)
          try {
            const cancels = controlCancel(h.adapter)
            const target = await h.run()
            expect(await h.client.stop()).toBe(true)
            await expect(h.client.cancelJob(target)).rejects.toThrow()
            expect(cancels.calls).toEqual([])
          } finally {
            await h.close()
          }
        },
        TEST_MS,
      )

      for (const variant of ['observed', 'incomplete'] as const) {
        it(
          `Q: a nested cancelJob during drain is admitted, starts no handler and its pending write is ${variant} (held, inspected)`,
          async () => {
            const h = await harness(factory, {
              actionConcurrencyLimit: 1,
              shutdownTimeout: variant === 'incomplete' ? 300 : 5_000,
            })
            try {
              const cancels = controlCancel(h.adapter)
              const runner = await h.run({ mode: 'nested-cancel' })
              expect((await h.client.fetch()).map((job) => job.id)).toEqual([runner])
              await eventually(() => h.starts.includes(runner), 'runner started')
              const queued = await h.run()
              h.nestedTarget.value = queued
              expect((await h.client.fetch()).map((job) => job.id)).toEqual([queued])

              cancels.planFor(queued, 'hold')
              let stopped: { ok: boolean; error?: unknown } | null = null
              const stopping = h.client.stop().then(
                () => (stopped = { ok: true }),
                (error: unknown) => (stopped = { ok: false, error }),
              )
              // The runner continues after the gate closed and cancels the killed queued job.
              h.gate(runner).resolve()
              await eventually(() => cancels.for(queued).length === 1, 'nested write entered')
              expect(h.nested.has(runner)).toBe(true)
              if (variant === 'observed') {
                await Bun.sleep(100)
                expect(stopped).toBeNull()
              } else {
                // The shared drain budget reports the still-pending write as incomplete work.
                await stopping
                expect(stopped!.ok).toBe(false)
                expect(String((stopped as any).error)).toContain('admitted-work drain')
              }
              cancels.for(queued)[0]!.release()
              const outcome = await h.nested.get(runner)!.then(
                (value) => value,
                (error: unknown) => error,
              )
              await stopping
              if (variant === 'observed') {
                expect((stopped as any).error).toBeUndefined()
                expect(outcome).toBe(false)
                expect(cancels.for(queued)[0]!.result).toBe(true)
              } else {
                // Held before its real call, the write is issued after the drain closed: the
                // Adapter refuses it and the rejection reaches only this nested caller.
                expect(String(outcome)).toContain('Lifecycle is not accepting work')
                expect(cancels.for(queued)[0]!.result).toBeUndefined()
              }
              expect(h.starts).toEqual([runner])
              expectState(h.client, [], 'intents')
            } finally {
              await h.close()
            }
          },
          TEST_MS,
        )
      }
    })
  }

  // ----------------------------------------------------------------------------
  // Native PostgreSQL only: in-transaction cancellation barrier and two Clients
  // ----------------------------------------------------------------------------

  type Gate = { reached: Promise<void>; release: () => void; fail: (error: Error) => void }
  type StatementStarter = 'select' | 'insert' | 'update' | 'delete' | 'execute'
  type StatementPause = { beforeStatement: number; starter: StatementStarter }

  // Statement roles inside _cancelJob; statement 1 is the job-row lock (T).
  const CANCEL_AFTER_LOCK: StatementPause = { beforeStatement: 2, starter: 'update' }

  // Test-only barrier, copied from the approved 12a control (cancel-storage.test.ts): pauses the
  // adapter's next transaction before the given statement (checked by builder kind) or before
  // COMMIT. fail() rejects inside the callback, so the transaction really rolls back. `reached`
  // rejects if the transaction ends without reaching the barrier. Callers release in finally.
  function gateNextTransaction(adapter: PostgresAdapter, pause: StatementPause | 'commit'): Gate {
    const db = (adapter as unknown as { db: { transaction: (...args: any[]) => Promise<unknown> } })
      .db
    const guarded = db.transaction
    const reached = Promise.withResolvers<void>()
    const open = Promise.withResolvers<void>()
    open.promise.catch(() => undefined)
    reached.promise.catch(() => undefined)
    const hold = async () => {
      reached.resolve()
      await open.promise
    }
    const endedEarly = () => reached.reject(new Error('Transaction ended before the barrier'))
    db.transaction = (work: (tx: unknown) => Promise<unknown>, config: unknown) => {
      db.transaction = guarded
      const transaction = guarded.call(
        db,
        async (tx: object) => {
          if (pause === 'commit') {
            const result = await work(tx)
            await hold()
            return result
          }
          return work(pauseBeforeStatement(tx, pause, hold, (error) => reached.reject(error)))
        },
        config,
      )
      transaction.then(endedEarly, endedEarly)
      return transaction
    }
    return {
      reached: reached.promise,
      release: () => {
        db.transaction = guarded
        open.resolve()
      },
      fail: (error) => {
        db.transaction = guarded
        open.reject(error)
      },
    }
  }

  const STATEMENT_STARTERS = new Set(['select', 'insert', 'update', 'delete', 'execute'])

  function pauseBeforeStatement(
    tx: object,
    pause: StatementPause,
    hold: () => Promise<void>,
    mismatch: (error: Error) => void,
  ): object {
    let count = 0
    const chain = (builder: object, index: number, starter: string): object =>
      new Proxy(builder, {
        get(object, property) {
          if (property === 'then') {
            return (onFulfilled: never, onRejected: never) =>
              (async () => {
                if (index === pause.beforeStatement) {
                  if (starter === pause.starter) await hold()
                  else mismatch(new Error(`Statement ${index} is ${starter}, not ${pause.starter}`))
                }
                return await (object as PromiseLike<unknown>)
              })().then(onFulfilled, onRejected)
          }
          const value = Reflect.get(object, property, object)
          if (typeof value !== 'function') return value
          return (...args: unknown[]) => {
            const next = value.apply(object, args)
            return next && typeof next === 'object' ? chain(next, index, starter) : next
          }
        },
      })
    return new Proxy(tx, {
      get(object, property) {
        const value = Reflect.get(object, property, object)
        if (typeof property === 'string' && STATEMENT_STARTERS.has(property)) {
          return (...args: unknown[]) => chain(value.apply(object, args), ++count, property)
        }
        return typeof value === 'function' ? value.bind(object) : value
      },
    })
  }

  /** A second Client on the same owned database (no actions): another worker's API calls. */
  async function otherClient(instance: AdapterInstance) {
    const adapter = new PostgresAdapter({
      connection: instance.connectionUrl,
      migrateOnStart: false,
    })
    const client = new Client({
      database: adapter,
      syncPattern: false,
      recoverJobsOnStart: false,
      logger: 'silent',
    })
    expect(await client.start()).toBe(true)
    return client
  }

  if (process.env['POSTGRES_TEST'] === 'true') {
    describe('Local undispatched cancellation, native PostgreSQL controls', () => {
      for (const [label, pause] of [
        ['E3b: reply released after DELETE, before COMMIT (original controlled E)', 'commit'],
        ['E3b′: reply released just after the job-row lock (T)', CANCEL_AFTER_LOCK],
      ] as const) {
        it(
          `${label}: the handler never starts (held, in-transaction barrier, inspected)`,
          async () => {
            const logs = captureLogs()
            const h = await harness(postgresFactory, { logger: logs.logger })
            let gate: Gate | null = null
            try {
              let target: string | null = null
              const reply = holdReplyFor(h.adapter, () => target)
              target = await h.run({ mode: 'step' })
              const fetching = h.client.fetch()
              await within(reply.reached, 'claim reply held')
              expect(await status(h.adapter, target)).toBe('active')

              gate = gateNextTransaction(h.adapter as PostgresAdapter, pause)
              const cancelling = h.client.cancelJob(target)
              await within(gate.reached, 'transaction barrier reached')
              // The claim reply is released while the cancellation is still uncommitted.
              reply.release()
              expect((await fetching).map((job) => job.id)).toEqual([target])
              expectState(
                h.client,
                [{ jobId: target, pendingWrites: 1, overlapping: 0, queuedItemPending: false }],
                'intents',
              )

              gate.release()
              expect(await cancelling).toBe(false)
              await h.sentinel()
              expect(h.starts).not.toContain(target)
              expect(await status(h.adapter, target)).toBe('cancelled')
              expect(
                logs.entries.filter((entry) => JSON.stringify(entry).includes('23503')),
              ).toEqual([])
              expectState(h.client, QUIESCENT)
            } finally {
              gate?.release()
              await h.close()
            }
          },
          TEST_MS,
        )
      }

      it(
        'E5: a rolled-back cancellation still suppresses; the job stays active for recovery (held, in-transaction fault)',
        async () => {
          const h = await harness(postgresFactory)
          let gate: Gate | null = null
          try {
            let target: string | null = null
            const reply = holdReplyFor(h.adapter, () => target)
            const fails = countCalls(h.adapter, 'failJob')
            target = await h.run({ mode: 'step' })
            const fetching = h.client.fetch()
            await within(reply.reached, 'claim reply held')

            gate = gateNextTransaction(h.adapter as PostgresAdapter, 'commit')
            const cancelling = h.client.cancelJob(target)
            await within(gate.reached, 'transaction barrier reached')
            reply.release()
            await fetching
            gate.fail(new Error('injected rollback before COMMIT'))
            await expect(cancelling).rejects.toThrow('injected rollback before COMMIT')
            await h.sentinel()
            expect(h.starts).not.toContain(target)
            expect(await status(h.adapter, target)).toBe('active')
            expect(fails).not.toContain(target)
            expectState(h.client, QUIESCENT)
          } finally {
            gate?.release()
            await h.close()
          }
        },
        TEST_MS,
      )

      it(
        'F: another Client cancelling a running job does not abort its handler (two Clients, preserve)',
        async () => {
          const logs = captureLogs()
          const h = await harness(postgresFactory, { logger: logs.logger })
          let other: Client<any, any> | null = null
          try {
            const fails = countCalls(h.adapter, 'failJob')
            const target = await h.run({ mode: 'step-after-gate' })
            await h.client.fetch()
            await eventually(() => h.starts.includes(target), 'handler started')
            other = await otherClient(h.instance)
            expect(await other.cancelJob(target)).toBe(false)
            expect(await status(h.adapter, target)).toBe('cancelled')
            expectState(other, QUIESCENT)
            await Bun.sleep(50)
            expect(h.outcomes.has(target)).toBe(false)
            h.gate(target).resolve()
            await eventually(() => fails.includes(target), 'existing failed-job path')
            expect(String(h.errors.get(target))).toContain('Failed to create step')
            expect(logs.entries.some((entry) => entry['msg'] === '[ActionJob] Job failed')).toBe(
              true,
            )
            expect(await status(h.adapter, target)).toBe('cancelled')
          } finally {
            await other?.stop().catch(() => undefined)
            await h.close()
          }
        },
        TEST_MS,
      )

      it(
        'E6: a job claimed by another Client is cancelled through the database branch and consumes no local state (two Clients)',
        async () => {
          const h = await harness(postgresFactory, { actionConcurrencyLimit: 1 })
          let other: Client<any, any> | null = null
          try {
            const blocker = await occupySlot(h)
            const target = await h.run()
            expect((await h.client.fetch()).map((job) => job.id)).toEqual([target])
            other = await otherClient(h.instance)
            // Queued on the worker Client, unknown to the other Client: database branch, false.
            expect(await other.cancelJob(target)).toBe(false)
            expect(await status(h.adapter, target)).toBe('cancelled')
            expectState(other, QUIESCENT)
            // The worker Client was not told: its queued handler still starts (remote limit).
            h.gate(blocker).resolve()
            await eventually(() => h.starts.includes(target), 'remote-cancelled queued job starts')
          } finally {
            await other?.stop().catch(() => undefined)
            await h.close()
          }
        },
        TEST_MS,
      )
    })
  }
}

// ============================================================================
// local-cancellation-registry
// ============================================================================
{
  // Internal seams for issue 12b, labelled "internal": direct use of the non-exported
  // LocalCancellation registry and of the internal ActionManager. Public outcomes for the same
  // behaviour live in local-cancellation.test.ts; these cover paths the public Client cannot reach
  // deterministically (single discovery chain, worker early return after the gate).

  async function settledWithin(promise: Promise<unknown>, ms = 20): Promise<boolean> {
    let settled = false
    void promise.then(() => (settled = true))
    await Bun.sleep(ms)
    return settled
  }

  describe('LocalCancellation registry (internal)', () => {
    it('removes a fetch token from issued fetches and every intent, then releases them', () => {
      const owner = {}
      const registry = new LocalCancellation(owner)
      const token = registry.issueFetch()
      const settleA = registry.beginCancel('a')
      const settleB = registry.beginCancel('b')
      settleA()
      settleB()
      expect(inspectLocalCancellation(owner)?.intents).toEqual([
        { jobId: 'a', pendingWrites: 0, overlapping: 1, queuedItemPending: false },
        { jobId: 'b', pendingWrites: 0, overlapping: 1, queuedItemPending: false },
      ])
      expect(registry.suppressClaim('a', token)).not.toBeNull()
      registry.releaseFetch(token)
      expect(inspectLocalCancellation(owner)).toEqual({ issuedFetches: 0, queued: [], intents: [] })
    })

    it('E3d: a later call on a retained intent reseeds fetches issued after earlier writes settled', () => {
      const registry = new LocalCancellation({})
      registry.markQueued('j')
      registry.beginCancel('j')()
      // Retained by the queued item; a fetch issued now does not join (no write pending).
      const late = registry.issueFetch()
      expect(registry.suppressClaim('j', late)).toBeNull()
      const settle = registry.beginCancel('j')
      expect(registry.suppressClaim('j', late)).not.toBeNull()
      settle()
      registry.releaseFetch(late)
      expect(registry.snapshot().intents).toEqual([
        { jobId: 'j', pendingWrites: 0, overlapping: 0, queuedItemPending: true },
      ])
      expect(registry.startQueued('j')).not.toBeNull()
      expect(registry.snapshot()).toEqual({ issuedFetches: 0, queued: [], intents: [] })
    })

    it('a fetch issued while a write is pending joins that intent only', () => {
      const registry = new LocalCancellation({})
      const settle = registry.beginCancel('pending')
      registry.beginCancel('settled')()
      const token = registry.issueFetch()
      expect(registry.suppressClaim('pending', token)).not.toBeNull()
      expect(registry.suppressClaim('settled', token)).toBeNull()
      expect(registry.suppressClaim('other', token)).toBeNull()
      settle()
      registry.releaseFetch(token)
      expect(registry.snapshot().intents).toEqual([])
    })

    it('a suppressed claim settles only when every overlapping write settled; settle is idempotent', async () => {
      const registry = new LocalCancellation({})
      const token = registry.issueFetch()
      const first = registry.beginCancel('j')
      const second = registry.beginCancel('j')
      const suppressed = registry.suppressClaim('j', token)!
      first()
      first()
      expect(registry.snapshot().intents[0]?.pendingWrites).toBe(1)
      expect(await settledWithin(suppressed)).toBe(false)
      second()
      expect(await settledWithin(suppressed)).toBe(true)
      registry.releaseFetch(token)
      expect(registry.snapshot().intents).toEqual([])
    })

    it('queued consumption releases state once; a started entry is not consumed again', async () => {
      const registry = new LocalCancellation({})
      registry.markQueued('run')
      expect(registry.startQueued('run')).toBeNull()
      expect(await registry.consumeQueued('run')).toBeUndefined()
      registry.markQueued('killed')
      const settle = registry.beginCancel('killed')
      const consumed = registry.consumeQueued('killed')
      expect(registry.snapshot().intents).toEqual([
        { jobId: 'killed', pendingWrites: 1, overlapping: 0, queuedItemPending: false },
      ])
      expect(await settledWithin(consumed)).toBe(false)
      settle()
      await consumed
      expect(registry.snapshot()).toEqual({ issuedFetches: 0, queued: [], intents: [] })
    })

    it('the inspection read is not part of the package root or a public Client member', () => {
      expect('inspectLocalCancellation' in packageRoot).toBe(false)
      expect('LocalCancellation' in packageRoot).toBe(false)
      expect(inspectLocalCancellation({})).toBeUndefined()
    })
  })

  describe('ActionManager queued-window consumption (internal, real PGLite adapter)', () => {
    it('E2d: an entry dequeued after the lifecycle gate releases its state and starts nothing', async () => {
      const instance = await pgliteFactory.create()
      try {
        let started = 0
        const action = defineAction()({
          name: 'gated',
          handler: async () => {
            started++
            return {}
          },
        })
        const adapter = instance.adapter
        adapter.setId('internal-e2d')
        expect(await adapter.start()).toBe(true)
        const jobId = (await adapter.createJob({
          queue: action.name,
          groupKey: '@default',
          input: {},
          timeoutMs: 60_000,
          checksum: action.checksum,
          concurrencyLimit: 10,
          concurrencyStepLimit: 10,
          description: null,
        }))!
        const [job] = await adapter.fetch({ batch: 1 })
        expect(job!.id).toBe(jobId)

        const owner = {}
        const cancellation = new LocalCancellation(owner)
        const manager = new ActionManager({
          action,
          database: adapter,
          tracer: { startSpan: () => ({}) } as any,
          variables: {},
          logger: pino({ level: 'silent' }),
          concurrencyLimit: 1,
          cancellation,
        })
        // Close the lifecycle gate without stopping this manager (no Client quiesce hook).
        lifecycleFor(adapter).quiesce()
        expect(lifecycleFor(adapter).accepting).toBe(false)

        cancellation.markQueued(jobId)
        const settle = cancellation.beginCancel(jobId)
        // fastq invokes the worker synchronously; it returns early because the gate is closed.
        const queued = manager.push(job!)
        await Bun.sleep(10)
        expect(inspectLocalCancellation(owner)).toEqual({
          issuedFetches: 0,
          queued: [],
          intents: [{ jobId, pendingWrites: 1, overlapping: 0, queuedItemPending: false }],
        })
        // The entry keeps its one local settlement until the overlapping write settles.
        expect(await settledWithin(queued.settled)).toBe(false)
        settle()
        await queued.settled
        await queued.done
        expect(inspectLocalCancellation(owner)).toEqual({
          issuedFetches: 0,
          queued: [],
          intents: [],
        })
        expect(started).toBe(0)
      } finally {
        await instance.adapter.stop().catch(() => undefined)
        await instance.deleteDb()
      }
    })
  })
}
