import { describe, expect, it } from 'bun:test'

import { trace } from '@opentelemetry/api'
import { resourceFromAttributes } from '@opentelemetry/resources'
import {
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace'
import { z } from 'zod/mini'

import { defineAction } from '../src/action.js'
import { Client } from '../src/client.js'
import { JOB_STATUS_COMPLETED } from '../src/constants.js'

import { pgliteFactory } from './adapters.js'

/**
 * The application owns the OpenTelemetry SDK. It builds a provider with its own
 * Resource and exporter, and passes that provider to Duron.
 */
function createAppTelemetry(serviceName: string) {
  const exporter = new InMemorySpanExporter()
  const provider = new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': serviceName }),
    spanProcessors: [new SimpleSpanProcessor({ exporter })],
  })
  return { exporter, provider }
}

/**
 * The job span ends after the job is completed in the database, so it can end
 * after waitForJob() resolves. Poll the exporter until the span is available.
 */
async function waitForSpan(
  exporter: InMemorySpanExporter,
  name: string,
  timeoutMs = 5_000,
): Promise<ReadableSpan> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const span = exporter.getFinishedSpans().find((s) => s.name === name)
    if (span) return span
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`span ${name} was not exported within ${timeoutMs}ms`)
}

function parentSpanId(span: ReadableSpan): string | undefined {
  return span.parentSpanContext?.spanId
}

const simpleAction = defineAction()({
  name: 'simple-action',
  version: '1.0.0',
  input: z.object({ value: z.number() }),
  output: z.object({ result: z.number() }),
  handler: async (ctx) => {
    return { result: ctx.input.value * 2 }
  },
})

const stepAction = defineAction()({
  name: 'step-action',
  version: '1.0.0',
  input: z.object({ value: z.number() }),
  output: z.object({ result: z.number() }),
  handler: async (ctx) => {
    const outer = await ctx.step('outer', async ({ step, telemetry }) => {
      const custom = telemetry.startSpan('custom-operation', {
        attributes: { 'custom.input': ctx.input.value },
      })
      custom.setAttribute('custom.output', ctx.input.value * 4)
      custom.end()

      const handlerSpan = telemetry.getTracer('app-library').startSpan('library-operation')
      handlerSpan.end()

      return step('inner', async () => ({ multiplied: ctx.input.value * 2 }))
    })
    return { result: outer.multiplied }
  },
})

const actions = { simpleAction, stepAction }

/**
 * Tests in this file run concurrently (`bun test --concurrent`), so each test
 * owns its clients and databases and cleans up only those.
 */
async function withClients(
  fn: (
    createClient: (telemetry?: {
      tracerProvider: TracerProvider
    }) => Promise<Client<typeof actions>>,
  ) => Promise<void>,
) {
  const clients: Client<typeof actions>[] = []
  const cleanups: (() => Promise<void>)[] = []
  try {
    await fn(async (telemetry) => {
      const { adapter, deleteDb } = await pgliteFactory.create({})
      cleanups.push(deleteDb)
      const client = new Client({
        database: adapter,
        actions,
        telemetry,
        syncPattern: false,
        recoverJobsOnStart: false,
        logger: 'error',
      })
      clients.push(client)
      await client.start()
      return client
    })
  } finally {
    await Promise.all(clients.map((client) => client.stop()))
    await Promise.all(cleanups.map((cleanup) => cleanup()))
  }
}

async function runJob(client: Client<typeof actions>, name: keyof typeof actions, value: number) {
  const jobId = await client.runAction(name, { value })
  await client.fetch()
  const job = await client.waitForJob(jobId)
  expect(job?.status).toBe(JOB_STATUS_COMPLETED)
  return { jobId, job }
}

