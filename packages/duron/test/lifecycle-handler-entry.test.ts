import { describe, expect, it } from 'bun:test'

import postgres from 'postgres'

import { defineAction } from '../src/action.js'
import { Client } from '../src/client.js'
import { lifecycleFor } from '../src/lifecycle.js'

import { pgliteFactory, postgresFactory } from './adapters.js'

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
