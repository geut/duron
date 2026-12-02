import { describe, expect, it } from 'bun:test'

import postgres from 'postgres'

import { defineAction } from '../src/action.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import { Client } from '../src/client.js'

import { type Adapter, pgliteFactory, postgresFactory } from './adapters.js'
import { getPostgresConnection } from './docker.js'
import { PruneRelay } from './prune-relay.js'

// ============================================================================
// wait-lifecycle
// ============================================================================
{
  for (const factory of [
    pgliteFactory,
    ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
  ]) {
    describe(`Wait lifecycle with ${factory.name}`, () => {
      it('resolves a pending wait with null on stop; a wait started after stop rejects', async () => {
        const instance = await factory.create()
        const client = new Client({
          database: instance.adapter,
          syncPattern: false,
          logger: 'silent',
        })
        try {
          expect(await client.start()).toBe(true)
          const jobId = await instance.adapter.createJob({
            queue: 'wait-stop',
            groupKey: '@default',
            input: {},
            timeoutMs: 60_000,
            checksum: 'wait-stop',
            concurrencyLimit: 1,
            concurrencyStepLimit: 1,
          })
          const pending = client.waitForJob(jobId!)
          await Bun.sleep(50)
          expect(await client.stop()).toBe(true)
          expect(await pending).toBeNull()
          await expect(client.waitForJob(jobId!)).rejects.toThrow('Lifecycle is not accepting work')
        } finally {
          await client.stop().catch(() => undefined)
          await instance.deleteDb()
        }
      }, 20_000)

      // A drain budget between the two read budgets: neither read budget bounds the drain.
      const DRAIN = 500
      for (const waitReadTimeout of [40, 15_000]) {
        it(`retains the shared drain budget (shutdownTimeout ${DRAIN} ms) with a ${waitReadTimeout}ms read budget`, async () => {
          const instance = await factory.create()
          const adapter = instance.adapter
          const client = new Client({
            database: adapter,
            syncPattern: false,
            waitReadTimeout,
            shutdownTimeout: DRAIN,
            logger: 'silent',
          })
          const status = adapter.getJobStatus.bind(adapter)
          const entered = Promise.withResolvers<void>()
          const release = Promise.withResolvers<void>()
          const done = Promise.withResolvers<void>()
          let details = 0
          adapter.getJobStatus = async (id) => {
            const result = await status(id)
            entered.resolve()
            await release.promise
            done.resolve()
            return result
          }
          const detail = adapter.getJobById.bind(adapter)
          adapter.getJobById = async (id) => {
            details++
            return detail(id)
          }
          let stopping: Promise<unknown> | undefined
          try {
            await client.start()
            const waiting = client.waitForJob(crypto.randomUUID())
            await entered.promise
            const started = performance.now()
            stopping = client.stop().catch((error: unknown) => error)
            expect(await waiting).toBeNull()
            const error = await stopping
            expect(error).toBeInstanceOf(Error)
            const messages =
              error instanceof AggregateError ? error.errors.map(String).join(' ') : String(error)
            expect(messages).toContain(
              `admitted-work drain exceeded the shutdown timeout (${DRAIN} ms)`,
            )
            expect(performance.now() - started).toBeGreaterThanOrEqual(DRAIN - 100)
            expect(performance.now() - started).toBeLessThan(DRAIN + 2_000)
            release.resolve()
            await done.promise
            await Bun.sleep(10)
            expect(details).toBe(0)
            await expect(client.waitForJob(crypto.randomUUID())).rejects.toThrow(
              'not accepting work',
            )
          } finally {
            release.resolve()
            await stopping
            await client.stop().catch(() => undefined) // Incomplete liveness remains an explicit expected obligation.
            await instance.deleteDb()
          }
        }, 20_000)
      }
    })
  }
}

