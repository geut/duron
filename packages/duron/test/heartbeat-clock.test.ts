import { describe, expect, it } from 'bun:test'

import { type SQL, sql } from 'drizzle-orm'

import { type Adapter, pgliteFactory, postgresFactory } from './adapters.js'

type SqlFixture = {
  execute: (query: SQL) => Promise<unknown>
  insert: (...args: unknown[]) => unknown
}
type ClockProbe = Adapter & {
  tables: { clientsTable: { last_seen_at: { mapToDriverValue: (value: Date) => string } } }
  db: SqlFixture & {
    transaction: <T>(work: (tx: SqlFixture) => Promise<T>) => Promise<T>
    $client: {
      closed?: boolean
      close?: () => Promise<void>
      end?: (options: { timeout: number }) => Promise<void>
    }
  }
}

async function rows<T>(db: SqlFixture, query: SQL): Promise<T[]> {
  const result = await db.execute(query)
  return (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as T[]
}

for (const factory of [
  pgliteFactory,
  ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
]) {
  describe(`Heartbeat SQL clock with ${factory.name}`, () => {
    it('keeps insert and update SQL-sourced across scoped application-Date offsets and jumps', async () => {
      const instance = await factory.create()
      const adapter = instance.adapter as ClockProbe
      adapter.setId('clock-offset')
      const column = adapter.tables.clientsTable.last_seen_at
      const mapDate = column.mapToDriverValue.bind(column)
      let offset = 0
      let applicationDateBindings = 0
      // Labelled app-value seam: only this column's Date-to-SQL binding is offset.
      // Global Date, native timers and the engine clock remain unchanged. SQL
      // expressions bypass this mapper, unlike the former two application Dates.
      column.mapToDriverValue = (value) => {
        applicationDateBindings++
        return mapDate(new Date(value.getTime() + offset))
      }
      try {
        await adapter.start()
        for (offset of [-60_000, 0, 60_000, -120_000, 120_000, 0]) {
          for (const branch of ['insert', 'update'] as const) {
            if (branch === 'insert') {
              await adapter.db.execute(
                sql`DELETE FROM duron.clients WHERE client_id = 'clock-offset'`,
              )
            } else {
              // A normal heartbeat may overwrite a legacy future value backwards.
              await adapter.db.execute(sql`
                UPDATE duron.clients SET last_seen_at = now() + interval '1 day'
                WHERE client_id = 'clock-offset'
              `)
            }
            const [before] = await rows<{ us: string }>(
              adapter.db,
              sql`
              SELECT (extract(epoch FROM clock_timestamp()) * 1000000)::bigint::text AS us
            `,
            )
            await adapter.heartbeat()
            const [stored] = await rows<{ seen: string; observed: string; fresh: boolean }>(
              adapter.db,
              sql`
              SELECT (extract(epoch FROM last_seen_at) * 1000000)::bigint::text AS seen,
                (extract(epoch FROM clock_timestamp()) * 1000000)::bigint::text AS observed,
                last_seen_at > now() - interval '15 seconds' AS fresh
              FROM duron.clients WHERE client_id = 'clock-offset'
            `,
            )
            expect(BigInt(stored!.seen)).toBeGreaterThanOrEqual(BigInt(before!.us))
            expect(BigInt(stored!.seen)).toBeLessThanOrEqual(BigInt(stored!.observed))
            expect(stored!.fresh).toBe(true)
          }
        }
        expect(applicationDateBindings).toBe(0)
      } finally {
        column.mapToDriverValue = mapDate
        await adapter.stop().catch(() => undefined)
        const driver = adapter.db.$client
        if (driver.close && !driver.closed) await driver.close()
        await driver.end?.({ timeout: 5 })
        await instance.deleteDb()
      }
    }, 30_000)

    it('uses exact frozen transaction now for both branches rather than statement or commit time', async () => {
      const instance = await factory.create()
      const adapter = instance.adapter as ClockProbe
      adapter.setId('clock-frozen')
      const insert = adapter.db.insert.bind(adapter.db)
      try {
        await adapter.start()
        // Labelled frozen-reference fixture: route only the heartbeat builder to
        // an owned transaction, then invoke the unchanged public heartbeat path.
        await adapter.db.transaction(async (tx) => {
          adapter.db.insert = tx.insert.bind(tx)
          try {
            await tx.execute(sql`SELECT now()`)
            await Bun.sleep(30)
            for (const branch of ['insert', 'update'] as const) {
              if (branch === 'update') {
                await tx.execute(sql`
                  UPDATE duron.clients SET last_seen_at = now() + interval '1 day'
                  WHERE client_id = 'clock-frozen'
                `)
              }
              await adapter.heartbeat()
              const [stored] = await rows<{ exact: boolean; advanced: boolean }>(
                tx,
                sql`
                SELECT last_seen_at = now() AS exact,
                  clock_timestamp() > now() + interval '10 milliseconds' AS advanced
                FROM duron.clients WHERE client_id = 'clock-frozen'
              `,
              )
              expect(stored).toEqual({ exact: true, advanced: true })
            }
          } finally {
            adapter.db.insert = insert
          }
        })
      } finally {
        adapter.db.insert = insert
        await adapter.stop().catch(() => undefined)
        const driver = adapter.db.$client
        if (driver.close && !driver.closed) await driver.close()
        await driver.end?.({ timeout: 5 })
        await instance.deleteDb()
      }
    }, 30_000)

    it('preserves native microsecond freshness equality, owner selection and timeout boundaries', async () => {
      const instance = await factory.create()
      const adapter = instance.adapter as ClockProbe
      adapter.setId('clock-own')
      const execute = adapter.db.execute.bind(adapter.db)
      const transaction = adapter.db.transaction
      const owners = [
        'clock-minus',
        'clock-equal',
        'clock-plus',
        'clock-missing',
        'clock-own',
        null,
      ]
      const ids: string[] = []
      try {
        await adapter.start()
        for (const owner of owners) {
          const id = await adapter.createJob({
            queue: 'clock-boundary',
            groupKey: String(owner),
            input: {},
            timeoutMs: 30_000,
            checksum: 'clock-boundary',
            concurrencyLimit: 1,
            concurrencyStepLimit: 1,
          })
          ids.push(id!)
        }
        for (const timeout of [undefined, 1000, 0]) {
          const milliseconds = timeout ?? 15_000
          // This fixture freezes all predicate references: recovery's statements and
          // its phase transactions join this one. Ordinary recovery is still
          // multi-statement and receives no new snapshot/consistency promise.
          await adapter.db.transaction(async (tx) => {
            adapter.db.execute = tx.execute.bind(tx)
            adapter.db.transaction = (work) => work(tx)
            try {
              for (const [index, owner] of owners.entries()) {
                await tx.execute(sql`
                  UPDATE duron.jobs_active SET status = 'active', client_id = ${owner}, expires_at = NULL
                  WHERE id = ${ids[index]}
                `)
              }
              await tx.execute(sql`DELETE FROM duron.clients`)
              await tx.execute(sql`
                INSERT INTO duron.clients (client_id, last_seen_at) VALUES
                ('clock-minus', now() - (${milliseconds} * interval '1 millisecond') - interval '1 microsecond'),
                ('clock-equal', now() - (${milliseconds} * interval '1 millisecond')),
                ('clock-plus', now() - (${milliseconds} * interval '1 millisecond') + interval '1 microsecond'),
                ('clock-own', now() + interval '1 day')
              `)
              const fractions = await rows<{ client_id: string; delta: string }>(
                tx,
                sql`
                SELECT client_id,
                  (extract(epoch FROM (last_seen_at - (now() - (${milliseconds} * interval '1 millisecond')))) * 1000000)::bigint::text AS delta
                FROM duron.clients WHERE client_id != 'clock-own' ORDER BY client_id
              `,
              )
              expect(fractions).toEqual([
                { client_id: 'clock-equal', delta: '0' },
                { client_id: 'clock-minus', delta: '-1' },
                { client_id: 'clock-plus', delta: '1' },
              ])
              // Only the first successful recovery after start includes the own id,
              // regardless of its liveness; later passes leave own jobs active.
              const ownIncluded = timeout === undefined
              expect(
                await adapter.recoverJobs({
                  checksums: ['clock-boundary'],
                  staleTimeoutMs: timeout,
                }),
              ).toBe(ownIncluded ? 4 : 3)
              const states = await rows<{ id: string; status: string }>(
                tx,
                sql`
                SELECT id, status FROM duron.jobs_active
              `,
              )
              const byId = new Map(states.map((row) => [row.id, row.status]))
              expect(ids.map((id) => byId.get(id))).toEqual([
                'created',
                'created',
                'active',
                'created',
                ownIncluded ? 'created' : 'active',
                'active',
              ])
            } finally {
              adapter.db.execute = execute
              adapter.db.transaction = transaction
            }
          })
        }
      } finally {
        adapter.db.execute = execute
        adapter.db.transaction = transaction
        await adapter.stop().catch(() => undefined)
        const driver = adapter.db.$client
        if (driver.close && !driver.closed) await driver.close()
        await driver.end?.({ timeout: 5 })
        await instance.deleteDb()
      }
    }, 30_000)
  })
}
