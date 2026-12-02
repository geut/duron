import { expect, it } from 'bun:test'

import pino from 'pino'
import postgres from 'postgres'

import type { PruneArchiveOptions } from '../src/adapters/adapter.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import { PostgresPruneLock } from '../src/adapters/postgres/prune-lock.js'
import { lifecycleFor } from '../src/lifecycle.js'

import { getPostgresConnection } from './docker.js'

// A lost coordination session (server restart, idle_session_timeout, pg_terminate_backend)
// retires the scheduler only until the old session is confirmed closed: a later tick builds
// a new lock session and pruning continues. The prune key keeps one owner: the server released the
// old session's lock when it ended, and no pass overlaps the re-establishment.
// A replacement lock that cannot start is retried after a backoff: a connection fault logs a
// warning, another fault (rejected credentials) an error. A single-owner fault (changed or
// malformed backend identity) retires the scheduler as on the first lock.

async function eventually(check: () => Promise<void>, timeout = 10_000): Promise<void> {
  const deadline = performance.now() + timeout
  for (;;) {
    try {
      await check()
      return
    } catch (error) {
      if (performance.now() >= deadline) throw error
      await Bun.sleep(20)
    }
  }
}

interface Entry {
  level: 'error' | 'warn' | 'info'
  msg: string
  /** Messages and codes of the logged errors, with their nested errors. */
  errors: Array<{ message: string; code?: unknown }>
  at: number
}

function loggedErrors(value: unknown): Entry['errors'] {
  const errors: Entry['errors'] = []
  const visit = (error: unknown) => {
    if (!(error instanceof Error)) return
    errors.push({ message: error.message, code: (error as { code?: unknown }).code })
    if (error instanceof AggregateError) error.errors.forEach(visit)
  }
  visit(value)
  visit((value as { err?: unknown } | null)?.err)
  return errors
}

type Connection = {
  host: string
  port: number
  database: string
  user: string
  password: string
  connection: Record<string, string>
}

async function harness(
  name: string,
  Base: typeof PostgresAdapter = PostgresAdapter,
): Promise<{
  adapter: PostgresAdapter
  connection: Connection
  url: URL
  application: string
  entries: Entry[]
  hooks: () => number
  observer: postgres.Sql
  lockSessions: () => Promise<Array<{ pid: number }>>
  /** Starts the adapter and returns the pid of its first lock session. */
  start: () => Promise<number>
  dispose: () => Promise<void>
}> {
  const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
  let hooks = 0
  class CountingPrune extends Base {
    protected override async _pruneArchive(options: PruneArchiveOptions): Promise<number> {
      hooks++
      return super._pruneArchive(options)
    }
  }
  const application = `${name}-${crypto.randomUUID()}`
  const url = new URL(CONNECTION_URL)
  const connection: Connection = {
    host: url.hostname,
    port: Number(url.port),
    database: url.pathname.slice(1),
    user: url.username,
    password: url.password,
    connection: { application_name: application },
  }
  const adapter = new CountingPrune({
    connection,
    pruneArchive: { olderThan: new Date('2099-01-01'), intervalMs: 50 },
  })
  adapter.setId(application)
  const entries: Entry[] = []
  const logger = pino({ level: 'silent' })
  for (const level of ['error', 'warn', 'info'] as const) {
    logger[level] = ((value: unknown, message?: string) => {
      entries.push({
        level,
        msg: message ?? (value instanceof Error ? value.message : String(value)),
        errors: loggedErrors(value),
        at: performance.now(),
      })
    }) as never
  }
  adapter.setLogger(logger)
  const observer = postgres(CONNECTION_URL, { max: 1 })
  // The lock session is the backend whose last statement used the scheduled-prune advisory key.
  const lockSessions = () => observer<{ pid: number }[]>`
    SELECT pid FROM pg_stat_activity
    WHERE datname = current_database() AND application_name = ${application}
      AND query LIKE '%advisory%lock(hashtextextended(%'
  `
  return {
    adapter,
    connection,
    url,
    application,
    entries,
    hooks: () => hooks,
    observer,
    lockSessions,
    start: async () => {
      expect(await adapter.start()).toBe(true)
      let pid = 0
      await eventually(async () => {
        const sessions = await lockSessions()
        expect(sessions).toHaveLength(1)
        pid = sessions[0]!.pid
      })
      await eventually(async () => expect(hooks).toBeGreaterThan(0))
      return pid
    },
    dispose: async () => {
      await adapter.stop().catch(() => undefined)
      await observer.end({ timeout: 5 })
      await deleteDb()
    },
  }
}

