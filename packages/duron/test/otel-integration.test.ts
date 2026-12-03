import { describe, expect, it } from 'bun:test'

import {
  type Attributes,
  type AttributeValue,
  type Context,
  context,
  type Span,
  type SpanContext,
  type SpanOptions,
  type SpanStatus,
  TraceFlags,
  type Tracer,
  type TracerProvider as ApiTracerProvider,
  trace,
} from '@opentelemetry/api'
import { resourceFromAttributes } from '@opentelemetry/resources'
import {
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace'
import { z } from 'zod/mini'

import { defineAction } from '../src/action.js'
import { Client, type TelemetryContext as ClientTelemetryContext } from '../src/client.js'
import { JOB_STATUS_COMPLETED } from '../src/constants.js'
import type { TelemetryContext } from '../src/step-manager.js'

import { pgliteFactory } from './adapters.js'

// `duron/client` exports the TelemetryContext type that handlers get as `ctx.telemetry`.
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
const clientTelemetryContextIsHandlerContext: Equal<ClientTelemetryContext, TelemetryContext> = true
void clientTelemetryContextIsHandlerContext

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

interface RecordedSpan {
  name: string
  spanId: string
  traceId: string
  parentSpanId: string | undefined
  scope: string
  recorded: Attributes
  ended: boolean
}

let nextId = 0
function randomHex(length: number): string {
  nextId += 1
  return nextId.toString(16).padStart(length, '0')
}

/**
 * A minimal span written only against the `@opentelemetry/api` interfaces.
 * It keeps its attributes in a private field, so Duron cannot read SDK-specific
 * properties such as `span.attributes`.
 */
class MinimalSpan implements Span {
  readonly #context: SpanContext
  readonly #record: RecordedSpan
  #attributes: Attributes = {}

  constructor(record: RecordedSpan, attributes: Attributes | undefined) {
    this.#record = record
    this.#context = {
      traceId: record.traceId,
      spanId: record.spanId,
      traceFlags: TraceFlags.SAMPLED,
    }
    this.setAttributes(attributes ?? {})
  }

  spanContext(): SpanContext {
    return this.#context
  }
  setAttribute(key: string, value: AttributeValue): this {
    this.#attributes = { ...this.#attributes, [key]: value }
    this.#record.recorded = this.#attributes
    return this
  }
  setAttributes(attributes: Attributes): this {
    for (const [key, value] of Object.entries(attributes)) {
      if (value !== undefined) this.setAttribute(key, value)
    }
    return this
  }
  addEvent(): this {
    return this
  }
  addLink(): this {
    return this
  }
  addLinks(): this {
    return this
  }
  setStatus(_status: SpanStatus): this {
    return this
  }
  updateName(name: string): this {
    this.#record.name = name
    return this
  }
  end(): void {
    this.#record.ended = true
  }
  isRecording(): boolean {
    return !this.#record.ended
  }
  recordException(): void {}
}

/** A minimal tracer provider written only against the `@opentelemetry/api` interfaces. */
function createMinimalProvider() {
  const spans: RecordedSpan[] = []
  const startSpan = (scope: string, name: string, options?: SpanOptions, ctx?: Context) => {
    const parent = trace.getSpanContext(ctx ?? context.active())
    const record: RecordedSpan = {
      name,
      spanId: randomHex(16),
      traceId: parent?.traceId ?? randomHex(32),
      parentSpanId: parent?.spanId,
      scope,
      recorded: {},
      ended: false,
    }
    spans.push(record)
    return new MinimalSpan(record, options?.attributes)
  }
  const provider: ApiTracerProvider = {
    getTracer(scope: string): Tracer {
      return {
        startSpan: (name, options, ctx) => startSpan(scope, name, options, ctx),
        startActiveSpan(name: string, ...args: unknown[]) {
          const fn = args.pop() as (span: Span) => unknown
          const [options, ctx] = args as [SpanOptions | undefined, Context | undefined]
          const span = startSpan(scope, name, options, ctx)
          return context.with(trace.setSpan(ctx ?? context.active(), span), fn, undefined, span)
        },
      } as Tracer
    },
  }
  return { provider, spans }
}