describe('OpenTelemetry with an application tracer provider', () => {
  it(
    'exports job spans through the application exporter with the application resource',
    () =>
      withClients(async (createClient) => {
        const { exporter, provider } = createAppTelemetry('app-service')
        const client = await createClient({ tracerProvider: provider })

        const { jobId } = await runJob(client, 'simpleAction', 5)

        const jobSpan = await waitForSpan(exporter, 'job:simple-action')
        expect(jobSpan.attributes['duron.job.id']).toBe(jobId)
        expect(jobSpan.attributes['duron.action.name']).toBe('simple-action')
        expect(jobSpan.instrumentationScope.name).toBe('duron')
        // Duron does not create a Resource: the span carries the application's Resource.
        expect(jobSpan.resource.attributes['service.name']).toBe('app-service')
        expect(parentSpanId(jobSpan)).toBeUndefined()
      }),
    { timeout: 60_000 },
  )

  it(
    'keeps the parent/child hierarchy of job, steps, nested steps and handler spans',
    () =>
      withClients(async (createClient) => {
        const { exporter, provider } = createAppTelemetry('app-service')
        const client = await createClient({ tracerProvider: provider })

        const { job } = await runJob(client, 'stepAction', 7)
        expect(job?.output).toEqual({ result: 14 })

        const jobSpan = await waitForSpan(exporter, 'job:step-action')
        const outer = await waitForSpan(exporter, 'step:outer')
        const inner = await waitForSpan(exporter, 'step:inner')
        const custom = await waitForSpan(exporter, 'custom-operation')
        const library = await waitForSpan(exporter, 'library-operation')

        const traceId = jobSpan.spanContext().traceId
        for (const span of [outer, inner, custom, library]) {
          expect(span.spanContext().traceId).toBe(traceId)
        }
        expect(parentSpanId(outer)).toBe(jobSpan.spanContext().spanId)
        expect(parentSpanId(inner)).toBe(outer.spanContext().spanId)
        expect(parentSpanId(custom)).toBe(outer.spanContext().spanId)
        expect(parentSpanId(library)).toBe(outer.spanContext().spanId)
        expect(custom.attributes['custom.input']).toBe(7)
        expect(custom.attributes['custom.output']).toBe(28)
      }),
    { timeout: 60_000 },
  )

  it(
    'keeps two clients with different providers isolated',
    () =>
      withClients(async (createClient) => {
        const a = createAppTelemetry('service-a')
        const b = createAppTelemetry('service-b')
        const clientA = await createClient({ tracerProvider: a.provider })
        const clientB = await createClient({ tracerProvider: b.provider })

        const [jobA, jobB] = await Promise.all([
          runJob(clientA, 'simpleAction', 1),
          runJob(clientB, 'simpleAction', 2),
        ])

        const spanA = await waitForSpan(a.exporter, 'job:simple-action')
        const spanB = await waitForSpan(b.exporter, 'job:simple-action')
        expect(spanA.attributes['duron.job.id']).toBe(jobA.jobId)
        expect(spanB.attributes['duron.job.id']).toBe(jobB.jobId)
        expect(spanA.resource.attributes['service.name']).toBe('service-a')
        expect(spanB.resource.attributes['service.name']).toBe('service-b')

        const idsA = a.exporter.getFinishedSpans().map((s) => s.attributes['duron.job.id'])
        const idsB = b.exporter.getFinishedSpans().map((s) => s.attributes['duron.job.id'])
        expect(idsA).not.toContain(jobB.jobId)
        expect(idsB).not.toContain(jobA.jobId)
      }),
    { timeout: 60_000 },
  )
})

describe('OpenTelemetry without a telemetry option', () => {
  it(
    'produces no spans, even when the application registered a global provider',
    () =>
      withClients(async (createClient) => {
        const global = createAppTelemetry('global-service')
        trace.setGlobalTracerProvider(global.provider)
        try {
          const client = await createClient()
          expect(client.tracer.startSpan('probe').isRecording()).toBe(false)

          const { job } = await runJob(client, 'stepAction', 3)
          expect(job?.output).toEqual({ result: 6 })

          await global.provider.forceFlush()
          expect(global.exporter.getFinishedSpans()).toEqual([])
        } finally {
          trace.disable()
        }
      }),
    { timeout: 60_000 },
  )
})