// ============================================================================
// wait-cadence
// ============================================================================
{
  // Observational only: every callback, delay and argument reaches the native
  // timer unchanged. Serial tests restore both functions even on assertion failure.
  function observeTimers() {
    const schedule = globalThis.setTimeout
    const clear = globalThis.clearTimeout
    const scheduled: Array<{ timer: ReturnType<typeof setTimeout>; delay: number | undefined }> = []
    const cleared = new Set<Parameters<typeof clearTimeout>[0]>()
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const timer = schedule(...args)
      scheduled.push({ timer, delay: args[1] })
      return timer
    }) as typeof setTimeout
    globalThis.clearTimeout = ((...args: Parameters<typeof clearTimeout>) => {
      cleared.add(args[0])
      return clear(...args)
    }) as typeof clearTimeout
    return {
      scheduled,
      cleared,
      restore() {
        globalThis.setTimeout = schedule
        globalThis.clearTimeout = clear
      },
    }
  }

  async function eventually(check: () => boolean): Promise<void> {
    const end = performance.now() + 2_000
    while (!check()) {
      if (performance.now() >= end) throw new Error('Wait cadence observation exceeded its bound')
      await Bun.sleep(2)
    }
  }

  for (const factory of [
    pgliteFactory,
    ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
  ]) {
    describe(`Wait cadence with ${factory.name}`, () => {
      for (const [pullInterval, expected] of [
        [0, 5_000],
        [-3, 5_000],
        [0.4, 1],
        [2.9, 2],
        [2_147_483_648, 2_147_483_647],
      ] as const) {
        it.serial(
          `normalizes wait scheduling ${pullInterval} to ${expected} without rewriting config`,
          async () => {
            const instance = await factory.create()
            const client = new Client({
              database: instance.adapter,
              syncPattern: false,
              pullInterval,
              heartbeatInterval: 123_456,
              waitReadTimeout: 789_012,
              logger: 'silent',
            })
            const abort = new AbortController()
            let observation: ReturnType<typeof observeTimers> | undefined
            let reads = 0
            const status = client.getJobStatus.bind(client)
            client.getJobStatus = async (id) => {
              reads++
              return status(id)
            }
            try {
              await client.start()
              observation = observeTimers()
              expect(client.getConfig().pullInterval).toBe(pullInterval)
              const wait = client.waitForJob(crypto.randomUUID(), { signal: abort.signal })
              await eventually(() => reads >= 1)
              // Startup is complete; no worker or per-caller timeout is installed.
              // The first new timer belongs to the new wait demand, not its read budget.
              expect(observation.scheduled[0]?.delay).toBe(expected)
              const pendingTimer = observation.scheduled
                .filter((entry) => entry.delay === expected)
                .at(-1)!
              abort.abort()
              expect(await wait).toBeNull()
              expect(observation.cleared.has(pendingTimer.timer)).toBe(true)
            } finally {
              abort.abort()
              observation?.restore()
              await client.stop()
              await instance.deleteDb()
            }
          },
        )
      }

      it.serial(
        'activates only for demand, waits one interval, and skips missed ticks without overlapping read batches',
        async () => {
          const instance = await factory.create()
          const interval = 401
          const client = new Client({
            database: instance.adapter,
            syncPattern: false,
            pullInterval: interval,
            heartbeatInterval: 123_456,
            waitReadTimeout: 789_012,
            logger: 'silent',
          })
          const ids = Array.from({ length: 12 }, () => crypto.randomUUID())
          const aborts = ids.map(() => new AbortController())
          const release = Promise.withResolvers<void>()
          const releaseLongRead = Promise.withResolvers<void>()
          const status = client.getJobStatus.bind(client)
          let entered = 0
          let completed = 0
          let active = 0
          let maximum = 0
          let observation: ReturnType<typeof observeTimers> | undefined
          client.getJobStatus = async (id) => {
            const call = ++entered
            maximum = Math.max(maximum, ++active)
            try {
              if (call > ids.length) await release.promise
              if (call >= 24) await releaseLongRead.promise
              const result = await status(id)
              completed++
              return result
            } finally {
              active--
            }
          }
          try {
            await client.start()
            observation = observeTimers()
            const ticks = () => observation!.scheduled.filter((entry) => entry.delay === interval)
            await Bun.sleep(30)
            expect(ticks()).toHaveLength(0)
            expect(entered).toBe(0)
            const waits = ids.map((id, index) =>
              client.waitForJob(id, { signal: aborts[index]!.signal }),
            )
            await eventually(() => completed === ids.length)
            await Bun.sleep(30)
            expect(entered).toBe(12)
            expect(ticks()).toHaveLength(1)

            // Finite real elapsed stall, not a clock replacement. More than three
            // intervals elapse, but only one ten-ID scan may run when JS resumes.
            const until = performance.now() + interval * 3.2
            while (performance.now() < until) {
              /* finite event-loop stall */
            }
            await eventually(() => entered === 16)
            await Bun.sleep(20)
            expect(entered).toBe(16)
            expect(active).toBe(4)
            // The next real timer exists while the read batch is still held: the
            // scheduler does not await that batch or replay missed timer callbacks.
            expect(ticks()).toHaveLength(2)
            release.resolve()
            await eventually(() => completed === 22)
            await Bun.sleep(20)
            expect(entered).toBe(22)
            expect(maximum).toBe(4)
            expect(ticks()).toHaveLength(2)

            const pendingTimer = ticks().at(-1)!.timer
            for (const abort of aborts.slice(0, -1)) abort.abort()
            expect(observation.cleared.has(pendingTimer)).toBe(false)
            aborts.at(-1)!.abort()
            expect(await Promise.all(waits)).toEqual(ids.map(() => null))
            expect(observation.cleared.has(pendingTimer)).toBe(true)
            await Bun.sleep(interval + 30)
            expect(entered).toBe(22)
            expect(ticks()).toHaveLength(2)

            // A new cohort reactivates the timer; public stop removes that demand.
            const next = client.waitForJob(crypto.randomUUID())
            await eventually(() => completed === 23)
            expect(ticks()).toHaveLength(3)
            // Hold a periodic read across two more real ticks. Scans keep their
            // cadence, but cannot start overlapping reads for this pending ID.
            await eventually(() => entered === 24)
            await eventually(() => ticks().length >= 6)
            expect(entered).toBe(24)
            expect(active).toBe(1)
            const restartedTimer = ticks().at(-1)!.timer
            const stopping = client.stop()
            expect(await next).toBeNull()
            expect(observation.cleared.has(restartedTimer)).toBe(true)
            releaseLongRead.resolve()
            await stopping
          } finally {
            release.resolve()
            releaseLongRead.resolve()
            for (const abort of aborts) abort.abort()
            observation?.restore()
            await client.stop()
            await instance.deleteDb()
          }
        },
        10_000,
      )

      it.serial(
        'normalizes the worker and wait timers independently without rewriting config',
        async () => {
          const instance = await factory.create()
          const action = defineAction()({
            name: 'wait-cadence-worker',
            handler: async () => {},
          })
          const client = new Client({
            database: instance.adapter,
            actions: { action },
            syncPattern: 'pull',
            recoverJobsOnStart: false,
            pullInterval: 0.4,
            heartbeatInterval: 123_456,
            waitReadTimeout: 789_012,
            logger: 'silent',
          })
          const abort = new AbortController()
          let observation: ReturnType<typeof observeTimers> | undefined
          // Automatic discovery calls the Adapter's public fetch (ticket 10), not Client.fetch.
          let fetches = 0
          const fetch = instance.adapter.fetch.bind(instance.adapter)
          instance.adapter.fetch = async (options) => {
            fetches++
            return fetch(options)
          }
          try {
            // Existing constructor validation is not broadened by cadence normalization.
            for (const pullInterval of [NaN, Infinity, -Infinity]) {
              expect(() => new Client({ database: instance.adapter, pullInterval })).toThrow()
            }
            observation = observeTimers()
            await client.start()
            await eventually(() => fetches >= 2)
            // Worker discovery floors/clamps 0.4 to 1 ms (worker policy), like waits.
            expect(observation.scheduled.some((entry) => entry.delay === 0.4)).toBe(false)
            expect(observation.scheduled.some((entry) => entry.delay === 1)).toBe(true)
            // The wait loop's own normalization is covered by the cases above.
            const wait = client.waitForJob(crypto.randomUUID(), { signal: abort.signal })
            await Bun.sleep(20)
            expect(observation.scheduled.some((entry) => entry.delay === 0.4)).toBe(false)
            expect(client.getConfig().pullInterval).toBe(0.4)
            abort.abort()
            expect(await wait).toBeNull()
          } finally {
            abort.abort()
            observation?.restore()
            await client.stop()
            await instance.deleteDb()
          }
        },
      )
    })
  }
}

