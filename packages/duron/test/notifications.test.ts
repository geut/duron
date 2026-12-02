import { describe, expect, it, spyOn } from 'bun:test'

import type { PGlite } from '@electric-sql/pglite'
import { identifier, query as templateQuery } from '@electric-sql/pglite/template'
import pino from 'pino'
import postgres from 'postgres'

import { lifecycleFor } from '../src/lifecycle.js'

import { type Adapter, pgliteFactory, postgresFactory } from './adapters.js'

const noop = () => {}

type Row = Record<string, unknown>
type Mutation = 'createJob' | 'retryJob' | 'completeJob' | 'failJob' | 'cancelJob' | 'timeTravelJob'
type MutationHooks = { [K in Mutation as `_${K}`]: Adapter[K] }
type NotificationProbe = Adapter &
  MutationHooks & {
    _close: () => Promise<void>
    _notify: (event: string, data: unknown) => Promise<void>
    _listen: (
      event: string,
      callback: (payload: string) => void,
    ) => Promise<{ unlisten: () => void | Promise<void> }>
    db: {
      $client: {
        notify?: (channel: string, payload: string) => PromiseLike<unknown>
        query?: PGlite['query']
        unsafe?: (text: string, params?: unknown[]) => PromiseLike<Row[]>
      }
    }
  }

function captureErrors(adapter: Adapter) {
  const reports: unknown[] = []
  const logger = pino({ level: 'silent' })
  logger.error = (fields: unknown) => {
    reports.push(fields)
  }
  adapter.setLogger(logger)
  return reports
}

// Approved concrete-driver seam: intercept ONLY notification submission, never
// mutation SQL. Real database reads and callbacks remain independent observations.
function interceptSubmission(
  adapter: NotificationProbe,
  submit: (channel: string, payload: string, native: () => Promise<unknown>) => Promise<unknown>,
) {
  const driver = adapter.db.$client
  if (driver.notify) {
    const notify = driver.notify
    driver.notify = (channel, payload) =>
      submit(channel, payload, async () => notify.call(driver, channel, payload))
    return () => {
      driver.notify = notify
    }
  }
  const query = driver.query!
  driver.query = ((...args: Parameters<PGlite['query']>) => {
    const [text, params] = args
    if (text === 'SELECT pg_notify($1, $2)') {
      return submit(params![0] as string, params![1] as string, () => query.apply(driver, args))
    }
    return query.apply(driver, args)
  }) as PGlite['query']
  return () => {
    driver.query = query
  }
}

it('keeps the escaped-listen-map control discriminating with the installed PGLite identifier helper', async () => {
  const instance = await pgliteFactory.create({ schema: 'Quote"Name', migrateOnStart: false })
  const adapter = instance.adapter as NotificationProbe
  adapter.setId('pglite-rejected-candidates')
  const engine = adapter.db.$client as PGlite
  const channel = 'Quote"Name.event'
  const oldCalls: string[] = []
  const selectedCalls: string[] = []
  const nativeCalls: string[] = []
  const off = engine.onNotification((received, payload) => {
    if (received === channel) nativeCalls.push(payload)
  })
  let selected: { unlisten: () => void | Promise<void> } | undefined
  try {
    // PGlite 0.3 left `"` unescaped here (42601); 0.5.16+ escapes it. Duron quotes channel names
    // itself, so its behaviour below must hold either way.
    const candidate = templateQuery`LISTEN ${identifier`${channel}`}`
    await engine.query(candidate.query, candidate.params)
    await engine.query(`UNLISTEN ${candidate.query.slice('LISTEN '.length)}`)
    const quoted = (
      await engine.query<{ identifier: string }>('SELECT quote_ident($1) AS identifier', [channel])
    ).rows[0]!.identifier
    const oldUnlisten = await engine.listen(quoted, (payload) => oldCalls.push(payload))
    selected = await adapter._listen('event', (payload) => selectedCalls.push(payload))
    await adapter._notify('event', { jobId: 'native-control' })
    expect(nativeCalls).toEqual(['{"jobId":"native-control"}'])
    expect(selectedCalls).toEqual(nativeCalls)
    expect(oldCalls).toEqual([]) // SQL subscription exists, but old map key disagrees.
    await oldUnlisten()
    // The installed map path can fulfill without releasing the native channel.
    expect(
      (await engine.query<{ channel: string }>('SELECT pg_listening_channels() AS channel')).rows,
    ).toEqual([{ channel }])
    await selected.unlisten()
    expect((await engine.query('SELECT pg_listening_channels()')).rows).toEqual([])
  } finally {
    off()
    await selected?.unlisten()
    await adapter.stop()
    expect(engine.closed).toBe(true)
    await instance.deleteDb()
  }
})

