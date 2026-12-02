import { describe, expect, it } from 'bun:test'

import { type SQL, sql } from 'drizzle-orm'
import postgres from 'postgres'

import { defineAction } from '../src/action.js'
import { Client } from '../src/client.js'
import { StopGateError, driverEndTimeout, isStopFailure, lifecycleFor } from '../src/lifecycle.js'

import { type Adapter, pgliteFactory, postgresFactory } from './adapters.js'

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
        if (adapter.db.$client.close && !adapter.db.$client.closed) await adapter.db.$client.close()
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
        if (adapter.db.$client.close && !adapter.db.$client.closed) await adapter.db.$client.close()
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
        if (adapter.db.$client.close && !adapter.db.$client.closed) await adapter.db.$client.close()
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
        if (adapter.db.$client.close && !adapter.db.$client.closed) await adapter.db.$client.close()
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
        if (adapter.db.$client.close && !adapter.db.$client.closed) await adapter.db.$client.close()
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
        if (adapter.db.$client.close && !adapter.db.$client.closed) await adapter.db.$client.close()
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
      const client = new Client({ id: 'notification-drain', database: adapter, syncPattern: false })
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
        if (adapter.db.$client.close && !adapter.db.$client.closed) await adapter.db.$client.close()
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
        if (adapter.db.$client.close && !adapter.db.$client.closed) await adapter.db.$client.close()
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
        if (adapter.db.$client.close && !adapter.db.$client.closed) await adapter.db.$client.close()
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
        if (adapter.db.$client.close && !adapter.db.$client.closed) await adapter.db.$client.close()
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
        if (adapter.db.$client.close && !adapter.db.$client.closed) await adapter.db.$client.close()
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
        if (adapter.db.$client.close && !adapter.db.$client.closed) await adapter.db.$client.close()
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
        if (adapter.db.$client.close && !adapter.db.$client.closed) await adapter.db.$client.close()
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
    expect(new StopGateError('adapter not accepting').message).toBe('Adapter is not accepting work')
    expect(isStopFailure(new Error('another failure'))).toBe(false)
  })

  it('is recognized across two loaded copies of duron, and keeps a plain error shape', () => {
    // A StopGateError of another module instance: another class with the shared brand.
    class OtherCopyStopGateError extends Error {
      get [Symbol.for('duron.stopGate')]() {
        return true
      }
    }
    const foreign = new OtherCopyStopGateError('Lifecycle is not accepting work')
    expect(foreign).not.toBeInstanceOf(StopGateError)
    expect(isStopFailure(foreign)).toBe(true)
    expect(isStopFailure(new Error('wrapped', { cause: foreign }))).toBe(true)
    const local = new StopGateError('drained')
    expect(local).toBeInstanceOf(StopGateError)
    expect(local.gate).toBe('drained')
    // The brand and the gate are not own enumerable fields of a serialized (logged) error.
    expect(Object.keys(local)).toEqual([])
  })
})