async function waitForRecorded(spans: RecordedSpan[], name: string): Promise<RecordedSpan> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const span = spans.find((s) => s.name === name && s.ended)
    if (span) return span
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`span ${name} was not ended within 5000ms`)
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
    ctx.telemetry.startSpan('action-operation').end()
    const outer = await ctx.step('outer', async ({ step, telemetry }) => {
      const custom = telemetry.startSpan('custom-operation', {
        attributes: { 'custom.input': ctx.input.value },
      })
      custom.setAttribute('custom.output', ctx.input.value * 4)
      custom.end()

      const handlerSpan = telemetry.getTracer('app-library').startSpan('library-operation')
      handlerSpan.end()
      telemetry.getTracer('app-library').startActiveSpan('library-active', (span) => span.end())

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
      tracerProvider: ApiTracerProvider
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
        const libraryActive = await waitForSpan(exporter, 'library-active')
        const actionOperation = await waitForSpan(exporter, 'action-operation')

        const traceId = jobSpan.spanContext().traceId
        for (const span of [outer, inner, custom, library, libraryActive, actionOperation]) {
          expect(span.spanContext().traceId).toBe(traceId)
        }
        expect(parentSpanId(outer)).toBe(jobSpan.spanContext().spanId)
        expect(parentSpanId(inner)).toBe(outer.spanContext().spanId)
        expect(parentSpanId(custom)).toBe(outer.spanContext().spanId)
        expect(parentSpanId(library)).toBe(outer.spanContext().spanId)
        expect(parentSpanId(libraryActive)).toBe(outer.spanContext().spanId)
        expect(parentSpanId(actionOperation)).toBe(jobSpan.spanContext().spanId)
        expect(custom.attributes['custom.input']).toBe(7)
        expect(custom.attributes['custom.output']).toBe(28)
        // getTracer(name) uses the application's provider with that name (instrumentation
        // scope); startSpan uses Duron's tracer.
        expect(library.instrumentationScope.name).toBe('app-library')
        expect(libraryActive.instrumentationScope.name).toBe('app-library')
        expect(custom.instrumentationScope.name).toBe('duron')

        // Handler spans carry the job and step ids of their parent.
        const jobId = jobSpan.attributes['duron.job.id']
        const outerStepId = outer.attributes['duron.step.id']
        expect(outerStepId).toBeString()
        for (const span of [custom, library, libraryActive]) {
          expect(span.attributes['duron.job.id']).toBe(jobId)
          expect(span.attributes['duron.step.id']).toBe(outerStepId)
        }
        expect(actionOperation.attributes['duron.job.id']).toBe(jobId)
        expect(actionOperation.attributes['duron.step.id']).toBeUndefined()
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
        // A false return means another global was already registered: the test would prove nothing.
        expect(trace.setGlobalTracerProvider(global.provider)).toBe(true)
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

describe('OpenTelemetry with a provider that implements only the API', () => {
  it(
    'creates the span hierarchy and propagates job and step ids without SDK internals',
    () =>
      withClients(async (createClient) => {
        const { provider, spans } = createMinimalProvider()
        const client = await createClient({ tracerProvider: provider })

        const { jobId } = await runJob(client, 'stepAction', 5)

        const jobSpan = await waitForRecorded(spans, 'job:step-action')
        const outer = await waitForRecorded(spans, 'step:outer')
        const inner = await waitForRecorded(spans, 'step:inner')
        const custom = await waitForRecorded(spans, 'custom-operation')
        const library = await waitForRecorded(spans, 'library-operation')
        const libraryActive = await waitForRecorded(spans, 'library-active')
        const actionOperation = await waitForRecorded(spans, 'action-operation')

        expect(jobSpan.scope).toBe('duron')
        expect(jobSpan.recorded['duron.job.id']).toBe(jobId)
        expect(jobSpan.parentSpanId).toBeUndefined()
        expect(outer.parentSpanId).toBe(jobSpan.spanId)
        expect(inner.parentSpanId).toBe(outer.spanId)
        for (const span of [custom, library, libraryActive]) {
          expect(span.parentSpanId).toBe(outer.spanId)
          expect(span.traceId).toBe(jobSpan.traceId)
          expect(span.recorded['duron.job.id']).toBe(jobId)
          expect(span.recorded['duron.step.id']).toBe(outer.recorded['duron.step.id'])
        }
        expect(outer.recorded['duron.step.id']).toBeString()
        expect(actionOperation.parentSpanId).toBe(jobSpan.spanId)
        expect(actionOperation.recorded['duron.job.id']).toBe(jobId)
        expect(actionOperation.recorded['duron.step.id']).toBeUndefined()
      }),
    { timeout: 60_000 },
  )
})

describe('Telemetry option validation', () => {
  it.each([
    ['an old traceExporter config', { traceExporter: {} }],
    ['an empty telemetry object', {}],
    ['a tracerProvider without getTracer', { tracerProvider: {} }],
    [
      'a tracerProvider with removed options',
      { tracerProvider: trace.getTracerProvider(), serviceName: 'x' },
    ],
  ])('throws a migration error for %s', async (_case, telemetry) => {
    const { adapter, deleteDb } = await pgliteFactory.create({})
    try {
      expect(
        () =>
          new Client({
            database: adapter,
            actions,
            telemetry: telemetry as any,
            logger: 'error',
          }),
      ).toThrow(/telemetry\.tracerProvider.*migration-from-traceexporter/s)
    } finally {
      await deleteDb()
    }
  })
})