const jobOptions = {
  queue: 'notification-test',
  groupKey: 'notification-test',
  input: {},
  timeoutMs: 30_000,
  checksum: 'notification-test',
  concurrencyLimit: 1,
  concurrencyStepLimit: 1,
}

for (const factory of [
  pgliteFactory,
  ...(process.env['POSTGRES_TEST'] === 'true' ? [postgresFactory] : []),
]) {
  describe(`Notifications with ${factory.name}`, () => {
    for (const method of [
      'createJob',
      'retryJob',
      'completeJob',
      'failJob',
      'cancelJob',
      'timeTravelJob',
    ] as const) {
      for (const schedule of ['before delivery', 'after delivery'] as const) {
        it(`preserves ${method} result and committed state on rejected reply ${schedule}, without replay`, async () => {
          const instance = await factory.create()
          const adapter = instance.adapter as NotificationProbe
          adapter.setId('mutation-reply-fault')
          const reports = captureErrors(adapter)
          const observer =
            factory.name === 'postgres' ? postgres(instance.connectionUrl, { max: 1 }) : null
          const readState = async (id: string) => {
            const statement =
              'SELECT id, status FROM duron.jobs_active WHERE id = $1 UNION ALL SELECT id, status FROM duron.jobs_archive WHERE id = $1'
            return observer
              ? [...(await observer.unsafe(statement, [id]))]
              : (await adapter.db.$client.query!<Row>(statement, [id])).rows
          }
          const failure = new Error(`injected rejected reply ${schedule}`)
          let restore = noop
          let hook: ReturnType<typeof spyOn> | undefined
          let attempts = 0
          let notifiedId = ''
          let committed: Row[] = []
          let timer: ReturnType<typeof setTimeout> | undefined
          try {
            await adapter.start()
            let jobId: string | null = null
            let stepId = ''
            if (method !== 'createJob') {
              jobId = await adapter.createJob(jobOptions)
              expect((await adapter.fetch({ batch: 1 })).map((job) => job.id)).toEqual([jobId!])
              if (method === 'timeTravelJob') {
                const step = await adapter.createOrRecoverJobStep({
                  jobId: jobId!,
                  name: 'target',
                  timeoutMs: 30_000,
                  retriesLimit: 3,
                })
                expect(step).not.toBeNull()
                stepId = step!.id
                expect(await adapter.completeJobStep({ stepId, output: { retained: true } })).toBe(
                  true,
                )
                expect(
                  await adapter.completeJob({ jobId: jobId!, output: { retained: true } }),
                ).toBe(true)
              }
              if (method === 'retryJob')
                expect(
                  await adapter.failJob({ jobId: jobId!, error: { message: 'retry fixture' } }),
                ).toBe(true)
            }
            const terminal =
              method === 'completeJob'
                ? 'completed'
                : method === 'failJob'
                  ? 'failed'
                  : method === 'cancelJob'
                    ? 'cancelled'
                    : null
            const event = terminal ? 'job-status-changed' : 'job-available'
            const received = Promise.withResolvers<unknown>()
            const deliveries: unknown[] = []
            // Install a new native handle after fixture notifications have settled.
            // It observes actual delivery, not a successful submission reply.
            const listen = adapter._listen.bind(adapter)
            const handle = await listen(event, (payload) => {
              const value: unknown = JSON.parse(payload)
              deliveries.push(value)
              received.resolve(value)
            })
            try {
              hook = spyOn(adapter, `_${method}`)
              restore = interceptSubmission(adapter, async (channel, payload, native) => {
                attempts++
                const decoded = JSON.parse(payload) as { jobId: string }
                notifiedId = decoded.jobId
                committed = await readState(notifiedId)
                expect(committed).toEqual([{ id: notifiedId, status: terminal ?? 'created' }])
                expect(channel).toBe(`duron.${event}`)
                const expected = terminal
                  ? { jobId: notifiedId, status: terminal, clientId: 'mutation-reply-fault' }
                  : { jobId: notifiedId }
                expect(decoded).toEqual(expected)
                if (schedule === 'after delivery') {
                  await native()
                  expect(
                    await Promise.race([
                      received.promise,
                      new Promise((_, reject) => {
                        timer = setTimeout(
                          () => reject(new Error('Native delivery not observed')),
                          2_000,
                        )
                      }),
                    ]),
                  ).toEqual(expected)
                }
                throw failure
              })
              const result =
                method === 'createJob'
                  ? await adapter.createJob(jobOptions)
                  : method === 'retryJob'
                    ? await adapter.retryJob({ jobId: jobId! })
                    : method === 'completeJob'
                      ? await adapter.completeJob({ jobId: jobId!, output: { saved: true } })
                      : method === 'failJob'
                        ? await adapter.failJob({
                            jobId: jobId!,
                            error: { message: 'saved failure' },
                          })
                        : method === 'cancelJob'
                          ? await adapter.cancelJob({ jobId: jobId! })
                          : await adapter.timeTravelJob({ jobId: jobId!, stepId })
              expect(result).toBe(
                method === 'createJob' || method === 'retryJob' ? notifiedId : true,
              )
              expect(await readState(notifiedId)).toEqual(committed)
              expect(await adapter.getJobById(notifiedId)).toMatchObject({
                id: notifiedId,
                status: terminal ?? 'created',
              })
              expect(hook).toHaveBeenCalledTimes(1)
              expect(attempts).toBe(1)
              expect(deliveries).toHaveLength(schedule === 'after delivery' ? 1 : 0)
              expect(reports).toHaveLength(1)
              expect(reports[0]).toMatchObject({
                err: failure,
                stage: 'submission',
                jobId: notifiedId,
                mutationResult: 'unchanged',
                delivery: 'unconfirmed',
              })
              expect(reports[0]).not.toHaveProperty('data')
            } finally {
              restore()
              hook?.mockRestore()
              await handle.unlisten()
            }
          } finally {
            clearTimeout(timer)
            restore()
            hook?.mockRestore()
            await adapter.stop()
            await observer?.end({ timeout: 5 })
            await instance.deleteDb()
          }
        })
      }
    }

    for (const withLogger of [true, false]) {
      it(`catches preparation failure after real cancellation (logger ${withLogger})`, async () => {
        const instance = await factory.create()
        const adapter = instance.adapter as NotificationProbe
        adapter.setId('preparation-fault')
        const reports = withLogger ? captureErrors(adapter) : []
        const notify = adapter._notify.bind(adapter)
        const failure = new Error('injected JSON preparation failure')
        let attempts = 0
        let restore = noop
        try {
          const jobId = await adapter.createJob(jobOptions)
          restore = interceptSubmission(adapter, async () => {
            attempts++
            throw new Error('Unexpected submission')
          })
          adapter._notify = async (event, data) => {
            expect(await adapter.getJobById(jobId!)).toMatchObject({ status: 'cancelled' })
            // Fault only JSON preparation; preserve built-in dispatch and payload IDs.
            await notify(event, {
              ...(data as object),
              toJSON() {
                throw failure
              },
            })
          }
          expect(await adapter.cancelJob({ jobId: jobId! })).toBe(true)
          expect(await adapter.getJobById(jobId!)).toMatchObject({ status: 'cancelled' })
          expect(attempts).toBe(0)
          expect(reports).toHaveLength(withLogger ? 1 : 0)
          if (withLogger)
            expect(reports[0]).toMatchObject({
              err: failure,
              stage: 'preparation',
              jobId,
              delivery: 'unconfirmed',
              mutationResult: 'unchanged',
            })
        } finally {
          adapter._notify = notify
          restore()
          await adapter.stop()
          await instance.deleteDb()
        }
      })
    }

    it('preserves false/null, mutation/schema failures and custom override dispatch outside transport policy', async () => {
      const instance = await factory.create()
      const adapter = instance.adapter as NotificationProbe
      adapter.setId('wrapper-contracts')
      const failure = new Error('outside built-in emission policy')
      const notify = adapter._notify.bind(adapter)
      let attempts = 0
      adapter._notify = async () => {
        attempts++
        throw failure
      }
      try {
        await adapter.start()
        const jobId = crypto.randomUUID()
        expect(await adapter.completeJob({ jobId, output: {} })).toBe(false)
        expect(await adapter.failJob({ jobId, error: { message: 'missing' } })).toBe(false)
        expect(await adapter.cancelJob({ jobId })).toBe(false)
        expect(await adapter.retryJob({ jobId })).toBeNull()
        expect(await adapter.timeTravelJob({ jobId, stepId: crypto.randomUUID() })).toBe(false)
        // Built-in INSERT normally returns an ID; null/invalid/throwing hook
        // controls explicitly test the public extension/result-validation boundary.
        const hook = spyOn(adapter, '_createJob')
        try {
          hook.mockResolvedValueOnce(null)
          expect(await adapter.createJob(jobOptions)).toBeNull()
          hook.mockResolvedValueOnce(undefined as never)
          await expect(adapter.createJob(jobOptions)).rejects.toThrow()
          hook.mockRejectedValueOnce(failure)
          await expect(adapter.createJob(jobOptions)).rejects.toBe(failure)
          await expect(
            adapter.createJob({ ...jobOptions, queue: undefined as never }),
          ).rejects.toThrow()
          expect(hook).toHaveBeenCalledTimes(3)
          expect(attempts).toBe(0)
        } finally {
          hook.mockRestore()
        }
        // A custom notification override still controls its own failure contract.
        await expect(adapter.createJob(jobOptions)).rejects.toBe(failure)
        expect(attempts).toBe(1)
      } finally {
        adapter._notify = notify
        await adapter.stop()
        await instance.deleteDb()
      }
    })

    it('does not shield a throwing custom error logger', async () => {
      const instance = await factory.create()
      const adapter = instance.adapter as NotificationProbe
      adapter.setId('logger-fault')
      const failure = new Error('custom logger failure')
      const logger = pino({ level: 'silent' })
      let restore = noop
      try {
        const jobId = await adapter.createJob(jobOptions)
        logger.error = () => {
          throw failure
        }
        adapter.setLogger(logger)
        restore = interceptSubmission(adapter, async () => {
          throw new Error('transport failure')
        })
        await expect(adapter.cancelJob({ jobId: jobId! })).rejects.toBe(failure)
        expect(await adapter.getJobById(jobId!)).toMatchObject({ status: 'cancelled' })
      } finally {
        restore()
        await adapter.stop()
        await instance.deleteDb()
      }
    })

    it('delivers exact configured channels, preserves duplicate callbacks and releases owned native resources', async () => {
      // Protected transport fixture, NOT a claim of custom-schema migrations.
      const schema = `MiX.'".λ`
      const instance = await factory.create({ schema, migrateOnStart: false })
      const adapter = instance.adapter as NotificationProbe
      adapter.setId('native-channel-control')
      const observer =
        factory.name === 'postgres' ? postgres(instance.connectionUrl, { max: 1 }) : null
      const first: string[] = []
      const second: string[] = []
      const unrelated: string[] = []
      const handles: { unlisten: () => void | Promise<void> }[] = []
      let primary: { error: unknown } | undefined
      let released = false
      const delivery = async (data: unknown, event = 'Exact.Event') => {
        const received = Promise.withResolvers<void>()
        const barrier = await adapter._listen(event, () => received.resolve())
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await adapter._notify(event, data)
          await Promise.race([
            received.promise,
            new Promise((_, reject) => {
              timer = setTimeout(
                () => reject(new Error('Missing native exact-channel delivery')),
                2_000,
              )
            }),
          ])
        } finally {
          clearTimeout(timer)
          await barrier.unlisten()
        }
      }
      try {
        const a = await adapter._listen('Exact.Event', (payload) => first.push(payload))
        const b = await adapter._listen('Exact.Event', (payload) => second.push(payload))
        const other = await adapter._listen('exact.event', (payload) => unrelated.push(payload))
        handles.push(a, b, other)
        if (observer) {
          // Force a query connection as well as the real dedicated LISTEN pool.
          await adapter.db.$client.unsafe!('SELECT 1')
          const sessions =
            await observer`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'`
          expect(sessions.length).toBeGreaterThanOrEqual(2)
        } else {
          const rows = (
            await adapter.db.$client.query!<{ channel: string }>(
              'SELECT pg_listening_channels() AS channel',
            )
          ).rows
          expect(rows.map((row) => row.channel)).toContain(`${schema}.Exact.Event`)
          expect(rows.map((row) => row.channel)).toContain(`${schema}.exact.event`)
        }
        await delivery({ jobId: 'unrelated' }, 'exact.event')
        expect(first).toEqual([])
        expect(second).toEqual([])
        const payload = { jobId: `O'Reilly."λ`, status: 'completed', clientId: `Case.'".λ` }
        await delivery(payload)
        expect(first).toEqual([JSON.stringify(payload)])
        expect(second).toEqual(first)
        expect(unrelated).toEqual(['{"jobId":"unrelated"}'])
        await a.unlisten()
        await a.unlisten()
        await delivery({ jobId: 'second' })
        expect(first).toHaveLength(1)
        expect(second).toHaveLength(2)
        await b.unlisten()
        // Re-register only an observer: native delivery proves old callbacks were
        // removed, not merely hidden by an unsubscribed channel.
        await delivery({ jobId: 'observer only' })
        expect(first).toHaveLength(1)
        expect(second).toHaveLength(2)
        if (!observer) {
          const rows = (
            await adapter.db.$client.query!<{ channel: string }>(
              'SELECT pg_listening_channels() AS channel',
            )
          ).rows
          expect(rows.map((row) => row.channel)).not.toContain(`${schema}.Exact.Event`)
          expect(rows.map((row) => row.channel)).toContain(`${schema}.exact.event`)
        }
      } catch (error) {
        primary = { error }
      }
      // Same immediate post-stop session check; the observer is always closed, the database is
      // dropped only after that check passes, and no cleanup failure replaces the body failure.
      const failures: unknown[] = primary ? [primary.error] : []
      try {
        for (const handle of handles) await handle.unlisten()
        await adapter.stop()
        if (observer) {
          expect(
            await observer`SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend'`,
          ).toHaveLength(0)
        }
        released = true
      } catch (error) {
        failures.push(error)
      }
      await observer?.end({ timeout: 5 }).catch((error: unknown) => failures.push(error))
      if (released) await instance.deleteDb().catch((error: unknown) => failures.push(error))
      if (failures.length === 1) throw failures[0]
      if (failures.length > 1) throw new AggregateError(failures, 'Test or cleanup failed')
    })

    it.each(['a'.repeat(57), `${'λ'.repeat(28)}a`])(
      'preserves native byte limits without truncation or replay: %s',
      async (event) => {
        const instance = await factory.create({ migrateOnStart: false })
        const adapter = instance.adapter as NotificationProbe
        adapter.setId('native-byte-limits')
        const reports = captureErrors(adapter)
        const encoder = new TextEncoder()
        // duron. is six bytes; both ASCII and Unicode full channels are 63 bytes.
        const deliveries: string[] = []
        const received = Promise.withResolvers<void>()
        const handle = await adapter._listen(event, (payload) => {
          deliveries.push(payload)
          received.resolve()
        })
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          const data = { jobId: 'x'.repeat(7987) }
          expect(encoder.encode(JSON.stringify(data))).toHaveLength(7999)
          expect(encoder.encode(`duron.${event}`)).toHaveLength(63)
          await adapter._notify(event, data)
          await Promise.race([
            received.promise,
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error('Missing 7999-byte payload')), 2_000)
            }),
          ])
          expect(deliveries).toEqual([JSON.stringify(data)])
          expect(reports).toEqual([])
          await adapter._notify(`${event}a`, { jobId: '64 byte channel' })
          const unicodeEvent = 'λ'.repeat(30) // prefix6 +60 =66 bytes, not36 characters.
          expect(encoder.encode(`duron.${unicodeEvent}`)).toHaveLength(66)
          await adapter._notify(unicodeEvent, { jobId: '66 byte channel' })
          await adapter._notify(event, { jobId: 'x'.repeat(7988) })
          expect(reports).toHaveLength(3)
          for (const report of reports) {
            expect(report).toMatchObject({
              stage: 'submission',
              delivery: 'unconfirmed',
              mutationResult: 'unchanged',
            })
            expect(report).not.toHaveProperty('data')
            expect((report as { err: { code: string } }).err.code).toBe('22023')
          }
          expect(deliveries).toHaveLength(1)
        } finally {
          clearTimeout(timer)
          await handle.unlisten()
          await adapter.stop()
          await instance.deleteDb()
        }
      },
    )

    it('awaits a stuck issued hint and retains actual-work accounting through the shared drain deadline', async () => {
      const instance = await factory.create()
      const adapter = instance.adapter as NotificationProbe
      adapter.setId('pending-notification')
      // The drain waits its whole budget: a short one keeps the test fast.
      lifecycleFor(adapter).shutdownTimeout = 300
      const reports = captureErrors(adapter)
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const failure = new Error('injected late notification reply failure')
      const close = adapter._close.bind(adapter)
      let restore = noop
      let operation: Promise<boolean> | undefined
      let settled = false
      let attempts = 0
      let closes = 0
      let livenessAtClose: Row[] = []
      try {
        const jobId = await adapter.createJob(jobOptions)
        await adapter.heartbeat()
        restore = interceptSubmission(adapter, async (_channel, _payload, native) => {
          attempts++
          await native()
          entered.resolve()
          await release.promise
          throw failure
        })
        adapter._close = async () => {
          closes++
          const driver = adapter.db.$client
          const statement = 'SELECT client_id AS id FROM duron.clients WHERE client_id = $1'
          livenessAtClose = driver.query
            ? (await driver.query<Row>(statement, ['pending-notification'])).rows
            : [...(await driver.unsafe!(statement, ['pending-notification']))]
          await close()
        }
        operation = adapter.cancelJob({ jobId: jobId! }).finally(() => {
          settled = true
        })
        void operation.catch(() => undefined)
        let admissionTimer: ReturnType<typeof setTimeout> | undefined
        try {
          await Promise.race([
            entered.promise,
            new Promise((_, reject) => {
              admissionTimer = setTimeout(
                () => reject(new Error('Notification was not issued')),
                2_000,
              )
            }),
          ])
        } finally {
          clearTimeout(admissionTimer)
        }
        expect(await adapter.getJobById(jobId!)).toMatchObject({ status: 'cancelled' })
        expect(settled).toBe(false)
        const started = performance.now()
        const stopped = await adapter.stop().catch((error: unknown) => error)
        expect(stopped).toBeInstanceOf(AggregateError)
        expect(
          (stopped as AggregateError).errors.some((error) =>
            String(error).includes('admitted-work drain exceeded the shutdown timeout (300 ms)'),
          ),
        ).toBe(true)
        expect(performance.now() - started).toBeGreaterThanOrEqual(250)
        expect(closes).toBe(1)
        expect(livenessAtClose).toEqual([{ id: 'pending-notification' }])
        expect(settled).toBe(false)
        release.resolve()
        expect(await operation).toBe(true)
        expect(attempts).toBe(1)
        expect(reports).toHaveLength(1)
        expect(reports[0]).toMatchObject({
          err: failure,
          stage: 'submission',
          mutationResult: 'unchanged',
          delivery: 'unconfirmed',
        })
        // Actual late settlement does not retroactively release liveness on a
        // closed resource or convert the earlier incomplete stop into success.
        await expect(adapter.stop()).rejects.toThrow()
        expect(closes).toBe(1)
      } finally {
        release.resolve()
        await operation?.catch(() => undefined)
        restore()
        adapter._close = close
        await adapter.stop().catch(() => undefined)
        await instance.deleteDb()
      }
    }, 20_000)

    it('preserves a committed cancellation when submission throws synchronously', async () => {
      const instance = await factory.create()
      const adapter = instance.adapter as NotificationProbe
      adapter.setId('sync-notification-fault')
      const reports = captureErrors(adapter)
      const failure = new Error('injected synchronous notification submission')
      let attempts = 0
      let restore = noop
      try {
        const jobId = await adapter.createJob(jobOptions)
        restore = interceptSubmission(adapter, () => {
          attempts++
          throw failure
        })
        expect(await adapter.cancelJob({ jobId: jobId! })).toBe(true)
        expect(await adapter.getJobById(jobId!)).toMatchObject({ status: 'cancelled' })
        expect(attempts).toBe(1)
        expect(reports).toHaveLength(1)
        expect(reports[0]).toMatchObject({
          err: failure,
          backend: factory.name === 'postgres' ? 'PostgresAdapter' : 'PGLiteAdapter',
          event: 'job-status-changed',
          channel: 'duron.job-status-changed',
          stage: 'submission',
          jobId,
          clientId: 'sync-notification-fault',
          mutationResult: 'unchanged',
          delivery: 'unconfirmed',
        })
        expect(reports[0]).not.toHaveProperty('data')
      } finally {
        restore()
        await adapter.stop()
        await instance.deleteDb()
      }
    })
    it('delivers the unchanged terminal payload with a quote-bearing public adapter ID', async () => {
      const instance = await factory.create()
      const adapter: Adapter = instance.adapter
      const clientId = `O'Reilly."Mixed.λ`
      adapter.setId(clientId)
      const received = Promise.withResolvers<unknown>()
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const jobId = await adapter.createJob(jobOptions)
        adapter.on('job-status-changed', (payload) => received.resolve(payload))
        expect(await adapter.cancelJob({ jobId: jobId! })).toBe(true)
        expect(await adapter.getJobById(jobId!)).toMatchObject({ status: 'cancelled' })
        expect(
          await Promise.race([
            received.promise,
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error('No terminal hint received')), 2_000)
            }),
          ]),
        ).toEqual({ jobId, status: 'cancelled', clientId })
      } finally {
        clearTimeout(timer)
        await adapter.stop()
        await instance.deleteDb()
      }
    })
  })
}
