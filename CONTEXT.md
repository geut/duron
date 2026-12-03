# Duron — Domain Glossary

## Core Concepts

**Job** — A unit of work to be executed. Has a status (`created`, `active`, `completed`, `failed`, `cancelled`), a timeout, optional expiry, and optional variables. Jobs are created via the client and processed by workers. Expiry is not a status: recovery archives an expired job as `failed`. Archive is storage membership, not a status (see Archive).

**Step** — A discrete unit of work within a job's execution. Steps are created by action handlers via `ctx.step()`. Steps can be sequential, parallel, or nested. Each step has its own status and timing.

**Action** — A function registered with a Duron client that processes jobs. Actions receive a context (`ActionContext`) with methods for creating steps, accessing variables, and telemetry.

**Worker** — A process that runs a Duron client, fetching and executing jobs. Multiple workers share the same database for horizontal scaling.

**Client** — The primary interface for interacting with Duron. Manages job fetching, execution, heartbeats, and recovery. Created via `duron()`.

## Execution Model

**Sync Pattern** — How a client discovers jobs: `'pull'`, `'push'` or `'hybrid'`. Every mode runs periodic discovery every `pullInterval`; in `'push'` and `'hybrid'`, NOTIFY hints only make discovery faster. `false` makes no automatic claims. Configured per-client.

**Concurrency** — Several separate limits. A group's limit (see Group Key) applies across all workers at claim time. Per client, `actionConcurrencyLimit` or an action's `concurrency` caps running jobs per action, and `batchSize` caps the client's outstanding automatic claims.

**Heartbeat** — A periodic upsert to the `clients` table (`last_seen_at`, written with SQL `now()`) proving an instance is alive. Used for dead-client detection in recovery.

**Recovery** — The process of detecting jobs owned by dead clients (heartbeat older than `heartbeatTimeout`): expired jobs are archived as `failed`, others are requeued as `created`. Runs on startup and during a worker discovery turn once `recoverJobsInterval` has elapsed; there is no separate recovery timer.

## Telemetry

**Telemetry (OpenTelemetry)** — Duron instruments all job and step execution with OTel spans via `@opentelemetry/api`, its only OpenTelemetry dependency (a peer dependency). Users enable it with `telemetry: { tracerProvider }`. Without it, telemetry is disabled; the global tracer provider is not used.

**TracerProvider** — The OpenTelemetry `TracerProvider` (API interface) that the application creates with its own SDK, Resource and exporters, and passes to a Duron client. Duron gets its `duron` tracer from it and never registers, flushes or shuts it down. See ADR 0002.

## Data Model

**Archive** — Completed, failed and cancelled jobs are moved from `jobs_active` to `jobs_archive`. Steps follow their parent job. Time travel can restore an archived job to active storage, so a job with a terminal status can be in either table.

**Variables** — Key-value data attached to a job, accessible to action handlers via `ctx.variables`.

**Group Key** — A string that groups jobs of one action for concurrency control. A group is an action name plus a group key; its limit comes from the latest unexpired job in the group and applies across workers when jobs are claimed. Jobs in a group run one at a time only when that limit is 1. It does not deduplicate enqueued jobs.

## Infrastructure

**Adapter** — Database abstraction layer. Implementations: `PostgresAdapter` (PostgreSQL), `PGLiteAdapter` (embedded PG).

**Advisory Lock** — PostgreSQL session lock. Used only to coordinate scheduled archive pruning (key `42`, shared by all schemas in one database). Job claims do not use advisory locks: they row-lock candidates with `SKIP LOCKED` inside a `SERIALIZABLE` transaction.

**Client Liveness Table** — A `clients` table storing `client_id` and `last_seen_at`. Updated by heartbeat, queried by recovery to detect dead instances.
