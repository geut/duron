# ADR 0002: Depend Only on the OpenTelemetry API

## Status

Accepted. Supersedes the `traceExporter` configuration of [ADR 0001](0001-remove-local-span-storage.md).

## Context

Duron created its own `NodeTracerProvider` from `telemetry: { traceExporter, serviceName, batchDelayMs }`. For this it had runtime dependencies on `@opentelemetry/resources`, `@opentelemetry/sdk-trace-base`, `@opentelemetry/sdk-trace-node` and `@opentelemetry/semantic-conventions`, and it pinned `@opentelemetry/api` to `>=1.9.0 <1.10.0`.

This had these problems:

- Users were locked to Duron's SDK versions. The trace SDK 2.x requires `@opentelemetry/api` lower than 1.10, and SDK 3.x (`@opentelemetry/sdk-trace`, `@opentelemetry/resources` 3) requires 1.10 or later. Duron could not move to one without breaking users of the other.
- An application with a different SDK or API version got two copies. An API 1.10 copy rejects a global registered by an API 1.9 copy, so context propagation can stop working.
- Duron created a Resource with `service.name` `duron` (or `serviceName`), separate from the Resource of the application. Duron spans and application spans showed up as different services.

The OpenTelemetry guidance for libraries is to depend only on the API and to let the application own the SDK.

## Decision

- Duron depends only on `@opentelemetry/api`, as a peer dependency with the range `^1.9.0`. It is required, because Duron imports the API at runtime even when telemetry is disabled.
- The telemetry option is `telemetry: { tracerProvider: TracerProvider }` (the interface from `@opentelemetry/api`). Duron gets its tracer with `tracerProvider.getTracer('duron')`. `traceExporter`, `serviceName` and `batchDelayMs` are removed (breaking change, pre-1.0).
- Without the `telemetry` option, telemetry is disabled. Duron uses a `ProxyTracerProvider` without a delegate, which returns a no-op tracer. It does not read the global tracer provider. Each client stays scoped to the provider passed to it, as before.
- A `telemetry` option without a valid `tracerProvider` (an object with `getTracer()`), or with a removed option, makes the `Client` constructor throw a `TypeError` with a link to the migration notes. An un-migrated `{ traceExporter }` config from an untyped caller must not disable tracing without a notice.
- The `duron.job.id` / `duron.step.id` attributes of handler spans (`ctx.telemetry.startSpan()`, `getTracer().startSpan()` / `startActiveSpan()`) come from Duron's own job and step state. Duron does not read `span.attributes`, which is an SDK detail and not part of the API, so any API-compliant provider works.
- Duron does not create a Resource. The service name and other resource attributes come from the application's provider.
- Duron does not register, flush or shut down the provider. The application controls its lifecycle.
- Span names, attributes, the context-aware tracer of `ctx.telemetry` / `stepCtx.telemetry` and the explicit parent linking of job and step spans do not change.
- Tests use `@opentelemetry/sdk-trace` 3, `@opentelemetry/resources` 3 and `@opentelemetry/api` 1.10 as dev dependencies only.

## Consequences

- **Positive**: Users choose any SDK version (2.x with API 1.9, 3.x with API 1.10) and get one API copy shared by Duron and their SDK.
- **Positive**: Duron spans carry the application's Resource, so they appear under the application's service.
- **Positive**: Duron has four fewer runtime dependencies.
- **Negative**: Users must create a tracer provider (a few lines) instead of passing an exporter. The telemetry docs contain a migration snippet.
- **Negative**: An application that relied on the default service name `duron` must set it on its own Resource.
- **Negative**: An application that registered a global provider and expected Duron to use it implicitly must pass `trace.getTracerProvider()` explicitly.
