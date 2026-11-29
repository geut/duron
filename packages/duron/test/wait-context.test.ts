import { describe, expect, it } from 'bun:test'

import postgres from 'postgres'

import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'
import { Client } from '../src/client.js'

import { getPostgresConnection } from './docker.js'
import { PruneRelay } from './prune-relay.js'

async function eventually(check: () => boolean | Promise<boolean>): Promise<void> {
  const end = performance.now() + 2_000
  while (!(await check())) {
    if (performance.now() >= end)
      throw new Error('Wait context condition exceeded bounded observation')
    await Bun.sleep(2)
  }
}

async function fixture(timeout: number) {
  const { CONNECTION_URL, deleteDb } = await getPostgresConnection({
    containerName: 'duron-postgres-test',
    port: 5440,
  })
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