const retries = (entries: Entry[]) =>
  entries.filter((entry) => /replacement .* retrying/.test(entry.msg))

if (process.env['POSTGRES_TEST'] === 'true') {
  it('re-establishes scheduled pruning on a new lock session after the old one was lost', async () => {
    const h = await harness('reestablish')
    const { adapter, entries, observer, lockSessions } = h
    try {
      const lost = await h.start()
      await observer`SELECT pg_terminate_backend(${lost})`
      // A benign loss of an established session is a warning, not an error.
      await eventually(async () =>
        expect(entries.some((entry) => entry.level === 'warn' && /lost/.test(entry.msg))).toBe(
          true,
        ),
      )
      const hooksAtLoss = h.hooks()
      // A new lock session (another backend) serves later passes.
      await eventually(async () => {
        const sessions = await lockSessions()
        expect(sessions).toHaveLength(1)
        expect(sessions[0]!.pid).not.toBe(lost)
        expect(h.hooks()).toBeGreaterThan(hooksAtLoss)
      })
      expect(entries.some((entry) => /re-established/.test(entry.msg))).toBe(true)

      // Repeated losses (an idle timeout shorter than the interval) must not accumulate the
      // replaced locks: their lifecycle obligations, clients and coordination errors.
      const internals = adapter as unknown as {
        pruneLock?: { client: { stats?: { connections: number; opening: number } } }
        pruneScheduler: { coordinationErrors: unknown[] }
      }
      const obligations = lifecycleFor(adapter).obligationCount
      const replaced: Array<{ stats?: { connections: number; opening: number } }> = []
      let current = (await lockSessions())[0]!.pid
      for (let loss = 0; loss < 4; loss++) {
        replaced.push(internals.pruneLock!.client)
        const hooksBefore = h.hooks()
        await observer`SELECT pg_terminate_backend(${current})`
        await eventually(async () => {
          const sessions = await lockSessions()
          expect(sessions).toHaveLength(1)
          expect(sessions[0]!.pid).not.toBe(current)
          expect(h.hooks()).toBeGreaterThan(hooksBefore)
          current = sessions[0]!.pid
        })
        expect(lifecycleFor(adapter).obligationCount).toBe(obligations)
        expect(internals.pruneScheduler.coordinationErrors.length).toBeLessThanOrEqual(1)
      }
      // Every replaced client was ended: no open or opening connection remains.
      for (const client of replaced) {
        expect(client.stats).toEqual(expect.objectContaining({ connections: 0, opening: 0 }))
      }
      expect(entries.filter((entry) => entry.level === 'error')).toEqual([])
      expect(await adapter.stop()).toBe(true)
    } finally {
      await h.dispose()
    }
  }, 30_000)

  it('retries a replacement lock that cannot connect with a growing backoff, as warnings', async () => {
    const h = await harness('replacement-unreachable')
    const { adapter, connection, url, entries, observer, lockSessions } = h
    try {
      const lost = await h.start()
      // Replacement lock clients cannot connect (as during a failover window). The query pool
      // was created at start and keeps its own copy of the options.
      const closed = Bun.listen({ hostname: url.hostname, port: 0, socket: { data() {} } })
      const refusedPort = closed.port
      closed.stop(true)
      connection.port = refusedPort
      await observer`SELECT pg_terminate_backend(${lost})`
      await eventually(async () => expect(retries(entries).length).toBeGreaterThanOrEqual(3))
      // The backoff grows between failed replacement attempts.
      const [first, second, third] = retries(entries)
      expect(third!.at - second!.at).toBeGreaterThan(second!.at - first!.at)
      // A connection fault is a warning on every attempt, and is not reported as a lost session.
      const refused = entries.filter((entry) =>
        entry.errors.some((error) => error.code === 'ECONNREFUSED'),
      )
      expect(refused.length).toBeGreaterThanOrEqual(3)
      for (const entry of [...refused, ...retries(entries)]) {
        expect(entry.level).toBe('warn')
        expect(entry.msg).not.toMatch(/session lost/)
      }
      const obligations = lifecycleFor(adapter).obligationCount
      // The server is reachable again: a later attempt establishes a new session.
      connection.port = Number(url.port)
      const hooksBefore = h.hooks()
      await eventually(async () => {
        const sessions = await lockSessions()
        expect(sessions).toHaveLength(1)
        expect(sessions[0]!.pid).not.toBe(lost)
        expect(h.hooks()).toBeGreaterThan(hooksBefore)
      }, 20_000)
      expect(lifecycleFor(adapter).obligationCount).toBeLessThanOrEqual(obligations)
      expect(entries.filter((entry) => entry.level === 'error')).toEqual([])
      expect(await adapter.stop()).toBe(true)
    } finally {
      await h.dispose()
    }
  }, 40_000)

  it('retries a replacement lock whose credentials are rejected, logging an error on every attempt', async () => {
    const h = await harness('replacement-auth')
    const { adapter, connection, url, entries, observer, lockSessions } = h
    try {
      const lost = await h.start()
      // Credentials can be rotated back: the attempts continue, but each one is an error.
      connection.password = 'deliberately-invalid-replacement-password'
      await observer`SELECT pg_terminate_backend(${lost})`
      await eventually(async () => expect(retries(entries).length).toBeGreaterThanOrEqual(3))
      const rejected = entries.filter((entry) =>
        entry.errors.some((error) => error.code === '28P01'),
      )
      expect(rejected.length).toBeGreaterThanOrEqual(3)
      for (const entry of [...rejected, ...retries(entries)]) {
        expect(entry.level).toBe('error')
        expect(entry.msg).not.toMatch(/session lost/)
      }
      connection.password = url.password
      const hooksBefore = h.hooks()
      await eventually(async () => {
        const sessions = await lockSessions()
        expect(sessions).toHaveLength(1)
        expect(sessions[0]!.pid).not.toBe(lost)
        expect(h.hooks()).toBeGreaterThan(hooksBefore)
      }, 20_000)
      expect(await adapter.stop()).toBe(true)
    } finally {
      await h.dispose()
    }
  }, 40_000)

  for (const fault of ['malformed bootstrap identity', 'changed backend identity'] as const) {
    it(`retires scheduling when a replacement lock reports a ${fault}`, async () => {
      const h = await harness('replacement-identity')
      const { adapter, connection, entries, observer, lockSessions } = h
      try {
        const lost = await h.start()
        // Fault injection on the server: the replacement session resolves pg_backend_pid() to
        // a function that returns NULL, or another value on each call.
        await observer.unsafe(`
          CREATE SCHEMA prune_inject;
          CREATE SEQUENCE prune_inject.pids;
          CREATE FUNCTION prune_inject.pg_backend_pid() RETURNS integer
            LANGUAGE sql AS $$ SELECT ${
              fault === 'malformed bootstrap identity'
                ? 'NULL::integer'
                : "nextval('prune_inject.pids')::integer"
            } $$;
        `)
        connection.connection = {
          ...connection.connection,
          search_path: 'prune_inject, pg_catalog',
        }
        await observer`SELECT pg_terminate_backend(${lost})`
        const identity = () =>
          entries.filter((entry) =>
            entry.errors.some((error) =>
              (fault === 'malformed bootstrap identity'
                ? /Malformed scheduled prune bootstrap identity/
                : /changed backend identity/
              ).test(error.message),
            ),
          )
        await eventually(async () => expect(identity().length).toBe(1))
        expect(identity()[0]!.level).toBe('error')
        // No further attempt, also once the fault is gone: about 20 ticks are skipped.
        connection.connection = { application_name: h.application }
        await Bun.sleep(1_000)
        expect(identity()).toHaveLength(1)
        expect(retries(entries)).toEqual([])
        expect(entries.filter((entry) => /re-established/.test(entry.msg))).toHaveLength(1)
        expect(entries.some((entry) => /skipped: coordination is retired/.test(entry.msg))).toBe(
          true,
        )
        expect(await lockSessions()).toEqual([])
        expect(await adapter.stop()).toBe(true)
      } finally {
        await h.dispose()
      }
    }, 30_000)
  }

  it('retries a replacement lock whose session closes between its bootstrap and its reservation', async () => {
    let injected: PostgresPruneLock | undefined
    let injectedApplication = ''
    let inject = false
    let observer!: postgres.Sql
    /** The injected lock's driver state when the next replacement starts. */
    let atNextAttempt: { connections: number; opening: number } | undefined
    class ReserveWindow extends PostgresAdapter {
      protected override _acquirePruneLock(): Promise<boolean> {
        const self = this as unknown as {
          pruneLock?: PostgresPruneLock
          pruneLockReplaced: boolean
          connection: Connection
          _retirePruning: (error: unknown) => void
        }
        if (self.pruneLock === undefined && self.pruneLockReplaced) {
          if (inject) {
            inject = false
            injectedApplication = `${self.connection.connection['application_name']}-window`
            const lock = new PostgresPruneLock(
              {
                ...self.connection,
                connection: { application_name: injectedApplication },
              },
              lifecycleFor(this),
              (error) => self._retirePruning(error),
              true,
            )
            const client = lock.client as postgres.Sql & {
              stats: { connections: number; opening: number }
            }
            const reserve = client.reserve.bind(client)
            // The bootstrap SELECT succeeded. Its session is busy, so reserve() waits; then the
            // session closes. postgres.js opens a new connection for the pending reservation.
            client.reserve = (async () => {
              void client`SELECT pg_sleep(10)`.catch(() => undefined)
              const reservation = reserve()
              await observer`
                SELECT pg_terminate_backend(pid) FROM pg_stat_activity
                WHERE application_name = ${injectedApplication}
              `
              return reservation
            }) as unknown as typeof client.reserve
            self.pruneLock = injected = lock
          } else if (injected && !atNextAttempt) {
            const stats = (
              injected.client as unknown as { stats: { connections: number; opening: number } }
            ).stats
            atNextAttempt = { connections: stats.connections, opening: stats.opening }
          }
        }
        return super._acquirePruneLock()
      }
    }
    const h = await harness('replacement-window', ReserveWindow)
    observer = h.observer
    const { adapter, entries, lockSessions } = h
    try {
      const lost = await h.start()
      inject = true
      await observer`SELECT pg_terminate_backend(${lost})`
      // A later attempt establishes a new session, after the injected one was closed.
      await eventually(async () => {
        expect(atNextAttempt).toBeDefined()
        const sessions = await lockSessions()
        expect(sessions).toHaveLength(1)
        expect(sessions[0]!.pid).not.toBe(lost)
      })
      expect(injected).toBeDefined()
      expect(atNextAttempt).toEqual({ connections: 0, opening: 0 })
      const hooksBefore = h.hooks()
      await eventually(async () => expect(h.hooks()).toBeGreaterThan(hooksBefore))
      // A connection loss in the bootstrap window is retried as a warning.
      expect(entries.filter((entry) => entry.level === 'error')).toEqual([])
      expect(retries(entries).length).toBeGreaterThanOrEqual(1)
      expect(await adapter.stop()).toBe(true)
    } finally {
      await h.dispose()
    }
  }, 30_000)
}