// ============================================================================
// wait-context
// ============================================================================
{
  async function eventually(check: () => boolean | Promise<boolean>): Promise<void> {
    const end = performance.now() + 2_000
    while (!(await check())) {
      if (performance.now() >= end)
        throw new Error('Wait context condition exceeded bounded observation')
      await Bun.sleep(2)
    }
  }

  async function fixture(timeout: number) {
    const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
    const url = new URL(CONNECTION_URL)
    const relay = new PruneRelay()
    const adapter = new PostgresAdapter({
      connection: {
        host: '127.0.0.1',
        port: relay.port,
        database: url.pathname.slice(1),
        user: url.username,
        password: url.password,
        max: 1,
        connection: { statement_timeout: 2000 },
      },
    })
    const client = new Client({
      database: adapter,
      syncPattern: false,
      waitReadTimeout: timeout,
      logger: 'silent',
    })
    const driver = (adapter as unknown as { db: { $client: postgres.Sql } }).db.$client
    const admin = postgres(CONNECTION_URL, { max: 1, connection: { statement_timeout: 2000 } })
    const queries: Array<{ query: string; parameters: unknown[] }> = []
    const reports: Array<{ fields: unknown; message: unknown }> = []
    client.logger.trace = (fields: unknown) => {
      queries.push(fields as (typeof queries)[number])
    }
    client.logger.error = (fields: unknown, message?: unknown) => {
      reports.push({ fields, message })
    }
    const close = async () => {
      relay.flush()
      await client.stop()
      await relay.close()
      expect(relay.sockets).toBe(0)
      expect(relay.errors).toEqual([])
      await eventually(
        async () =>
          Number(
            (
              await admin`SELECT count(*) AS count FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()`
            )[0]!['count'],
          ) === 0,
      )
      await admin.end({ timeout: 5 })
      await deleteDb()
    }
    try {
      await client.start()
      const pid = Number((await driver`SELECT pg_backend_pid() AS pid`)[0]!['pid'])
      return { adapter, client, driver, admin, relay, pid, queries, reports, close }
    } catch (error) {
      await close()
      throw error
    }
  }

  const suite = process.env['POSTGRES_TEST'] === 'true' ? describe : describe.skip
  suite('Native wait transaction context', () => {
    for (const boundary of ['timeout', 'abort'] as const) {
      it(`keeps caller ${boundary} reachable while native COMMIT cleanup is pending`, async () => {
        const f = await fixture(2000)
        const abort = new AbortController()
        let withholding = false
        let stopped = false
        let stopping: Promise<boolean> | undefined
        try {
          const id = (await f.adapter.createJob({
            queue: 'cleanup-cancel',
            groupKey: 'cleanup-cancel',
            input: {},
            timeoutMs: 30000,
            checksum: 'cleanup-cancel',
            concurrencyLimit: 1,
            concurrencyStepLimit: 1,
          }))!
          await f.adapter.cancelJob({ jobId: id })
          f.queries.length = 0
          f.relay.hold = (tag, connection) => {
            if (connection.pid !== f.pid) return false
            if (tag === 'C' && f.queries.at(-1)?.query.trim() === 'commit') withholding = true
            return withholding
          }
          const waiting = f.client.waitForJob(id, {
            timeout: boundary === 'timeout' ? 100 : 1000,
            signal: abort.signal,
          })
          await eventually(() => f.relay.held.length > 0)
          if (boundary === 'abort') abort.abort()
          expect(await waiting).toBeNull()
          expect(
            f.reports.filter(({ message }) => message === '[Duron] Wait read expired'),
          ).toHaveLength(0)
          stopping = f.client.stop().then((result) => {
            stopped = true
            return result
          })
          await Bun.sleep(20)
          expect(stopped).toBe(false)
          f.relay.flush()
          expect(await stopping).toBe(true)
        } finally {
          abort.abort()
          f.relay.flush()
          await stopping
          await f.close()
        }
      })
    }

    it('rechecks elapsed time at SQL issuance when JavaScript stalls after lookup preparation', async () => {
      const f = await fixture(80)
      const probe = f.adapter as unknown as { _assertSql: () => void }
      const assertSql = probe._assertSql.bind(f.adapter)
      let stalled = false
      probe._assertSql = () => {
        if (!stalled && f.queries.at(-1)?.query.includes('set_config')) {
          stalled = true
          // Labelled finite synchronous fault after preparation, before issuance.
          // No global clock mutation; the observer timer cannot run in this gap.
          const end = performance.now() + 100
          while (performance.now() < end) {
            /* finite controlled JS stall */
          }
        }
        assertSql()
      }
      try {
        f.queries.length = 0
        expect(await f.client.waitForJob(crypto.randomUUID(), { timeout: 1000 })).toBeNull()
        await f.client.stop()
        expect(stalled).toBe(true)
        expect(f.queries.some(({ query }) => query.includes('"jobs_active"'))).toBe(false)
      } finally {
        await f.close()
      }
    })

    it('does not start a lookup after a setup reply consumes the observer budget', async () => {
      const f = await fixture(80)
      let withholding = false
      let setConfigRow = false
      try {
        f.queries.length = 0
        f.relay.hold = (tag, connection, frame) => {
          if (connection.pid !== f.pid) return false
          // Identify the setup reply from the wire (its RowDescription names the set_config
          // column), not from trace-log order, which differs between postgres.js majors.
          if (tag === 'T') setConfigRow = frame.includes('set_config')
          if (tag === 'D' && setConfigRow) withholding = true
          return withholding
        }
        const waiting = f.client.waitForJob(crypto.randomUUID(), { timeout: 1000 })
        await eventually(() => f.relay.held.length > 0)
        expect(await waiting).toBeNull()
        f.relay.flush()
        await f.client.stop()
        expect(f.queries.some(({ query }) => query.includes('"jobs_active"'))).toBe(false)
        expect(
          f.reports.filter(({ message }) => message === '[Duron] Wait read expired'),
        ).toHaveLength(1)
      } finally {
        await f.close()
      }
    })

    it('shares the remaining budget across status/detail and active/archive lookups', async () => {
      const f = await fixture(350)
      let withholding = false
      try {
        const id = (await f.adapter.createJob({
          queue: 'context',
          groupKey: 'context',
          input: {},
          timeoutMs: 30000,
          checksum: 'context',
          concurrencyLimit: 1,
          concurrencyStepLimit: 1,
        }))!
        await f.adapter.fetch({ batch: 1 })
        await f.adapter.completeJob({ jobId: id, output: { saved: true } })
        f.queries.length = 0
        f.relay.hold = (tag, connection) => {
          if (connection.pid !== f.pid) return false
          const query = f.queries.at(-1)?.query ?? ''
          if (tag === 'D' && query.startsWith('select "status"') && query.includes('jobs_archive'))
            withholding = true
          return withholding
        }
        const waiting = f.client.waitForJob(id, { timeout: 2000 })
        await eventually(() => f.relay.held.length > 0)
        await Bun.sleep(100)
        f.relay.flush()
        expect(await waiting).toMatchObject({ id, status: 'completed', output: { saved: true } })
        const budgets = f.queries
          .filter(({ query }) => query.includes('set_config'))
          .map(({ parameters }) => Number(parameters[0]))
        expect(budgets).toHaveLength(4)
        expect(budgets.every((value) => value > 0 && value <= 350)).toBe(true)
        expect(budgets[1]! - budgets[2]!).toBeGreaterThanOrEqual(90)
        expect((await f.driver`SHOW statement_timeout`)[0]!['statement_timeout']).toBe('2s')
      } finally {
        await f.close()
      }
    })

    it('keeps successful detail pending through COMMIT acknowledgement and reports cleanup expiry', async () => {
      const f = await fixture(80)
      let withholding = false
      let stopped = false
      let stopping: Promise<boolean> | undefined
      try {
        const id = (await f.adapter.createJob({
          queue: 'commit',
          groupKey: 'commit',
          input: {},
          timeoutMs: 30000,
          checksum: 'commit',
          concurrencyLimit: 1,
          concurrencyStepLimit: 1,
        }))!
        await f.adapter.cancelJob({ jobId: id })
        f.queries.length = 0
        f.relay.hold = (tag, connection) => {
          if (connection.pid !== f.pid) return false
          if (tag === 'C' && f.queries.at(-1)?.query.trim() === 'commit') withholding = true
          return withholding
        }
        const waiting = f.client.waitForJob(id, { timeout: 1000 })
        await eventually(() => f.relay.held.length > 0)
        expect(await waiting).toBeNull()
        const expiry = f.reports.filter(({ message }) => message === '[Duron] Wait read expired')
        expect(expiry).toHaveLength(1)
        expect(expiry[0]!.fields).toMatchObject({ stage: 'transaction cleanup', unresolved: true })
        stopping = f.client.stop().then((result) => {
          stopped = true
          return result
        })
        await Bun.sleep(20)
        expect(stopped).toBe(false)
        f.relay.flush()
        expect(await stopping).toBe(true)
        expect(
          f.reports.filter(({ message }) => message === '[Duron] Wait read failed'),
        ).toHaveLength(0)
      } finally {
        f.relay.flush()
        await stopping
        await f.close()
      }
    })
  })
}

