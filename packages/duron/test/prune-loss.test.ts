import { expect, it } from 'bun:test'

import pino from 'pino'
import postgres from 'postgres'

import type { PruneArchiveOptions } from '../src/adapters/adapter.js'
import { PostgresAdapter } from '../src/adapters/postgres/postgres.js'

import { getPostgresConnection } from './docker.js'

async function eventually(check: () => Promise<void>, timeout = 7_000): Promise<void> {
  const deadline = performance.now() + timeout
  for (;;) {
    try {
      await check()
      return
    } catch (error) {
      if (performance.now() >= deadline) throw error
      await Bun.sleep(10)
    }
  }
}

if (process.env['POSTGRES_TEST'] === 'true') {
  it('lock loss permits another owner while issued DELETE commits, but blocks its next batch', async () => {
    const { CONNECTION_URL, deleteDb } = await getPostgresConnection()
    const beginPrune = Promise.withResolvers<void>()
    const unlockTable = Promise.withResolvers<void>()
    const tableLocked = Promise.withResolvers<void>()
    let observedLoss = false
    let hookSettled = false
    let hookEntered = false
    const reports: unknown[] = []
    class BlockedDeletePrune extends PostgresAdapter {
      protected override _retirePruning(error: unknown): void {
        observedLoss = true
        super._retirePruning(error)
      }
      protected override async _pruneArchive(options: PruneArchiveOptions): Promise<number> {
        hookEntered = true
        await beginPrune.promise
        try {
          return await super._pruneArchive(options)
        } finally {
          hookSettled = true
        }
      }
    }
    const application = `issued-prune-${crypto.randomUUID()}`
    const url = new URL(CONNECTION_URL)
    const adapter = new BlockedDeletePrune({
      connection: {
        host: url.hostname,
        port: Number(url.port),
        database: url.pathname.slice(1),
        user: url.username,
        password: url.password,
        max: 1,
        connection: { application_name: application },
      },
      pruneArchive: {
        olderThan: new Date('2099-01-01'),
        batchSize: 1,
        maxBatches: 10,
        intervalMs: 20,
      },
    })
    adapter.setId(application)
    const logger = pino({ level: 'silent' })
    logger.error = (error: unknown) => {
      reports.push(error)
    }
    adapter.setLogger(logger)
    const blocker = postgres(CONNECTION_URL, { max: 1 })
    const observer = postgres(CONNECTION_URL, { max: 1 })
    let blocking: Promise<unknown> | undefined
    try {
      expect(await adapter.start()).toBe(true)
      await eventually(async () => expect(hookEntered).toBe(true))
      for (let i = 0; i < 3; i++) {
        const jobId = await adapter.createJob({
          queue: 'issued-delete',
          groupKey: String(i),
          input: { i },
          timeoutMs: 60_000,
          checksum: String(i),
          concurrencyLimit: 1,
          concurrencyStepLimit: 1,
        })
        expect(jobId).toBeDefined()
        expect(await adapter.cancelJob({ jobId: jobId! })).toBe(true)
      }
      expect((await adapter.getArchiveStats()).jobsCount).toBe(3)
      blocking = blocker.begin(async (transaction) => {
        await transaction`LOCK TABLE duron.jobs_archive IN ACCESS EXCLUSIVE MODE`
        tableLocked.resolve()
        await unlockTable.promise
      })
      await tableLocked.promise
      beginPrune.resolve()
      let queryPid = 0
      await eventually(async () => {
        const blocked = await observer<{ pid: number }[]>`
          SELECT pid FROM pg_stat_activity WHERE datname = current_database()
            AND application_name = ${application} AND wait_event_type = 'Lock'
            AND query LIKE '%DELETE FROM%jobs_archive%'
        `
        expect(blocked).toHaveLength(1)
        queryPid = blocked[0]!.pid
      })
      const owners = await observer<{ pid: number }[]>`
        SELECT a.pid FROM pg_stat_activity a JOIN pg_locks l ON a.pid = l.pid
        WHERE a.datname = current_database() AND a.application_name = ${application}
          AND l.locktype = 'advisory' AND ((l.classid::bigint << 32) | l.objid::bigint) = hashtextextended('duron:prune:duron', 0)
          AND l.objsubid = 1 AND l.granted
      `
      expect(owners).toHaveLength(1)
      expect(owners[0]!.pid).not.toBe(queryPid)
      expect(
        await observer`
        SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = current_database() AND application_name = ${application}
          AND pid = ${owners[0]!.pid}
      `,
      ).toHaveLength(1)
      await eventually(async () => expect(observedLoss).toBe(true))
      expect(
        (
          await observer<
            { acquired: boolean }[]
          >`SELECT pg_try_advisory_lock(hashtextextended('duron:prune:duron', 0)) AS acquired`
        )[0]?.acquired,
      ).toBe(true)
      expect(
        await observer`
        SELECT pid FROM pg_stat_activity WHERE pid = ${queryPid} AND wait_event_type = 'Lock'
      `,
      ).toHaveLength(1)
      unlockTable.resolve()
      await blocking
      await eventually(async () => expect(hookSettled).toBe(true))
      await eventually(async () => expect(reports.length).toBeGreaterThan(0))
      // No fencing or cancellation claim: one already-issued batch committed.
      // The remaining two are retained because the next library SQL is gated.
      expect((await adapter.getArchiveStats()).jobsCount).toBe(2)
      expect(await adapter.pruneArchive({ olderThan: new Date('2099-01-01') })).toBe(2)
      expect((await adapter.getArchiveStats()).jobsCount).toBe(0)
      expect(await adapter.stop()).toBe(true)
      await blocker.end({ timeout: 5 })
      await eventually(async () => {
        expect(
          await observer`
          SELECT pid FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'
        `,
        ).toHaveLength(0)
      })
    } finally {
      beginPrune.resolve()
      unlockTable.resolve()
      await blocking?.catch(() => undefined)
      await adapter.stop().catch(() => undefined)
      await blocker.end({ timeout: 5 })
      await observer.end({ timeout: 5 })
      await deleteDb()
    }
  }, 25_000)
}
