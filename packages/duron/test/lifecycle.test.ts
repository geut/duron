import { describe, expect, it } from 'bun:test'

import type { PGlite } from '@electric-sql/pglite'
import { type SQL, sql } from 'drizzle-orm'
import pino from 'pino'
import postgres from 'postgres'

import { defineAction } from '../src/action.js'
import type { GetJobsOptions, GetJobsResult, Job } from '../src/adapters/adapter.js'
import { Client } from '../src/client.js'
import { driverEndTimeout, isStopFailure, lifecycleFor, StopGateError } from '../src/lifecycle.js'

import { type Adapter, pgliteFactory, postgresFactory } from './adapters.js'

// ============================================================================
// lifecycle
// ============================================================================
{
  /** Shutdown budget of the tests that wait for a phase to time out. */
  const BUDGET = 300

  // Fault-injected public lifecycle tests. Native observations prove resource release;
  // a rejected start/fulfilled stop alone is not evidence of physical closure.
  type LifecycleProbe = Adapter & {
    _start: () => Promise<void>
    _stop: () => Promise<void>
    _heartbeat: () => Promise<void>
    _notify: (event: string, data: unknown) => Promise<void>
    _listen: (
      event: string,
      callback: (payload: string) => void,
    ) => Promise<{ unlisten: () => void | Promise<void> }>
    _getJobs: () => Promise<{ jobs: []; total: number; page: number; pageSize: number }>
    db: {
      execute: (query: SQL) => Promise<unknown>
      $client: {
        query?: (text: string) => Promise<{ rows: unknown[] }>
        unsafe?: (text: string) => PromiseLike<unknown[]>
        closed?: boolean
        close?: () => Promise<void>
        end?: (options: { timeout: number }) => Promise<void>
      }
    }
  }

  // Raw native observations intentionally bypass application ORM admission during close.
  async function nativeRows(adapter: LifecycleProbe, statement: string): Promise<unknown[]> {
    const driver = adapter.db.$client
    return driver.query ? (await driver.query(statement)).rows : await driver.unsafe!(statement)
  }

  for (const factory of [
    pgliteFactory,
    ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
  ]) {
    describe(`Lifecycle with ${factory.name}`, () => {
      it('gives stop priority over remaining listener startup stages without closing under issued startup', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as LifecycleProbe
        adapter.setId('stop-priority')
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const listen = adapter._listen.bind(adapter)
        let registrations = 0
        adapter._listen = async (event, callback) => {
          registrations++
          const handle = await listen(event, callback)
          if (registrations === 1) {
            entered.resolve()
            await release.promise
          }
          return handle
        }
        const start = adapter.start()
        let stopped: Promise<boolean> | undefined
        try {
          await entered.promise
          stopped = adapter.stop()
          release.resolve()
          expect(await start).toBe(false)
          expect(await stopped).toBe(true)
          expect(registrations).toBe(1)
        } finally {
          release.resolve()
          await start.catch(() => undefined)
          await stopped?.catch(() => undefined)
          await adapter.stop().catch(() => undefined)
          if (adapter.db.$client.close && !adapter.db.$client.closed)
            await adapter.db.$client.close()
          await adapter.db.$client.end?.({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 30_000)

      it('attempts independent unlistens, preserves their error, and discharges listeners on owned close', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as LifecycleProbe
        adapter.setId('listener-cleanup')
        const observer =
          factory.name === 'postgres' ? postgres(instance.connectionUrl, { max: 1 }) : null
        const listen = adapter._listen.bind(adapter)
        const failure = new Error('injected first unlisten failure')
        let allocations = 0
        let unlistens = 0
        adapter._listen = async (event, callback) => {
          const handle = await listen(event, callback)
          const first = allocations++ === 0
          return {
            unlisten: async () => {
              unlistens++
              if (first) throw failure
              await handle.unlisten()
            },
          }
        }
        try {
          await adapter.start()
          await adapter.heartbeat()
          await expect(adapter.stop()).rejects.toBe(failure)
          expect(unlistens).toBe(2)
          if (observer) {
            const sessions =
              await observer`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'`
            expect(sessions[0]!['count']).toBe(0)
          } else {
            expect(adapter.db.$client.closed).toBe(true)
          }
          expect(await adapter.stop()).toBe(true)
          expect(unlistens).toBe(2)
        } finally {
          await adapter.stop().catch(() => undefined)
          if (adapter.db.$client.close && !adapter.db.$client.closed)
            await adapter.db.$client.close()
          await adapter.db.$client.end?.({ timeout: 5 })
          await observer?.end({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 30_000)

      for (const syncPattern of ['pull', 'push'] as const) {
        // Automatic discovery calls the Adapter's public fetch directly (not Client.fetch).
        it(`drains the whole ${syncPattern} discovery chain through public Adapter fetch dispatch`, async () => {
          const instance = await factory.create()
          const adapter = instance.adapter as LifecycleProbe
          const entered = Promise.withResolvers<void>()
          const release = Promise.withResolvers<void>()
          const action = defineAction()({ name: 'background-drain', handler: async () => ({}) })
          const client = new Client({
            id: 'background-drain',
            database: adapter,
            syncPattern,
            recoverJobsOnStart: false,
            actions: { action },
            pullInterval: 5,
            logger: 'silent',
          })
          let calls = 0
          adapter.fetch = async () => {
            calls++
            entered.resolve()
            await release.promise
            return []
          }
          let stopped: Promise<boolean> | undefined
          let timer: ReturnType<typeof setTimeout> | undefined
          try {
            await client.start()
            if (syncPattern === 'push') adapter.emit('job-available', { jobId: 'controlled-hint' })
            await entered.promise
            stopped = client.stop()
            const first = await Promise.race([
              stopped.then(
                () => 'stopped',
                () => 'rejected',
              ),
              new Promise<string>((resolve) => {
                timer = setTimeout(() => resolve('draining'), 100)
              }),
            ])
            expect(first).toBe('draining')
            release.resolve()
            expect(await stopped).toBe(true)
            expect(calls).toBe(1)
          } finally {
            if (timer !== undefined) clearTimeout(timer)
            release.resolve()
            await stopped?.catch(() => undefined)
            await client.stop().catch(() => undefined)
            if (adapter.db.$client.close && !adapter.db.$client.closed)
              await adapter.db.$client.close()
            await adapter.db.$client.end?.({ timeout: 5 })
            await instance.deleteDb()
          }
        }, 30_000)
      }

      it('settles a pending wait immediately while draining its actual terminal-detail read', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as LifecycleProbe
        const client = new Client({
          id: 'wait-detail-drain',
          database: adapter,
          syncPattern: false,
          logger: 'silent',
        })
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const read = client.getJobById.bind(client)
        let waiting: Promise<unknown> | undefined
        let stopped: Promise<boolean> | undefined
        const timers: ReturnType<typeof setTimeout>[] = []
        const sentinel = () =>
          new Promise<string>((resolve) => {
            timers.push(setTimeout(() => resolve('still pending'), 100))
          })
        try {
          await client.start()
          const jobId = await adapter.createJob({
            queue: 'wait-detail',
            groupKey: 'wait',
            input: {},
            timeoutMs: 30_000,
            checksum: 'wait',
            concurrencyLimit: 1,
            concurrencyStepLimit: 1,
          })
          await adapter.cancelJob({ jobId: jobId! })
          client.getJobById = async (id) => {
            entered.resolve()
            await release.promise
            return read(id)
          }
          waiting = client.waitForJob(jobId!)
          await entered.promise
          stopped = client.stop()
          expect(await Promise.race([waiting, sentinel()])).toBeNull()
          expect(await Promise.race([stopped, sentinel()])).toBe('still pending')
          release.resolve()
          expect(await stopped).toBe(true)
          expect(await waiting).toBeNull()
        } finally {
          for (const timer of timers) clearTimeout(timer)
          release.resolve()
          await waiting?.catch(() => undefined)
          await stopped?.catch(() => undefined)
          await client.stop().catch(() => undefined)
          if (adapter.db.$client.close && !adapter.db.$client.closed)
            await adapter.db.$client.close()
          await adapter.db.$client.end?.({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 30_000)

      it('drains admitted Client input work before closing its later database continuation', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as LifecycleProbe
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const action = defineAction()({
          name: 'held-input',
          groups: {
            groupKey: async () => {
              entered.resolve()
              await release.promise
              return 'held'
            },
          },
          handler: async () => ({}),
        })
        const client = new Client({
          id: 'input-drain',
          database: adapter,
          syncPattern: false,
          actions: { held: action },
          logger: 'silent',
        })
        let running: Promise<string> | undefined
        let stopped: Promise<boolean> | undefined
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          running = client.runAction('held', {})
          await entered.promise
          stopped = client.stop()
          const first = await Promise.race([
            stopped.then(
              () => 'stopped',
              () => 'rejected',
            ),
            new Promise<string>((resolve) => {
              timer = setTimeout(() => resolve('draining'), 100)
            }),
          ])
          expect(first).toBe('draining')
          release.resolve()
          expect(await running).toEqual(expect.any(String))
          expect(await stopped).toBe(true)
        } finally {
          if (timer !== undefined) clearTimeout(timer)
          release.resolve()
          await running?.catch(() => undefined)
          await stopped?.catch(() => undefined)
          await client.stop().catch(() => undefined)
          if (adapter.db.$client.close && !adapter.db.$client.closed)
            await adapter.db.$client.close()
          await adapter.db.$client.end?.({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 30_000)

      it('drains a public fetch override without executing its late claimed jobs', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as LifecycleProbe
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        let executions = 0
        const action = defineAction()({
          name: 'late-fetch',
          handler: async () => {
            executions++
            return {}
          },
        })
        const client = new Client({
          id: 'late-fetch-client',
          database: adapter,
          syncPattern: false,
          actions: { late: action },
          logger: 'silent',
        })
        const fetch = adapter.fetch.bind(adapter)
        let fetching: Promise<unknown> | undefined
        let stopped: Promise<boolean> | undefined
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await client.runAction('late', {})
          adapter.fetch = async (options) => {
            const jobs = await fetch(options)
            entered.resolve()
            await release.promise
            return jobs
          }
          fetching = client.fetch({ batchSize: 1 })
          await entered.promise
          stopped = client.stop()
          const first = await Promise.race([
            stopped.then(
              () => 'stopped',
              () => 'rejected',
            ),
            new Promise<string>((resolve) => {
              timer = setTimeout(() => resolve('draining'), 100)
            }),
          ])
          expect(first).toBe('draining')
          release.resolve()
          expect(await fetching).toHaveLength(1)
          expect(await stopped).toBe(true)
          expect(executions).toBe(0)
        } finally {
          if (timer !== undefined) clearTimeout(timer)
          release.resolve()
          await fetching?.catch(() => undefined)
          await stopped?.catch(() => undefined)
          await client.stop().catch(() => undefined)
          if (adapter.db.$client.close && !adapter.db.$client.closed)
            await adapter.db.$client.close()
          await adapter.db.$client.end?.({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 30_000)

      it('drains the actual periodic heartbeat callback before releasing liveness', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as LifecycleProbe
        const client = new Client({
          id: 'heartbeat-drain',
          database: adapter,
          syncPattern: false,
          heartbeatInterval: 5,
          logger: 'silent',
        })
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const heartbeat = adapter.heartbeat.bind(adapter)
        let finished = false
        let timer: ReturnType<typeof setTimeout> | undefined
        let stopped: Promise<boolean> | undefined
        try {
          await client.start()
          adapter.heartbeat = async () => {
            entered.resolve()
            await release.promise
            await heartbeat()
            finished = true
          }
          await entered.promise
          stopped = client.stop()
          const first = await Promise.race([
            stopped.then(
              () => 'stopped',
              () => 'rejected',
            ),
            new Promise<string>((resolve) => {
              timer = setTimeout(() => resolve('draining'), 100)
            }),
          ])
          expect(first).toBe('draining')
          release.resolve()
          expect(await stopped).toBe(true)
          expect(finished).toBe(true)
        } finally {
          if (timer !== undefined) clearTimeout(timer)
          release.resolve()
          await stopped?.catch(() => undefined)
          await client.stop().catch(() => undefined)
          if (adapter.db.$client.close && !adapter.db.$client.closed)
            await adapter.db.$client.close()
          await adapter.db.$client.end?.({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 30_000)

      it('withholds liveness after incomplete drain and omits a late hint without changing mutation success', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as LifecycleProbe
        const client = new Client({
          id: 'incomplete-drain',
          database: adapter,
          syncPattern: false,
          // The drain waits its whole budget: a short one keeps the test fast.
          shutdownTimeout: BUDGET,
          logger: 'silent',
        })
        const reports: unknown[] = []
        client.logger.error = (fields: unknown) => {
          reports.push(fields)
        }
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const notify = adapter._notify.bind(adapter)
        const driver = adapter.db.$client
        const close = driver.close?.bind(driver)
        const end = driver.end?.bind(driver)
        let remaining: number | undefined
        const inspect = async () => {
          const rows = (await nativeRows(
            adapter,
            "SELECT count(*)::int AS count FROM duron.clients WHERE client_id = 'incomplete-drain'",
          )) as { count: number }[]
          remaining = rows[0]!.count
        }
        if (close)
          driver.close = async () => {
            await inspect()
            await close()
          }
        if (end)
          driver.end = async (options) => {
            await inspect()
            await end(options)
          }
        let operation: Promise<unknown> | undefined
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await client.start()
          const jobId = await adapter.createJob({
            queue: 'drain-timeout',
            groupKey: 'drain',
            input: {},
            timeoutMs: 30_000,
            checksum: 'drain',
            concurrencyLimit: 1,
            concurrencyStepLimit: 1,
          })
          adapter._notify = async (event, data) => {
            entered.resolve()
            await release.promise
            await notify(event, data)
          }
          operation = adapter.cancelJob({ jobId: jobId! })
          await entered.promise
          const stopped = await Promise.race([
            client.stop().catch((error: unknown) => error),
            new Promise<string>((resolve) => {
              timer = setTimeout(() => resolve('observer deadline'), 6_000)
            }),
          ])
          expect(stopped).toBeInstanceOf(Error)
          const errors = stopped instanceof AggregateError ? stopped.errors : [stopped]
          expect(errors.some((error) => String(error).includes('admitted-work drain'))).toBe(true)
          expect(remaining).toBe(1)
          release.resolve()
          expect(await operation).toBe(true)
          expect(reports).toHaveLength(1)
          expect(reports[0]).toMatchObject({
            stage: 'lifecycle cutoff',
            mutationResult: 'unchanged',
            delivery: 'unconfirmed',
            jobId,
          })
          await expect(client.stop()).rejects.toThrow('withheld')
        } finally {
          if (timer !== undefined) clearTimeout(timer)
          release.resolve()
          await operation?.catch(() => undefined)
          if (close) driver.close = close
          if (end) driver.end = end
          await client.stop().catch(() => undefined)
          if (close && !driver.closed) await close()
          await end?.({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 30_000)

      for (const kind of ['action', 'step'] as const) {
        it(`drains the actual ${kind} callback after cancellation wins its observer race`, async () => {
          const instance = await factory.create()
          const adapter = instance.adapter as LifecycleProbe
          const entered = Promise.withResolvers<void>()
          const release = Promise.withResolvers<void>()
          let finished = false
          let timer: ReturnType<typeof setTimeout> | undefined
          const run = async () => {
            entered.resolve()
            await release.promise
            finished = true
            return { done: true }
          }
          const action = defineAction()({
            name: `held-${kind}`,
            handler: async (ctx) => {
              return kind === 'step' ? ctx.step('held-step', run) : run()
            },
          })
          const client = new Client({
            id: 'handler-drain',
            database: adapter,
            syncPattern: false,
            actions: { held: action },
            logger: 'silent',
          })
          let stopped: Promise<boolean> | undefined
          try {
            await client.runAction('held', {})
            await client.fetch({ batchSize: 1 })
            await entered.promise
            stopped = client.stop()
            const first = await Promise.race([
              stopped.then(
                () => 'stopped',
                () => 'rejected',
              ),
              new Promise<string>((resolve) => {
                timer = setTimeout(() => resolve('draining'), 100)
              }),
            ])
            expect(first).toBe('draining')
            release.resolve()
            expect(await stopped).toBe(true)
            expect(finished).toBe(true)
          } finally {
            if (timer !== undefined) clearTimeout(timer)
            release.resolve()
            await stopped?.catch(() => undefined)
            await client.stop().catch(() => undefined)
            await adapter.stop().catch(() => undefined)
            if (adapter.db.$client.close && !adapter.db.$client.closed)
              await adapter.db.$client.close()
            await adapter.db.$client.end?.({ timeout: 5 })
            await instance.deleteDb()
          }
        }, 30_000)
      }

      it('drains an admitted mutation through its notification before Client closes the adapter', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as LifecycleProbe
        const client = new Client({
          id: 'notification-drain',
          database: adapter,
          syncPattern: false,
        })
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const notify = adapter._notify.bind(adapter)
        let finished = false
        let timer: ReturnType<typeof setTimeout> | undefined
        let operation: Promise<unknown> | undefined
        try {
          await client.start()
          const jobId = await adapter.createJob({
            queue: 'drain-test',
            groupKey: 'drain',
            input: {},
            timeoutMs: 30_000,
            checksum: 'drain',
            concurrencyLimit: 1,
            concurrencyStepLimit: 1,
          })
          expect(jobId).not.toBeNull()
          adapter._notify = async (event, data) => {
            entered.resolve()
            await release.promise
            await notify(event, data)
            finished = true
          }
          operation = adapter.cancelJob({ jobId: jobId! })
          await entered.promise
          const stopped = client.stop()
          const first = await Promise.race([
            stopped.then(() => 'stopped'),
            new Promise<string>((resolve) => {
              timer = setTimeout(() => resolve('draining'), 100)
            }),
          ])
          expect(first).toBe('draining')
          release.resolve()
          expect(await operation).toBe(true)
          expect(await stopped).toBe(true)
          expect(finished).toBe(true)
        } finally {
          if (timer !== undefined) clearTimeout(timer)
          release.resolve()
          await operation?.catch(() => undefined)
          await client.stop().catch(() => undefined)
          await adapter.stop().catch(() => undefined)
          if (adapter.db.$client.close && !adapter.db.$client.closed)
            await adapter.db.$client.close()
          await adapter.db.$client.end?.({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 30_000)

      it('requires a successful native initial heartbeat before Client startup can succeed', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as LifecycleProbe
        const client = new Client({
          id: 'client-native-heartbeat',
          database: adapter,
          syncPattern: false,
        })
        const observer =
          factory.name === 'postgres' ? postgres(instance.connectionUrl, { max: 1 }) : null
        try {
          await adapter.start()
          // Seeded native fault: heartbeat SQL must propagate its real rejection.
          await adapter.db.execute(sql`
          CREATE FUNCTION duron.reject_heartbeat() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'injected heartbeat failure' USING ERRCODE = '42501'; END
          $$
        `)
          await adapter.db.execute(sql`
          CREATE TRIGGER reject_heartbeat BEFORE INSERT OR UPDATE ON duron.clients
          FOR EACH ROW EXECUTE FUNCTION duron.reject_heartbeat()
        `)
          await expect(client.start()).rejects.toThrow('Failed query')
          if (observer) {
            const sessions = await observer`
            SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
          `
            expect(sessions[0]!['count']).toBe(0)
          } else {
            expect(adapter.db.$client.closed).toBe(true)
          }
          expect(await client.stop()).toBe(true)
        } finally {
          await client.stop().catch(() => undefined)
          await adapter.stop().catch(() => undefined)
          if (adapter.db.$client.close && !adapter.db.$client.closed)
            await adapter.db.$client.close()
          await adapter.db.$client.end?.({ timeout: 5 })
          await observer?.end({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 30_000)

      it('cleans up failed Client startup while stop reports cleanup rather than the startup error', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as LifecycleProbe
        const client = new Client({
          id: 'client-failed-start',
          database: adapter,
          syncPattern: false,
        })
        const observer =
          factory.name === 'postgres' ? postgres(instance.connectionUrl, { max: 1 }) : null
        const failure = new Error('injected initial heartbeat failure')
        adapter.heartbeat = async () => {
          throw failure
        }
        try {
          await expect(client.start()).rejects.toBe(failure)
          if (observer) {
            const sessions = await observer`
            SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
          `
            expect(sessions[0]!['count']).toBe(0)
          } else {
            expect(adapter.db.$client.closed).toBe(true)
          }
          expect(await client.stop()).toBe(true)
          expect(await client.start()).toBe(false)
        } finally {
          await client.stop().catch(() => undefined)
          await adapter.stop().catch(() => undefined)
          if (adapter.db.$client.close && !adapter.db.$client.closed)
            await adapter.db.$client.close()
          await adapter.db.$client.end?.({ timeout: 5 })
          await observer?.end({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 30_000)

      it('reserves owned close after database cleanup times out and records late cleanup completion', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as LifecycleProbe
        adapter.setId('held-cleanup')
        // The phase waits its whole budget: a short one keeps the test fast.
        lifecycleFor(adapter).shutdownTimeout = BUDGET
        const cleanup = adapter._stop.bind(adapter)
        const release = Promise.withResolvers<void>()
        let attempts = 0
        let deadlineTimer: ReturnType<typeof setTimeout> | undefined
        adapter._stop = async () => {
          attempts++
          await cleanup()
          await release.promise
        }
        try {
          await adapter.start()
          const result = await Promise.race([
            adapter.stop().catch((error: unknown) => error),
            new Promise<string>((resolve) => {
              deadlineTimer = setTimeout(() => resolve('observer deadline'), 6_000)
            }),
          ])
          expect(result).toBeInstanceOf(Error)
          expect(String(result)).toContain('database cleanup')
          if (factory.name === 'pglite') expect(adapter.db.$client.closed).toBe(true)
          release.resolve()
          expect(await adapter.stop()).toBe(true)
          expect(attempts).toBe(1)
        } finally {
          if (deadlineTimer !== undefined) clearTimeout(deadlineTimer)
          release.resolve()
          await adapter.stop().catch(() => undefined)
          if (adapter.db.$client.close && !adapter.db.$client.closed)
            await adapter.db.$client.close()
          await adapter.db.$client.end?.({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 30_000)

      it('bounds owned close and joins its pending operation on a later stop', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as LifecycleProbe
        adapter.setId('held-close')
        // The phase waits its whole budget: a short one keeps the test fast.
        lifecycleFor(adapter).shutdownTimeout = BUDGET
        const driver = adapter.db.$client
        const close = driver.close?.bind(driver)
        const end = driver.end?.bind(driver)
        const release = Promise.withResolvers<void>()
        let attempts = 0
        let deadlineTimer: ReturnType<typeof setTimeout> | undefined
        const heldClose = async () => {
          attempts++
          await release.promise
          if (close) await close()
          else await end!({ timeout: 5 })
        }
        if (close) driver.close = heldClose
        if (end) driver.end = heldClose
        try {
          await adapter.start()
          const result = await Promise.race([
            adapter.stop().catch((error: unknown) => error),
            new Promise<string>((resolve) => {
              deadlineTimer = setTimeout(() => resolve('observer deadline'), 6_000)
            }),
          ])
          expect(result).toBeInstanceOf(Error)
          expect(String(result)).toContain('owned close')
          const retry = adapter.stop()
          release.resolve()
          expect(await retry).toBe(true)
          expect(attempts).toBe(1)
          expect(await adapter.stop()).toBe(true)
        } finally {
          if (deadlineTimer !== undefined) clearTimeout(deadlineTimer)
          release.resolve()
          if (close) driver.close = close
          if (end) driver.end = end
          await adapter.stop().catch(() => undefined)
          if (close && !driver.closed) await close()
          await end?.({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 30_000)

      it('reports a liveness cleanup error, still closes, and never retries SQL on closed resources', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as LifecycleProbe
        adapter.setId('failed-release')
        const observer =
          factory.name === 'postgres' ? postgres(instance.connectionUrl, { max: 1 }) : null
        try {
          await adapter.start()
          await adapter.heartbeat()
          // Seeded native fault: an actual server error, not ACL revocation.
          await adapter.db.execute(sql`
          CREATE FUNCTION duron.reject_release() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'injected liveness delete failure' USING ERRCODE = '42501'; END
          $$
        `)
          await adapter.db.execute(sql`
          CREATE TRIGGER reject_release BEFORE DELETE ON duron.clients
          FOR EACH ROW EXECUTE FUNCTION duron.reject_release()
        `)
          const result = await adapter.stop().catch((error: unknown) => error)
          expect(result).toBeInstanceOf(Error)
          if (observer) {
            const sessions = await observer`
            SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
          `
            expect(sessions[0]!['count']).toBe(0)
            const clients = await observer`SELECT client_id FROM duron.clients`
            expect(clients.map((row) => row['client_id'])).toEqual(['failed-release'])
          } else {
            expect(adapter.db.$client.closed).toBe(true)
          }
          await expect(adapter.stop()).rejects.toBe(result)
        } finally {
          await adapter.stop().catch(() => undefined)
          if (adapter.db.$client.close && !adapter.db.$client.closed)
            await adapter.db.$client.close()
          await adapter.db.$client.end?.({ timeout: 5 })
          await observer?.end({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 30_000)

      it('deletes liveness while SQL is usable before owned close', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as LifecycleProbe
        adapter.setId('healthy-release')
        let remaining: number | undefined
        const inspect = async () => {
          const rows = (await nativeRows(
            adapter,
            "SELECT count(*)::int AS count FROM duron.clients WHERE client_id = 'healthy-release'",
          )) as { count: number }[]
          remaining = rows[0]!.count
        }
        const driver = adapter.db.$client
        const close = driver.close?.bind(driver)
        const end = driver.end?.bind(driver)
        if (close)
          driver.close = async () => {
            await inspect()
            await close()
          }
        if (end)
          driver.end = async (options) => {
            await inspect()
            await end(options)
          }
        try {
          await adapter.start()
          await adapter.heartbeat()
          await inspect()
          expect(remaining).toBe(1)
          expect(await adapter.stop()).toBe(true)
          expect(remaining).toBe(0)
        } finally {
          if (close) driver.close = close
          if (end) driver.end = end
          await adapter.stop().catch(() => undefined)
          if (close && !driver.closed) await close()
          await end?.({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 30_000)

      it('rejects ordinary reads and writes after stop without dispatching adapter work', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as LifecycleProbe
        adapter.setId('closed-admission')
        let dispatched = 0
        adapter._getJobs = async () => {
          dispatched++
          return { jobs: [], total: 0, page: 1, pageSize: 10 }
        }
        adapter._heartbeat = async () => {
          dispatched++
        }
        try {
          expect(await adapter.stop()).toBe(true)
          await expect(adapter.getJobs()).rejects.toThrow('not accepting work')
          await expect(adapter.heartbeat()).rejects.toThrow('not accepting work')
          expect(dispatched).toBe(0)
          expect(await adapter.start()).toBe(false)
        } finally {
          await adapter.stop()
          await instance.deleteDb()
        }
      }, 30_000)

      it('bounds startup settlement, closes owned resources and observes late startup without success', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as LifecycleProbe
        adapter.setId('held-start')
        // The phase waits its whole budget: a short one keeps the test fast.
        lifecycleFor(adapter).shutdownTimeout = BUDGET
        const observer =
          factory.name === 'postgres' ? postgres(instance.connectionUrl, { max: 1 }) : null
        let deadlineTimer: ReturnType<typeof setTimeout> | undefined
        const originalStart = adapter._start.bind(adapter)
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        adapter._start = async () => {
          await originalStart()
          entered.resolve()
          await release.promise
        }
        const startResult = adapter.start().then(
          (value) => ({ value, error: undefined }),
          (error: unknown) => ({ value: undefined, error }),
        )
        try {
          await entered.promise
          const before = performance.now()
          const stopResult = adapter.stop().catch((error: unknown) => error)
          const result = await Promise.race([
            stopResult,
            new Promise<string>((resolve) => {
              deadlineTimer = setTimeout(() => resolve('observer deadline'), 6_000)
            }),
          ])
          expect(result).toBeInstanceOf(Error)
          expect(String(result)).toContain('startup settlement')
          expect(performance.now() - before).toBeLessThan(6_000)
          if (observer) {
            const rows = await observer`
            SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
          `
            expect(rows[0]!['count']).toBe(0)
          } else {
            expect(adapter.db.$client.closed).toBe(true)
          }
          release.resolve()
          expect((await startResult).error).toBe(result)
          expect(await adapter.start()).toBe(false)
          expect(await adapter.stop()).toBe(true)
        } finally {
          if (deadlineTimer !== undefined) clearTimeout(deadlineTimer)
          release.resolve()
          await startResult
          await adapter.stop().catch(() => undefined)
          if (adapter.db.$client.close && !adapter.db.$client.closed)
            await adapter.db.$client.close()
          await adapter.db.$client.end?.({ timeout: 5 })
          await observer?.end({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 30_000)

      it('automatically releases owned resources after startup fails and never retries startup', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as LifecycleProbe
        adapter.setId('failed-start')
        const observer =
          factory.name === 'postgres' ? postgres(instance.connectionUrl, { max: 1 }) : null
        const originalStart = adapter._start.bind(adapter)
        const failure = new Error('injected after actual startup allocation')
        let attempts = 0
        adapter._start = async () => {
          attempts++
          await originalStart()
          throw failure
        }
        try {
          await expect(adapter.start()).rejects.toBe(failure)
          if (observer) {
            const rows = await observer`
            SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
          `
            expect(rows[0]!['count']).toBe(0)
          } else {
            expect(adapter.db.$client.closed).toBe(true)
          }
          expect(await adapter.start()).toBe(false)
          expect(attempts).toBe(1)
          expect(await adapter.stop()).toBe(true)
        } finally {
          // Emergency release is separate from assertions about automatic cleanup.
          await adapter.stop().catch(() => undefined)
          if (adapter.db.$client.close && !adapter.db.$client.closed)
            await adapter.db.$client.close()
          await adapter.db.$client.end?.({ timeout: 5 })
          await observer?.end({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 30_000)
    })
  }

  describe('driverEndTimeout', () => {
    it('forces the owned close inside its budget, at most 5 seconds', () => {
      const lifecycle = lifecycleFor({})
      // seconds for postgres.js end(): 80% of shutdownTimeout, capped at 5 s
      for (const [timeout, seconds] of [
        [5_000, 4],
        [300, 0.24],
        [10_000, 5],
        [60_000, 5],
      ] as const) {
        lifecycle.shutdownTimeout = timeout
        expect(driverEndTimeout(lifecycle)).toBeCloseTo(seconds, 10)
      }
    })
  })

  describe('StopGateError', () => {
    it('keeps the gate messages and is recognized by type, also as a cause', async () => {
      const lifecycle = lifecycleFor({})
      lifecycle.quiesce()
      const refused = await lifecycle.run(async () => undefined).catch((error: unknown) => error)
      expect(refused).toBeInstanceOf(StopGateError)
      expect(String(refused)).toBe('Error: Lifecycle is not accepting work')
      expect(isStopFailure(refused)).toBe(true)
      expect(isStopFailure(new Error('wrapped', { cause: refused }))).toBe(true)
      expect(new StopGateError('drained').message).toBe('Lifecycle ordinary work has drained')
      expect(new StopGateError('sql unavailable').message).toBe(
        'Lifecycle SQL resources are unavailable',
      )
      expect(new StopGateError('adapter not accepting').message).toBe(
        'Adapter is not accepting work',
      )
      expect(isStopFailure(new Error('another failure'))).toBe(false)
    })

    it('is recognized across two loaded copies of duron, and keeps a plain error shape', () => {
      // A StopGateError of another module instance: another error with the shared brand.
      const foreign = Object.defineProperty(
        new Error('Lifecycle is not accepting work'),
        Symbol.for('duron.stopGate'),
        { value: true },
      )
      expect(foreign).toBeInstanceOf(StopGateError)
      expect(isStopFailure(foreign)).toBe(true)
      expect(isStopFailure(new Error('wrapped', { cause: foreign }))).toBe(true)
      const local = new StopGateError('drained')
      expect(local).toBeInstanceOf(StopGateError)
      expect(local.gate).toBe('drained')
      // The brand and the gate are not own enumerable fields of a serialized (logged) error.
      expect(Object.keys(local)).toEqual([])
      expect(new Error('Lifecycle is not accepting work')).not.toBeInstanceOf(StopGateError)
    })

    it('logs as a plain Error, as before the stop-gate brand', () => {
      const error = new StopGateError('adapter not accepting')
      expect(Object.getPrototypeOf(error)).toBe(Error.prototype)
      expect(error.name).toBe('Error')
      // The first stack frame is the caller, not the StopGateError constructor.
      expect(error.stack?.split('\n')[1]).toContain('lifecycle.test.ts')
      const logged = pino.stdSerializers.err(error)
      expect(logged.type).toBe('Error')
      expect(logged.message).toBe('Adapter is not accepting work')
      expect(Object.keys(logged)).toEqual(['type', 'message', 'stack'])
    })
  })
}

// ============================================================================
// lifecycle-background
// ============================================================================
{
  type BackgroundProbe = Adapter & {
    _close: () => Promise<void>
    _acquirePruneLock: () => Promise<boolean>
    db: {
      $client: {
        closed?: boolean
        close?: () => Promise<void>
        end?: (options: { timeout: number }) => Promise<void>
      }
    }
  }

  for (const factory of [
    pgliteFactory,
    ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
  ]) {
    describe(`Lifecycle background work with ${factory.name}`, () => {
      it('logs periodic heartbeat failure, retries at normal cadence, and does not poison stop', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as BackgroundProbe
        const heartbeat = adapter.heartbeat.bind(adapter)
        const failure = new Error('injected periodic heartbeat failure')
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const calls: number[] = []
        const reports: Array<{ fields: unknown; message: unknown }> = []
        const client = new Client({
          id: 'periodic-error',
          database: adapter,
          syncPattern: false,
          heartbeatInterval: 30,
          logger: 'silent',
        })
        client.logger.error = (fields: unknown, message?: unknown) => {
          reports.push({ fields, message })
        }
        adapter.heartbeat = async () => {
          calls.push(performance.now())
          if (calls.length === 2) throw failure
          if (calls.length === 3) {
            entered.resolve()
            await release.promise
          }
          await heartbeat()
        }
        try {
          expect(await client.start()).toBe(true)
          await entered.promise
          expect(reports).toEqual([
            {
              fields: { error: failure },
              message: '[Duron] Periodic heartbeat failed',
            },
          ])
          expect(calls[2]! - calls[1]!).toBeGreaterThanOrEqual(25)
          expect(await client.start()).toBe(true)
          const stopped = client.stop()
          release.resolve()
          expect(await stopped).toBe(true)
          expect(calls).toHaveLength(3)
        } finally {
          release.resolve()
          await client.stop().catch(() => undefined)
          const driver = adapter.db.$client
          if (driver.close && !driver.closed) await driver.close()
          await driver.end?.({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 30_000)

      for (const [name, target] of [
        ['initial', 1],
        ['periodic', 2],
      ] as const) {
        it(`drains the actual ${name} prune callback and stops its timer immediately`, async () => {
          const instance = await factory.create({
            pruneArchive: { olderThan: '1d', intervalMs: 20 },
          })
          const adapter = instance.adapter as BackgroundProbe
          adapter.setId(`prune-${name}`)
          const acquire = adapter._acquirePruneLock.bind(adapter)
          const close = adapter._close.bind(adapter)
          const entered = Promise.withResolvers<void>()
          const release = Promise.withResolvers<void>()
          let lockCalls = 0
          let closeCalls = 0
          let timer: ReturnType<typeof setTimeout> | undefined
          let stopped: Promise<boolean> | undefined
          // A labelled callback hold AFTER the native lock query settled. This does
          // not claim new prune-lock correctness or cancel an already-issued query.
          adapter._acquirePruneLock = async () => {
            const result = await acquire()
            if (++lockCalls === target) {
              entered.resolve()
              await release.promise
            }
            return result
          }
          adapter._close = async () => {
            closeCalls++
            await close()
          }
          try {
            await adapter.start()
            await entered.promise
            stopped = adapter.stop()
            const state = await Promise.race([
              stopped.then(
                () => 'stopped',
                () => 'rejected',
              ),
              new Promise<string>((resolve) => {
                timer = setTimeout(() => resolve('draining'), 100)
              }),
            ])
            expect(state).toBe('draining')
            expect(closeCalls).toBe(0)
            expect(lockCalls).toBe(target)
            release.resolve()
            expect(await stopped).toBe(true)
            expect(closeCalls).toBe(1)
            expect(lockCalls).toBe(target)
          } finally {
            if (timer !== undefined) clearTimeout(timer)
            release.resolve()
            await stopped?.catch(() => undefined)
            adapter._acquirePruneLock = acquire
            adapter._close = close
            await adapter.stop().catch(() => undefined)
            const driver = adapter.db.$client
            if (driver.close && !driver.closed) await driver.close()
            await driver.end?.({ timeout: 5 })
            await instance.deleteDb()
          }
        }, 30_000)
      }
    })
  }
}

// ============================================================================
// lifecycle-budgets
// ============================================================================
{
  type BudgetProbe = Adapter & {
    _start: () => Promise<void>
    _stop: () => Promise<void>
    _close: () => Promise<void>
    _getJobs: (options: GetJobsOptions) => Promise<GetJobsResult>
    _listen: (
      event: string,
      callback: (payload: string) => void,
    ) => Promise<{
      unlisten: () => void | Promise<void>
    }>
    db: {
      $client: {
        closed?: boolean
        close?: () => Promise<void>
        end?: (options: { timeout: number }) => Promise<void>
      }
    }
  }

  const BUDGET = 300

  for (const factory of [
    pgliteFactory,
    ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
  ]) {
    describe(`Shared lifecycle budgets with ${factory.name}`, () => {
      it('shares four phase-wide budgets across Client and Adapter and reserves every later phase', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as BudgetProbe
        const client = new Client({
          id: 'four-budgets',
          database: adapter,
          syncPattern: false,
          // Each of the four phases waits its whole budget: a short one keeps the test fast.
          shutdownTimeout: BUDGET,
          logger: 'silent',
        })
        const observer =
          factory.name === 'postgres' ? postgres(instance.connectionUrl, { max: 1 }) : null
        const startupEntered = Promise.withResolvers<void>()
        const ordinaryEntered = Promise.withResolvers<void>()
        const startupRelease = Promise.withResolvers<void>()
        const ordinaryRelease = Promise.withResolvers<void>()
        const cleanupRelease = Promise.withResolvers<void>()
        const closeRelease = Promise.withResolvers<void>()
        const start = adapter._start.bind(adapter)
        const stop = adapter._stop.bind(adapter)
        const close = adapter._close.bind(adapter)
        const getJobs = adapter._getJobs.bind(adapter)
        const listen = adapter._listen.bind(adapter)
        let starts = 0
        let cleanups = 0
        let closes = 0
        let unlistens = 0
        let firstListener = true
        let timer: ReturnType<typeof setTimeout> | undefined
        let operation: Promise<GetJobsResult> | undefined
        adapter._start = async () => {
          starts++
          await start()
          startupEntered.resolve()
          await startupRelease.promise
        }
        adapter._getJobs = async (options) => {
          const result = await getJobs(options)
          ordinaryEntered.resolve()
          await ordinaryRelease.promise
          return result
        }
        adapter._listen = async (event, callback) => {
          const handle = await listen(event, callback)
          const held = firstListener
          firstListener = false
          return {
            unlisten: async () => {
              unlistens++
              await handle.unlisten()
              if (held) await cleanupRelease.promise
            },
          }
        }
        adapter._stop = async () => {
          cleanups++
          await stop()
        }
        adapter._close = async () => {
          closes++
          await close()
          await closeRelease.promise
        }
        const started = client.start()
        void started.catch(() => undefined)
        try {
          await startupEntered.promise
          operation = adapter.getJobs({})
          await ordinaryEntered.promise
          const first = client.stop().catch((error: unknown) => error)
          const concurrent = client.stop().catch((error: unknown) => error)
          const nested = adapter.stop().catch((error: unknown) => error)
          const result = await Promise.race([
            first,
            new Promise<string>((resolve) => {
              timer = setTimeout(() => resolve('observer deadline'), 4 * BUDGET + 3_000)
            }),
          ])
          // An observation threshold in this controlled test, not a wall-clock SLA.
          expect(result).toBeInstanceOf(AggregateError)
          expect(await concurrent).toBe(result)
          expect(await nested).toBe(result)
          const failures = (result as AggregateError).errors
          for (const phase of [
            'startup settlement',
            'admitted-work drain',
            'database cleanup',
            'owned close',
          ]) {
            expect(
              failures.some((error) =>
                String(error).includes(`${phase} exceeded the shutdown timeout (${BUDGET} ms)`),
              ),
            ).toBe(true)
          }
          const withheld = failures.find((error) =>
            String(error).includes('Liveness release withheld'),
          )
          expect(withheld).toBeInstanceOf(Error)
          expect(starts).toBe(1)
          expect(cleanups).toBe(1)
          expect(unlistens).toBe(2)
          expect(closes).toBe(1)
          if (observer) {
            const sessions = await observer`
            SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
          `
            expect(sessions[0]!['count']).toBe(0)
          } else expect(adapter.db.$client.closed).toBe(true)

          startupRelease.resolve()
          ordinaryRelease.resolve()
          cleanupRelease.resolve()
          closeRelease.resolve()
          await expect(started).rejects.toBe(result)
          await operation
          // Late positive completion does not repair a deliberately withheld row release
          // after SQL has closed, and does not repeat successful resource work.
          await expect(client.stop()).rejects.toBe(withheld)
          expect(cleanups).toBe(1)
          expect(unlistens).toBe(2)
          expect(closes).toBe(1)
        } finally {
          if (timer !== undefined) clearTimeout(timer)
          startupRelease.resolve()
          ordinaryRelease.resolve()
          cleanupRelease.resolve()
          closeRelease.resolve()
          await started.catch(() => undefined)
          await operation?.catch(() => undefined)
          await client.stop().catch(() => undefined)
          const driver = adapter.db.$client
          if (driver.close && !driver.closed) await driver.close()
          await driver.end?.({ timeout: 5 })
          await observer?.end({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 15_000)
    })
  }
}

// ============================================================================
// lifecycle-close-retry
// ============================================================================
{
  type Row = Record<string, unknown>
  type CloseProbe = Adapter & {
    _stop: () => Promise<void>
    _close: () => Promise<void>
    db: {
      $client: {
        query?: (text: string) => Promise<{ rows: Row[] }>
        unsafe?: (text: string) => PromiseLike<Row[]>
        closed?: boolean
        close?: () => Promise<void>
        end?: (options: { timeout: number }) => Promise<void>
      }
    }
  }

  for (const factory of [
    pgliteFactory,
    ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
  ]) {
    describe(`Pending close retry with ${factory.name}`, () => {
      it('does not restart database cleanup while owned close is pending, but retries after a before-release failure', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as CloseProbe
        const client = new Client({
          id: 'pending-close',
          database: adapter,
          syncPattern: false,
          // Owned close waits its whole budget: a short one keeps the test fast.
          shutdownTimeout: 300,
          logger: 'silent',
        })
        const cleanup = adapter._stop.bind(adapter)
        const close = adapter._close.bind(adapter)
        const cleanupFailure = new Error('injected first cleanup failure')
        const closeFailure = new Error('injected close failure before native release')
        const release = Promise.withResolvers<void>()
        const driver = adapter.db.$client
        const nativeCount = async () => {
          const statement =
            "SELECT count(*)::int AS count FROM duron.clients WHERE client_id = 'pending-close'"
          const rows = driver.query
            ? (await driver.query(statement)).rows
            : await driver.unsafe!(statement)
          return rows[0]?.['count']
        }
        let cleanupCalls = 0
        let closeCalls = 0
        let beforeActualClose: unknown
        let second: Promise<unknown> | undefined
        let timer: ReturnType<typeof setTimeout> | undefined
        adapter._stop = async () => {
          if (++cleanupCalls === 1) throw cleanupFailure
          await cleanup()
        }
        adapter._close = async () => {
          if (++closeCalls === 1) {
            await release.promise
            throw closeFailure
          }
          beforeActualClose = await nativeCount()
          await close()
        }
        try {
          await client.start()
          const first = await client.stop().catch((error: unknown) => error)
          expect(first).toBeInstanceOf(AggregateError)
          expect((first as AggregateError).errors).toContain(cleanupFailure)
          expect(
            (first as AggregateError).errors.some((error) =>
              String(error).includes('owned close exceeded'),
            ),
          ).toBe(true)
          second = client.stop().catch((error: unknown) => error)
          const state = await Promise.race([
            second.then(() => 'settled'),
            new Promise<string>((resolve) => {
              timer = setTimeout(() => resolve('pending'), 100)
            }),
          ])
          expect(state).toBe('pending')
          // The labelled close hold has not released the engine. No cleanup SQL may
          // restart merely because another stop entered its database-cleanup phase.
          expect(await nativeCount()).toBe(1)
          expect(cleanupCalls).toBe(1)
          expect(closeCalls).toBe(1)
          release.resolve()
          const retryFailure = await second
          expect(retryFailure).toBeInstanceOf(AggregateError)
          expect((retryFailure as AggregateError).errors).toEqual([cleanupFailure, closeFailure])
          expect(await client.stop()).toBe(true)
          expect(cleanupCalls).toBe(2)
          expect(closeCalls).toBe(2)
          expect(beforeActualClose).toBe(0)
          expect(await client.start()).toBe(false)
        } finally {
          if (timer !== undefined) clearTimeout(timer)
          release.resolve()
          await second?.catch(() => undefined)
          adapter._stop = cleanup
          adapter._close = close
          await client.stop().catch(() => undefined)
          if (driver.close && !driver.closed) await driver.close()
          await driver.end?.({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 30_000)
    })
  }
}

// ============================================================================
// lifecycle-errors
// ============================================================================
{
  type ErrorProbe = Adapter & {
    _start: () => Promise<void>
    _stop: () => Promise<void>
    _close: () => Promise<void>
    db: {
      execute: (query: SQL) => Promise<unknown>
      $client: {
        closed?: boolean
        close?: () => Promise<void>
        end?: (options: { timeout: number }) => Promise<void>
      }
    }
  }

  for (const factory of [
    pgliteFactory,
    ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
  ]) {
    describe(`Lifecycle errors with ${factory.name}`, () => {
      it('reports a quiesce hook failure in the stop attempt that observed it, not in later ones', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter
        adapter.setId('quiesce-failure')
        try {
          expect(await adapter.start()).toBe(true)
          lifecycleFor(adapter).onQuiesce(() =>
            Promise.reject(new Error('injected quiesce failure')),
          )
          await expect(adapter.stop()).rejects.toThrow('injected quiesce failure')
          // The failure was reported once; a repeated stop has nothing left to report.
          expect(await adapter.stop()).toBe(true)
        } finally {
          await adapter.stop().catch(() => undefined)
          await instance.deleteDb()
        }
      }, 20_000)

      it('does not suppress an expected-relation absence after successful initialization', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as ErrorProbe
        const client = new Client({
          id: 'missing-after-start',
          database: adapter,
          syncPattern: false,
          logger: 'silent',
        })
        const observer =
          factory.name === 'postgres' ? postgres(instance.connectionUrl, { max: 1 }) : null
        try {
          await client.start()
          // Native fault confined to this test's owned database/engine.
          await adapter.db.execute(sql`DROP TABLE duron.clients`)
          const failure = await client.stop().catch((error: unknown) => error)
          expect(failure).toBeInstanceOf(Error)
          expect((failure as Error).cause).toMatchObject({ code: '42P01' })
          await expect(client.stop()).rejects.toBe(failure)
          if (observer) {
            const sessions = await observer`
            SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
          `
            expect(sessions[0]!['count']).toBe(0)
          } else expect(adapter.db.$client.closed).toBe(true)
        } finally {
          await client.stop().catch(() => undefined)
          const driver = adapter.db.$client
          if (driver.close && !driver.closed) await driver.close()
          await driver.end?.({ timeout: 5 })
          await observer?.end({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 30_000)

      for (const mode of ['stop', 'start-one', 'start-many', 'start-aggregate'] as const) {
        it(`preserves original errors with indexed phase context for ${mode}`, async () => {
          const instance = await factory.create()
          const adapter = instance.adapter as ErrorProbe
          const client = new Client({
            id: `phase-${mode}`,
            database: adapter,
            syncPattern: false,
            logger: 'silent',
          })
          const cleanup = adapter._stop.bind(adapter)
          const close = adapter._close.bind(adapter)
          const startupFailure = new Error('injected initial heartbeat')
          const cleanupFailure =
            mode === 'start-aggregate'
              ? new AggregateError(
                  [new Error('nested original error')],
                  'injected cleanup aggregate',
                )
              : new Error('injected cleanup')
          const closeFails = mode === 'stop' || mode === 'start-many'
          const closeFailure = new Error('injected after owned close')
          try {
            if (mode === 'stop') await client.start()
            else
              adapter.heartbeat = async () => {
                throw startupFailure
              }
            adapter._stop = async () => {
              throw cleanupFailure
            }
            adapter._close = async () => {
              await close()
              if (closeFails) throw closeFailure
            }
            const result = await (mode === 'stop' ? client.stop() : client.start()).catch(
              (error: unknown) => error,
            )
            expect(result).toBeInstanceOf(AggregateError)
            const errors =
              mode === 'stop'
                ? [cleanupFailure, closeFailure]
                : closeFails
                  ? [startupFailure, cleanupFailure, closeFailure]
                  : [startupFailure, cleanupFailure]
            expect((result as AggregateError).errors).toEqual(errors)
            const firstCleanup = mode === 'stop' ? 0 : 1
            if (mode !== 'stop') expect(String(result)).toContain('[0] startup')
            expect(String(result)).toContain(
              `[${firstCleanup}] database cleanup (adapter database cleanup)`,
            )
            if (closeFails) {
              expect(String(result)).toContain(
                `[${firstCleanup + 1}] owned close (adapter owned resources)`,
              )
            }
            adapter._stop = cleanup
            adapter._close = close
            // The stop caller never receives the historical startup failure.
            await expect(client.stop()).rejects.toBe(cleanupFailure)
          } finally {
            adapter._stop = cleanup
            adapter._close = close
            await client.stop().catch(() => undefined)
            const driver = adapter.db.$client
            if (driver.close && !driver.closed) await driver.close()
            await driver.end?.({ timeout: 5 })
            await instance.deleteDb()
          }
        }, 30_000)
      }

      for (const attemptStart of [false, true]) {
        it(`closes an adapter without an ID after ${attemptStart ? 'failed startup' : 'construction'}`, async () => {
          const instance = await factory.create()
          const adapter = instance.adapter as ErrorProbe
          const observer =
            factory.name === 'postgres' ? postgres(instance.connectionUrl, { max: 1 }) : null
          try {
            if (attemptStart) {
              const failure = await adapter.start().catch((error: unknown) => error)
              expect(failure).toBeInstanceOf(Error)
              expect(failure).not.toBeInstanceOf(AggregateError)
              expect((failure as Error).message).toBe('Adapter ID is not set')
            }
            expect(await adapter.stop()).toBe(true)
            expect(await adapter.stop()).toBe(true)
            expect(await adapter.start()).toBe(false)
            if (observer) {
              const sessions = await observer`
              SELECT count(*)::int AS count FROM pg_stat_activity
              WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
            `
              expect(sessions[0]!['count']).toBe(0)
            } else expect(adapter.db.$client.closed).toBe(true)
          } finally {
            await adapter.stop().catch(() => undefined)
            const driver = adapter.db.$client
            if (driver.close && !driver.closed) await driver.close()
            await driver.end?.({ timeout: 5 })
            await observer?.end({ timeout: 5 })
            await instance.deleteDb()
          }
        }, 30_000)
      }
    })
  }
}

// ============================================================================
// lifecycle-handler-entry
// ============================================================================
{
  for (const factory of [
    pgliteFactory,
    ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
  ]) {
    describe(`User-handler entry with ${factory.name}`, () => {
      for (const kind of ['action', 'step'] as const) {
        it(`does not invoke the ${kind} callback when stop wins the tracked invocation microtask`, async () => {
          const instance = await factory.create()
          const lifecycle = lifecycleFor(instance.adapter)
          const originalRun = lifecycle.run
          const run = originalRun.bind(lifecycle)
          const injected = Promise.withResolvers<void>()
          let preparing = false
          let armed = false
          let injections = 0
          let calls = 0
          const entryStates: boolean[] = []
          let stopped: Promise<boolean> | undefined
          const action = defineAction()({
            name: 'entry-control',
            input: {
              '~standard': {
                version: 1 as const,
                vendor: 'entry-control',
                validate(value: unknown) {
                  // Enqueue validation is finished before preparing is enabled.
                  // Context validation is the last async preparation before action entry.
                  if (preparing && kind === 'action') armed = true
                  return { value }
                },
              },
            },
            handler: async (ctx) => {
              if (kind === 'action') {
                calls++
                entryStates.push(lifecycle.accepting)
                return
              }
              await ctx.step('entry-step', async () => {
                calls++
                entryStates.push(lifecycle.accepting)
              })
            },
          })
          const clientId = `entry-${kind}`
          const client = new Client({
            id: clientId,
            database: instance.adapter,
            actions: { action },
            syncPattern: false,
            recoverJobsOnStart: false,
            heartbeatInterval: 60_000,
            logger: 'error',
          })
          const debug = client.logger.debug
          client.logger.debug = ((...args: unknown[]) => {
            // This diagnostic is immediately before synchronous step-context setup
            // and the callback checks. No global/prototype instrumentation is used.
            if (kind === 'step' && args[1] === '[StepManager] Step started executing') armed = true
          }) as typeof debug
          lifecycle.run = <T>(work: () => Promise<T>) => {
            if (armed) {
              armed = false
              injections++
              // Queue real public stop before the real ledger queues work. Do not
              // replace, delay, resolve or fake the actual handler/ledger promise.
              queueMicrotask(() => {
                stopped = client.stop()
                void stopped.catch(() => undefined)
                injected.resolve()
              })
            }
            return run(work)
          }
          const observer =
            factory.name === 'postgres' ? postgres(instance.connectionUrl, { max: 1 }) : null
          try {
            await client.start()
            await client.runAction('action', {})
            preparing = true
            const watchdog = setTimeout(
              () => injected.reject(new Error('Handler entry control was not reached')),
              5_000,
            )
            try {
              await Promise.all([client.fetch(), injected.promise])
            } finally {
              clearTimeout(watchdog)
            }
            expect(injections).toBe(1)
            expect(await stopped).toBe(true)
            expect(entryStates).toEqual([])
            expect(calls).toBe(0)
            if (observer) {
              const sessions =
                await observer`SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'`
              expect(sessions[0]!['count']).toBe(0)
              const rows =
                await observer`SELECT count(*)::int AS count FROM duron.clients WHERE client_id = ${clientId}`
              expect(rows[0]!['count']).toBe(0)
            } else {
              const native = instance.adapter as unknown as { db: { $client: { closed: boolean } } }
              expect(native.db.$client.closed).toBe(true)
            }
          } finally {
            lifecycle.run = originalRun
            client.logger.debug = debug
            await client.stop().catch(() => undefined)
            await observer?.end({ timeout: 5 })
            await instance.deleteDb()
          }
        }, 30_000)
      }
    })
  }
}

// ============================================================================
// lifecycle-listeners
// ============================================================================
{
  type ListenerProbe = Adapter & {
    _listen: (
      event: string,
      callback: (payload: string) => void,
    ) => Promise<{
      unlisten: () => void | Promise<void>
    }>
    db: { $client: PGlite }
  }

  // Native protected-listener probes isolate the approved listener mechanism from
  // emission policy (issue06) and do not claim full custom-schema migrations.
  describe('PGLite lifecycle listener ownership', () => {
    it('keeps a replacement listener when its quote reply settles before queued unsubscribe SQL', async () => {
      const instance = await pgliteFactory.create()
      const adapter = instance.adapter as ListenerProbe
      const engine = adapter.db.$client
      const query = engine.query.bind(engine)
      const channel = 'duron.replacement'
      const first: string[] = []
      const second: string[] = []
      const quote = Promise.withResolvers<Awaited<ReturnType<PGlite['query']>>>()
      try {
        const previous = await adapter._listen('replacement', (payload) => first.push(payload))
        const nativeQuote = await query('SELECT quote_ident($1) AS identifier', [channel])
        let held = false
        // Hold only a quote reply with the exact result already produced by native SQL.
        // Resolving it queues registration before unsubscribe's deferred SQL issuance.
        engine.query = ((...args: Parameters<PGlite['query']>) => {
          if (args[0] === 'SELECT quote_ident($1) AS identifier' && !held) {
            held = true
            expect(args[1]).toEqual([channel])
            return quote.promise
          }
          return query(...args)
        }) as PGlite['query']
        const replacing = adapter._listen('replacement', (payload) => second.push(payload))
        expect(held).toBe(true)
        quote.resolve(nativeQuote)
        const removing = previous.unlisten()
        const replacement = await replacing
        await removing
        const channels = await query<{ channel: string }>(
          'SELECT pg_listening_channels() AS channel',
        )
        expect(channels.rows.map((row) => row.channel)).toContain(channel)
        await query('SELECT pg_notify($1, $2)', [channel, 'replacement only'])
        expect(first).toEqual([])
        expect(second).toEqual(['replacement only'])
        await replacement.unlisten()
        const after = await query<{ channel: string }>('SELECT pg_listening_channels() AS channel')
        expect(after.rows.map((row) => row.channel)).not.toContain(channel)
      } finally {
        engine.query = query
        await adapter.stop().catch(() => undefined)
        if (!engine.closed) await engine.close()
        await instance.deleteDb()
      }
    })

    it('discharges listener resources on positive native closure even when the close reply rejects', async () => {
      const instance = await pgliteFactory.create()
      const adapter = instance.adapter as ListenerProbe
      adapter.setId('closed-rejected-reply')
      const engine = adapter.db.$client
      const close = engine.close.bind(engine)
      const listen = adapter._listen.bind(adapter)
      const unlistenFailure = new Error('injected explicit unlisten failure')
      const closeFailure = new Error('injected rejection AFTER native close')
      let registrations = 0
      let unlistens = 0
      let closes = 0
      adapter._listen = async (event, callback) => {
        const handle = await listen(event, callback)
        const first = registrations++ === 0
        return {
          unlisten: async () => {
            unlistens++
            if (first) throw unlistenFailure
            await handle.unlisten()
          },
        }
      }
      engine.close = async () => {
        closes++
        await close()
        expect(engine.closed).toBe(true)
        throw closeFailure
      }
      try {
        await adapter.start()
        const failure = await adapter.stop().catch((error: unknown) => error)
        expect(failure).toBeInstanceOf(AggregateError)
        expect((failure as AggregateError).errors).toEqual([unlistenFailure, closeFailure])
        expect(engine.closed).toBe(true)
        expect(unlistens).toBe(2)
        expect(closes).toBe(1)
        expect(await adapter.stop()).toBe(true)
        expect(unlistens).toBe(2)
        expect(closes).toBe(1)
      } finally {
        engine.close = close
        adapter._listen = listen
        await adapter.stop().catch(() => undefined)
        if (!engine.closed) await close()
        await instance.deleteDb()
      }
    })

    it('uses exact quoted channels and releases callbacks independently of SQL subscriptions', async () => {
      const instance = await pgliteFactory.create({ schema: 'Listen."λ', migrateOnStart: false })
      const adapter = instance.adapter as ListenerProbe
      adapter.setId('listener-native')
      const engine = adapter.db.$client
      const channel = 'Listen."λ.job-available'
      const first: string[] = []
      const second: string[] = []
      const observed: string[] = []
      const off = engine.onNotification((received, payload) => {
        if (received === channel) observed.push(payload)
      })
      const channels = async () =>
        (
          await engine.query<{ channel: string }>('SELECT pg_listening_channels() AS channel')
        ).rows.map((row) => row.channel)
      try {
        await engine.query('LISTEN unrelated_listener_control')
        // Installed driver's old quoted-string/map path is a discriminating control.
        await expect(engine.listen(`"${channel}"`, () => undefined)).rejects.toMatchObject({
          code: '42601',
        })
        const a = await adapter._listen('job-available', (payload) => first.push(payload))
        const b = await adapter._listen('job-available', (payload) => second.push(payload))
        expect(await channels()).toContain(channel)
        await engine.query('SELECT pg_notify($1, $2)', ['unrelated_listener_control', 'ignored'])
        expect(first).toEqual([])
        expect(second).toEqual([])
        await engine.query('SELECT pg_notify($1, $2)', [channel, "O'Reilly λ"])
        expect(first).toEqual(["O'Reilly λ"])
        expect(second).toEqual(["O'Reilly λ"])
        await a.unlisten()
        await a.unlisten()
        expect(await channels()).toContain(channel)
        await engine.query('SELECT pg_notify($1, $2)', [channel, 'second only'])
        expect(first).toHaveLength(1)
        expect(second).toEqual(["O'Reilly λ", 'second only'])
        await b.unlisten()
        expect(await channels()).not.toContain(channel)
        expect(await channels()).toContain('unrelated_listener_control')

        // Re-enable only the native subscription: delivery to the independent observer
        // proves that removed application callbacks are absent, not merely unsubscribed.
        const quoted = (
          await engine.query<{ identifier: string }>('SELECT quote_ident($1) AS identifier', [
            channel,
          ])
        ).rows[0]!.identifier
        await engine.query(`LISTEN ${quoted}`)
        await engine.query('SELECT pg_notify($1, $2)', [channel, 'observer only'])
        expect(observed).toEqual(["O'Reilly λ", 'second only', 'observer only'])
        expect(first).toHaveLength(1)
        expect(second).toHaveLength(2)
        await engine.query(`UNLISTEN ${quoted}`)
        await engine.query('UNLISTEN unrelated_listener_control')
      } finally {
        off()
        // This configured prefix has no migrated tables; cleanup failure is not
        // mistaken for a successful start. Owned engine close still has its opportunity.
        await adapter.stop().catch(() => undefined)
        if (!engine.closed) await engine.close()
        await instance.deleteDb()
      }
      expect(engine.closed).toBe(true)
    })

    it('cleans uncertain LISTEN allocation after a rejected reply and preserves the startup error', async () => {
      const instance = await pgliteFactory.create()
      const adapter = instance.adapter as ListenerProbe
      adapter.setId('listener-partial')
      const engine = adapter.db.$client
      const query = engine.query.bind(engine)
      const close = engine.close.bind(engine)
      const failure = new Error('injected LISTEN reply failure after native success')
      let injected = false
      let unlistens = 0
      let beforeClose: string[] | undefined
      let applicationCalls = 0
      adapter.on('job-status-changed', () => {
        applicationCalls++
      })
      engine.query = async <T>(...args: Parameters<PGlite['query']>) => {
        const result = await query<T>(...args)
        if (args[0].startsWith('LISTEN ') && !injected) {
          injected = true
          // Prove actual subscription allocation before the labelled reply fault.
          const channels = await query<{ channel: string }>(
            'SELECT pg_listening_channels() AS channel',
          )
          expect(channels.rows.map((row) => row.channel)).toContain('duron.job-status-changed')
          throw failure
        }
        if (args[0].startsWith('UNLISTEN ')) unlistens++
        return result
      }
      engine.close = async () => {
        beforeClose = (
          await query<{ channel: string }>('SELECT pg_listening_channels() AS channel')
        ).rows.map((row) => row.channel)
        await close()
      }
      try {
        await expect(adapter.start()).rejects.toBe(failure)
        expect(injected).toBe(true)
        expect(unlistens).toBe(1)
        expect(beforeClose).toEqual([])
        expect(applicationCalls).toBe(0)
        expect(engine.closed).toBe(true)
        expect(await adapter.stop()).toBe(true)
        expect(await adapter.start()).toBe(false)
      } finally {
        engine.query = query
        engine.close = close
        await adapter.stop().catch(() => undefined)
        if (!engine.closed) await close()
        await instance.deleteDb()
      }
    })

    it('retries failed unsubscribe only while the owned engine remains usable', async () => {
      const instance = await pgliteFactory.create()
      const adapter = instance.adapter as ListenerProbe
      adapter.setId('listener-retry')
      const engine = adapter.db.$client
      const query = engine.query.bind(engine)
      const close = engine.close.bind(engine)
      const unsubscribeFailure = new Error('injected before native UNLISTEN')
      const closeFailure = new Error('injected before native close')
      let unlistens = 0
      let closes = 0
      let beforeClose: string[] | undefined
      try {
        await adapter.start()
        engine.query = async <T>(...args: Parameters<PGlite['query']>) => {
          if (args[0].startsWith('UNLISTEN ') && ++unlistens === 1) throw unsubscribeFailure
          return query<T>(...args)
        }
        engine.close = async () => {
          if (++closes === 1) throw closeFailure
          beforeClose = (
            await query<{ channel: string }>('SELECT pg_listening_channels() AS channel')
          ).rows.map((row) => row.channel)
          await close()
        }
        const error = await adapter.stop().catch((cause: unknown) => cause)
        expect(error).toBeInstanceOf(AggregateError)
        expect((error as AggregateError).errors).toEqual([unsubscribeFailure, closeFailure])
        expect(engine.closed).toBe(false)
        const surviving = await query<{ channel: string }>(
          'SELECT pg_listening_channels() AS channel',
        )
        expect(surviving.rows.map((row) => row.channel)).toEqual(['duron.job-status-changed'])
        expect(await adapter.stop()).toBe(true)
        expect(unlistens).toBe(3)
        expect(closes).toBe(2)
        expect(beforeClose).toEqual([])
        expect(engine.closed).toBe(true)
        expect(await adapter.stop()).toBe(true)
        expect(unlistens).toBe(3)
        expect(closes).toBe(2)
      } finally {
        engine.query = query
        engine.close = close
        await adapter.stop().catch(() => undefined)
        if (!engine.closed) await close()
        await instance.deleteDb()
      }
    })
  })
}

// ============================================================================
// lifecycle-sql
// ============================================================================
{
  /** Shutdown budget of the tests that wait for a phase to time out. */
  const BUDGET = 300

  type Row = Record<string, unknown>
  type SqlProbe = Adapter & {
    _close: () => Promise<void>
    _transaction: <T>(work: (tx: unknown) => Promise<T>, config?: unknown) => Promise<T>
    _getJobFromTable: (id: string, table: unknown) => Promise<Job | null>
    db: {
      execute: (query: SQL) => Promise<unknown>
      dialect: { sqlToQuery: (query: SQL) => { sql: string } }
      transaction: <T>(work: (tx: unknown) => Promise<T>, config?: unknown) => Promise<T>
      $client: {
        query?: (text: string, params?: unknown[]) => Promise<{ rows: Row[] }>
        unsafe?: (text: string, params?: unknown[]) => PromiseLike<Row[]>
        closed?: boolean
        close?: () => Promise<void>
        end?: (options: { timeout: number }) => Promise<void>
      }
    }
  }

  // Public calls remain the primary seam. Holds delay a settled helper result or
  // transaction callback; the close fault deliberately leaves native SQL usable.
  // Native observer queries are test diagnostics, not application continuations.
  for (const factory of [
    pgliteFactory,
    ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
  ]) {
    describe(`Lifecycle SQL with ${factory.name}`, () => {
      it('gates imported migration continuations after startup settlement expires', async () => {
        // Fresh: holds a migration statement and checks that the tables do not exist yet.
        const instance = await factory.create({ fresh: true })
        const adapter = instance.adapter as SqlProbe
        adapter.setId('migration-cutoff')
        // The phase waits its whole budget: a short one keeps the test fast.
        lifecycleFor(adapter).shutdownTimeout = BUDGET
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const close = adapter._close.bind(adapter)
        const transaction = adapter.db.transaction.bind(adapter.db)
        const closeFailure = new Error('injected before owned close')
        const driver = adapter.db.$client
        let held = false
        // Migrations run on the migration transaction (see _migrateLocked): hold its statements.
        adapter.db.transaction = (work, config) =>
          transaction((tx) => {
            const probe = tx as { execute: (query: SQL) => Promise<unknown> }
            const execute = probe.execute.bind(tx)
            probe.execute = async (query) => {
              const result = await execute(query)
              if (
                !held &&
                adapter.db.dialect.sqlToQuery(query).sql.includes('CREATE SCHEMA IF NOT EXISTS')
              ) {
                held = true
                entered.resolve()
                await release.promise
              }
              return result
            }
            return work(tx)
          }, config)
        adapter._close = async () => {
          throw closeFailure
        }
        const started = adapter.start()
        // Observe immediately: the original startup is deliberately held beyond stop's budget.
        void started.catch(() => undefined)
        try {
          await entered.promise
          const stopped = await adapter.stop().catch((error: unknown) => error)
          expect(stopped).toBeInstanceOf(AggregateError)
          const errors = (stopped as AggregateError).errors
          expect(errors.some((error) => String(error).includes('startup settlement'))).toBe(true)
          expect(errors).toContain(closeFailure)
          release.resolve()
          const startError = await started.catch((error: unknown) => error)
          expect(startError).toBeInstanceOf(AggregateError)
          expect(String((startError as AggregateError).errors[0])).toContain(
            'ordinary work has drained',
          )
          const statement = "SELECT to_regclass('duron.clients') AS relation"
          // postgres.js 4 Result arrays fail toMatchObject against plain arrays; compare row copies.
          const rows = driver.query
            ? (await driver.query(statement)).rows
            : [...(await driver.unsafe!(statement))]
          expect(rows).toMatchObject([{ relation: null }])
          adapter._close = close
          expect(await adapter.stop()).toBe(true)
        } finally {
          release.resolve()
          await started.catch(() => undefined)
          adapter.db.transaction = transaction
          adapter._close = close
          await adapter.stop().catch(() => undefined)
          if (driver.close && !driver.closed) await driver.close()
          await driver.end?.({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 30_000)

      it('blocks the next statement in an admitted read after drain even when close has failed', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as SqlProbe
        adapter.setId('sql-read-cutoff')
        // The phase waits its whole budget: a short one keeps the test fast.
        lifecycleFor(adapter).shutdownTimeout = BUDGET
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const close = adapter._close.bind(adapter)
        const read = adapter._getJobFromTable.bind(adapter)
        const closeFailure = new Error('injected before owned close')
        const driver = adapter.db.$client
        const native = async (text: string): Promise<Row[]> =>
          driver.query ? (await driver.query(text)).rows : [...(await driver.unsafe!(text))]
        let completedReads = 0
        let operation: Promise<Job | null> | undefined
        try {
          await adapter.start()
          adapter._getJobFromTable = async (id, table) => {
            const result = await read(id, table)
            if (++completedReads === 1) {
              entered.resolve()
              await release.promise
            }
            return result
          }
          adapter._close = async () => {
            throw closeFailure
          }
          operation = adapter.getJobById(crypto.randomUUID())
          await entered.promise
          const stopped = await adapter.stop().catch((error: unknown) => error)
          expect(stopped).toBeInstanceOf(AggregateError)
          expect((stopped as AggregateError).errors).toContain(closeFailure)
          expect((await native('SELECT 1 AS usable'))[0]?.['usable']).toBe(1)
          release.resolve()
          await expect(operation).rejects.toThrow('ordinary work has drained')
          expect(completedReads).toBe(1)
          adapter._close = close
          expect(await adapter.stop()).toBe(true)
        } finally {
          release.resolve()
          await operation?.catch(() => undefined)
          adapter._close = close
          adapter._getJobFromTable = read
          await adapter.stop().catch(() => undefined)
          if (driver.close && !driver.closed) await driver.close()
          await driver.end?.({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 30_000)

      it('rolls back rather than committing a transaction callback that completes after drain', async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as SqlProbe
        adapter.setId('sql-transaction-cutoff')
        // The phase waits its whole budget: a short one keeps the test fast.
        lifecycleFor(adapter).shutdownTimeout = BUDGET
        const entered = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const close = adapter._close.bind(adapter)
        const transaction = adapter._transaction.bind(adapter)
        const closeFailure = new Error('injected before owned close')
        const driver = adapter.db.$client
        const native = async (text: string, params?: unknown[]): Promise<Row[]> =>
          driver.query
            ? (await driver.query(text, params)).rows
            : [...(await driver.unsafe!(text, params))]
        let operation: Promise<boolean> | undefined
        try {
          await adapter.start()
          const jobId = await adapter.createJob({
            queue: 'transaction-cutoff',
            groupKey: 'tx',
            input: {},
            timeoutMs: 30_000,
            checksum: 'tx',
            concurrencyLimit: 1,
            concurrencyStepLimit: 1,
          })
          // The cancellation's callback (inside the built-in transaction guard) completes only
          // after the drain: the guard rejects it, so the transaction rolls back.
          adapter._transaction = (work, config) =>
            transaction(async (tx) => {
              const result = await work(tx)
              entered.resolve()
              await release.promise
              return result
            }, config)
          adapter._close = async () => {
            throw closeFailure
          }
          operation = adapter.cancelJob({ jobId: jobId! })
          await entered.promise
          const stopped = await adapter.stop().catch((error: unknown) => error)
          expect(stopped).toBeInstanceOf(AggregateError)
          expect((stopped as AggregateError).errors).toContain(closeFailure)
          release.resolve()
          await expect(operation).rejects.toThrow('ordinary work has drained')
          // Native state proves rollback while the failed-close engine/session is usable.
          expect(
            await native('SELECT status FROM duron.jobs_active WHERE id = $1', [jobId]),
          ).toMatchObject([{ status: 'created' }])
          expect(await native('SELECT id FROM duron.jobs_archive WHERE id = $1', [jobId])).toEqual(
            [],
          )
          adapter._close = close
          expect(await adapter.stop()).toBe(true)
        } finally {
          release.resolve()
          await operation?.catch(() => undefined)
          adapter._close = close
          adapter._transaction = transaction
          await adapter.stop().catch(() => undefined)
          if (driver.close && !driver.closed) await driver.close()
          await driver.end?.({ timeout: 5 })
          await instance.deleteDb()
        }
      }, 40_000)
    })
  }
}

// ============================================================================
// lifecycle-startup
// ============================================================================
{
  type Row = Record<string, unknown>
  type StartupProbe = Adapter & {
    _close: () => Promise<void>
    _listen: (
      event: string,
      callback: (payload: string) => void,
    ) => Promise<{ unlisten: () => void | Promise<void> }>
    db: {
      execute: (query: SQL) => Promise<unknown>
      transaction: <T>(work: (tx: unknown) => Promise<T>, config?: unknown) => Promise<T>
      dialect: { sqlToQuery: (query: SQL) => { sql: string } }
      $client: {
        query?: (text: string) => Promise<{ rows: Row[] }>
        unsafe?: (text: string) => PromiseLike<Row[]>
        closed?: boolean
        close?: () => Promise<void>
        end?: (options: { timeout: number }) => Promise<void>
      }
    }
  }

  for (const factory of [
    pgliteFactory,
    ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
  ]) {
    describe(`Partial startup with ${factory.name}`, () => {
      for (const stage of [
        'migration',
        'startup-GC',
        'first-listener',
        'second-listener',
        'recovery',
      ] as const) {
        it(`automatically cleans ${stage} failure with native resource proof`, async () => {
          // Fresh: the migration stage observes migration SQL and the tables before they exist.
          const instance = await factory.create({ fresh: true })
          const adapter = instance.adapter as StartupProbe
          const client = new Client({
            id: `failure-${stage}`,
            database: adapter,
            syncPattern: 'hybrid',
            logger: 'silent',
            actions: { noop: defineAction()({ name: 'startup-noop', handler: async () => ({}) }) },
          })
          const driver = adapter.db.$client
          const observer =
            factory.name === 'postgres' ? postgres(instance.connectionUrl, { max: 1 }) : null
          const execute = adapter.db.execute.bind(adapter.db)
          const transaction = adapter.db.transaction.bind(adapter.db)
          const listen = adapter._listen.bind(adapter)
          const close = adapter._close.bind(adapter)
          const native = async (statement: string): Promise<Row[]> =>
            driver.query ? (await driver.query(statement)).rows : await driver.unsafe!(statement)
          let failure: unknown = new Error(`injected ${stage} reply failure`)
          let injected = false
          let registrations = 0
          let closes = 0
          let remaining: unknown
          const nativeFailure = async (run = execute): Promise<never> => {
            // Actual22012, or42P01 for an UNEXPECTED relation, at a labelled
            // substituted SQL boundary. Not an ACL/network/migration-content claim.
            try {
              await run(
                stage === 'startup-GC'
                  ? sql`SELECT * FROM duron.unexpected_missing_relation`
                  : sql`SELECT 1 / 0`,
              )
            } catch (error) {
              failure = error
              throw error
            }
            throw new Error('Expected native division-by-zero failure')
          }
          adapter.db.execute = async (query) => {
            const text = adapter.db.dialect.sqlToQuery(query).sql
            if (
              stage === 'startup-GC' &&
              text.includes('DELETE FROM "duron"."clients"') &&
              !injected
            ) {
              injected = true
              return nativeFailure()
            }
            return execute(query)
          }
          // Migrations run on the migration transaction (see _migrateLocked): fail its first
          // migration statement there.
          adapter.db.transaction = (work, config) =>
            transaction((tx) => {
              const probe = tx as { execute: (query: SQL) => Promise<unknown> }
              const run = probe.execute.bind(tx)
              probe.execute = async (query) => {
                const text = adapter.db.dialect.sqlToQuery(query).sql
                if (
                  stage === 'migration' &&
                  text.includes('CREATE SCHEMA IF NOT EXISTS') &&
                  !injected
                ) {
                  injected = true
                  return nativeFailure(run)
                }
                return run(query)
              }
              return work(tx)
            }, config)
          adapter._listen = async (event, callback) => {
            const handle = await listen(event, callback)
            registrations++
            const target = stage === 'first-listener' ? 1 : stage === 'second-listener' ? 2 : 0
            if (registrations === target) {
              // Native allocation succeeded, but no handle reaches the base caller.
              injected = true
              throw failure
            }
            return handle
          }
          if (stage === 'recovery')
            adapter.recoverJobs = async () => {
              injected = true
              const before = await native('SELECT count(*)::int AS count FROM duron.clients')
              expect(before[0]?.['count']).toBe(1)
              return nativeFailure()
            }
          adapter._close = async () => {
            closes++
            const table = await native("SELECT to_regclass('duron.clients') AS relation")
            remaining =
              table[0]?.['relation'] === null
                ? null
                : (await native('SELECT count(*)::int AS count FROM duron.clients'))[0]?.['count']
            await close()
          }
          try {
            const result = await client.start().catch((error: unknown) => error)
            expect(injected).toBe(true)
            expect(result).toBe(failure)
            if (stage === 'migration' || stage === 'startup-GC' || stage === 'recovery') {
              expect((failure as Error).cause).toMatchObject({
                code: stage === 'startup-GC' ? '42P01' : '22012',
              })
            }
            expect(remaining).toBe(stage === 'migration' ? null : 0)
            expect(closes).toBe(1)
            if (stage === 'first-listener') expect(registrations).toBe(1)
            if (stage === 'second-listener') expect(registrations).toBe(2)
            expect(await client.stop()).toBe(true)
            expect(await client.start()).toBe(false)
            expect(closes).toBe(1)
            if (observer) {
              const sessions = await observer`
              SELECT count(*)::int AS count FROM pg_stat_activity
              WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
            `
              expect(sessions[0]!['count']).toBe(0)
            } else expect(driver.closed).toBe(true)
          } finally {
            adapter.db.execute = execute
            adapter._listen = listen
            adapter._close = close
            await client.stop().catch(() => undefined)
            if (driver.close && !driver.closed) await driver.close()
            await driver.end?.({ timeout: 5 })
            await observer?.end({ timeout: 5 })
            await instance.deleteDb()
          }
        }, 30_000)
      }
    })
  }
}