// ============================================================================
// wait-cohorts
// ============================================================================
{
  const jobOptions = {
    queue: 'cohort',
    groupKey: 'cohort',
    input: {},
    timeoutMs: 30000,
    checksum: 'cohort',
    concurrencyLimit: 1,
    concurrencyStepLimit: 1,
  }
  async function eventually(check: () => boolean, timeout = 2_000): Promise<void> {
    const end = performance.now() + timeout
    while (!check()) {
      if (performance.now() >= end) throw new Error('Cohort condition exceeded bounded observation')
      await Bun.sleep(2)
    }
  }

  for (const factory of [
    pgliteFactory,
    ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
  ]) {
    describe(`Wait cohorts with ${factory.name}`, () => {
      for (const late of ['success', 'error'] as const) {
        it(`discards expired established detail and starts cooldown after actual late ${late}`, async () => {
          const instance = await factory.create()
          const adapter = instance.adapter
          const client = new Client({
            database: adapter,
            syncPattern: false,
            pullInterval: 100,
            waitReadTimeout: 60,
            logger: 'silent',
          })
          const status = adapter.getJobStatus.bind(adapter)
          const detail = adapter.getJobById.bind(adapter)
          const held = Promise.withResolvers<void>()
          const release = Promise.withResolvers<void>()
          const next = Promise.withResolvers<void>()
          const nextRelease = Promise.withResolvers<void>()
          const failure = new Error('injected late detail error')
          const calls: number[] = []
          const reports: Array<{ fields: unknown; message: unknown }> = []
          client.logger.error = (fields: unknown, message?: unknown) => {
            reports.push({ fields, message })
          }
          let details = 0
          let settled = false
          adapter.getJobStatus = async (id) => {
            calls.push(performance.now())
            if (calls.length === 2) {
              next.resolve()
              await nextRelease.promise
            }
            return status(id)
          }
          adapter.getJobById = async (id) => {
            const result = await detail(id)
            if (++details === 1) {
              held.resolve()
              await release.promise
              if (late === 'error') throw failure
            }
            return result
          }
          try {
            await client.start()
            const id = (await adapter.createJob(jobOptions))!
            const first = client.waitForJob(id, { timeout: 2000 }).then((result) => {
              settled = true
              return result
            })
            await eventually(() => calls.length === 1)
            await Bun.sleep(10)
            await adapter.cancelJob({ jobId: id })
            await held.promise
            await eventually(() =>
              reports.some((report) => report.message === '[Duron] Wait read expired'),
            )
            const second = client.waitForJob(id, { timeout: 2000 })
            await Bun.sleep(30)
            expect(details).toBe(1)
            expect(calls).toHaveLength(1)
            expect(settled).toBe(false)
            const releasedAt = performance.now()
            release.resolve()
            await next.promise
            expect(calls[1]! - releasedAt).toBeGreaterThanOrEqual(90)
            expect(settled).toBe(false)
            nextRelease.resolve()
            expect(await first).toMatchObject({ id, status: 'cancelled' })
            expect(await second).toMatchObject({ id, status: 'cancelled' })
            expect(
              reports.filter((report) => report.message === '[Duron] Wait read expired'),
            ).toHaveLength(1)
            const failures = reports.filter(
              (report) => report.message === '[Duron] Wait read failed',
            )
            expect(failures).toHaveLength(late === 'error' ? 1 : 0)
            if (late === 'error')
              expect(failures[0]!.fields).toMatchObject({ error: failure, late: true })
          } finally {
            release.resolve()
            nextRelease.resolve()
            await client.stop()
            await instance.deleteDb()
          }
        })
      }

      it('coalesces initial members but excludes late arrivals from a frozen terminal observation', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter
        const client = new Client({
          database: adapter,
          syncPattern: false,
          pullInterval: 500,
          logger: 'silent',
        })
        const detail = adapter.getJobById.bind(adapter)
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const abort = new AbortController()
        const lateAbort = new AbortController()
        let detailCalls = 0
        let lateSettled = false
        adapter.getJobById = async (id) => {
          const snapshot = await detail(id)
          if (++detailCalls === 1) {
            entered.resolve()
            await release.promise
          }
          return snapshot
        }
        try {
          await client.start()
          const id = (await adapter.createJob(jobOptions))!
          await adapter.fetch({ batch: 1 })
          const step = await adapter.createOrRecoverJobStep({
            jobId: id,
            name: 'target',
            timeoutMs: 30000,
            retriesLimit: 1,
          })
          await adapter.completeJobStep({ stepId: step!.id, output: {} })
          await adapter.completeJob({ jobId: id, output: { snapshot: true } })
          const cancelled = client.waitForJob(id, { signal: abort.signal })
          const sibling = client.waitForJob(id, { timeout: 2000 })
          await entered.promise
          abort.abort()
          expect(await cancelled).toBeNull()
          const late = client.waitForJob(id, { signal: lateAbort.signal }).then((result) => {
            lateSettled = true
            return result
          })
          await adapter.timeTravelJob({ jobId: id, stepId: step!.id })
          for (let index = 0; index < 8; index++)
            adapter.emit('job-status-changed', {
              jobId: id,
              status: 'completed',
              clientId: adapter.id,
            })
          expect(detailCalls).toBe(1)
          release.resolve()
          expect(await sibling).toMatchObject({
            id,
            status: 'completed',
            output: { snapshot: true },
          })
          await Bun.sleep(50)
          expect(lateSettled).toBe(false)
          // One coalesced direct-detail follow-up after the new initial status check.
          expect(detailCalls).toBe(2)
          lateAbort.abort()
          expect(await late).toBeNull()
        } finally {
          abort.abort()
          lateAbort.abort()
          release.resolve()
          await client.stop()
          await instance.deleteDb()
        }
      })

      for (const path of ['initial', 'hint'] as const) {
        it(`validates ${path} detail after real same-ID time travel`, async () => {
          const instance = await factory.create()
          const adapter = instance.adapter
          const client = new Client({
            database: adapter,
            syncPattern: false,
            pullInterval: 30,
            logger: 'silent',
          })
          const detail = adapter.getJobById.bind(adapter)
          const entered = Promise.withResolvers<void>()
          const release = Promise.withResolvers<void>()
          const abort = new AbortController()
          let settled = false
          let detailCalls = 0
          adapter.getJobById = async (id) => {
            if (++detailCalls === 1) {
              entered.resolve()
              await release.promise
            }
            return detail(id)
          }
          try {
            await client.start()
            const id = (await adapter.createJob(jobOptions))!
            await adapter.fetch({ batch: 1 })
            const step = await adapter.createOrRecoverJobStep({
              jobId: id,
              name: 'target',
              timeoutMs: 30000,
              retriesLimit: 1,
            })
            expect(await adapter.completeJobStep({ stepId: step!.id, output: {} })).toBe(true)
            let waiting: Promise<unknown>
            if (path === 'initial') {
              await adapter.completeJob({ jobId: id, output: { old: true } })
              waiting = client.waitForJob(id, { signal: abort.signal }).then((result) => {
                settled = true
                return result
              })
            } else {
              waiting = client.waitForJob(id, { signal: abort.signal }).then((result) => {
                settled = true
                return result
              })
              await Bun.sleep(10)
              await adapter.completeJob({ jobId: id, output: { old: true } })
            }
            await entered.promise
            expect(await adapter.timeTravelJob({ jobId: id, stepId: step!.id })).toBe(true)
            release.resolve()
            await Bun.sleep(60)
            expect(await detail(id)).toMatchObject({ status: 'created' })
            expect(settled).toBe(false)
            abort.abort()
            expect(await waiting).toBeNull()
          } finally {
            abort.abort()
            release.resolve()
            await client.stop()
            await instance.deleteDb()
          }
        })
      }

      it('nulls only initial members on a shared failure and prevents hint/new-member cooldown bypass', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as Adapter & {
          _notify: (event: string, data: unknown) => Promise<void>
        }
        const client = new Client({
          database: adapter,
          syncPattern: false,
          pullInterval: 100,
          logger: 'silent',
        })
        const status = adapter.getJobStatus.bind(adapter)
        const notify = adapter._notify.bind(adapter)
        adapter._notify = async (event, data) => {
          if (event !== 'job-status-changed') await notify(event, data)
        }
        const failure = new Error('injected shared status failure')
        const released = Promise.withResolvers<void>()
        const calls: number[] = []
        const reports: unknown[] = []
        client.logger.error = (fields: unknown) => {
          reports.push(fields)
        }
        let establishedSettled = false
        adapter.getJobStatus = async (id) => {
          calls.push(performance.now())
          if (calls.length === 2) {
            await released.promise
            throw failure
          }
          return status(id)
        }
        try {
          await client.start()
          const id = (await adapter.createJob(jobOptions))!
          const established = client.waitForJob(id, { timeout: 2000 }).then((result) => {
            establishedSettled = true
            return result
          })
          await eventually(() => calls.length === 1)
          await Bun.sleep(10)
          const initial = client.waitForJob(id, { timeout: 2000 })
          await eventually(() => calls.length === 2)
          released.resolve()
          expect(await initial).toBeNull()
          expect(establishedSettled).toBe(false)
          expect(reports).toEqual([
            {
              error: failure,
              jobId: id,
              trigger: 'initial',
              stage: 'status',
              affected: { initial: 1, established: 1 },
              late: false,
            },
          ])
          const failedAt = performance.now()
          const later = client.waitForJob(id, { timeout: 2000 })
          for (let index = 0; index < 5; index++)
            adapter.emit('job-status-changed', {
              jobId: id,
              status: 'cancelled',
              clientId: adapter.id,
            })
          await adapter.cancelJob({ jobId: id })
          await Bun.sleep(30)
          expect(calls).toHaveLength(2)
          expect(await established).toMatchObject({ id, status: 'cancelled' })
          expect(await later).toMatchObject({ id, status: 'cancelled' })
          expect(calls[2]! - failedAt).toBeGreaterThanOrEqual(90)
        } finally {
          released.resolve()
          await client.stop()
          await instance.deleteDb()
        }
      })
    })
  }
}
