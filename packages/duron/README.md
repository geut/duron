# Duron

A powerful, type-safe job queue system for Node.js and Bun.js. Duron provides a robust foundation for executing asynchronous tasks with built-in retry logic, concurrency control, step-based execution, and comprehensive observability.

## Installation

```bash
# Using bun
bun add duron postgres drizzle-orm@1.0.0-rc.6 @opentelemetry/api

# Using npm
npm install duron postgres drizzle-orm@1.0.0-rc.6 @opentelemetry/api

# Using pnpm
pnpm add duron postgres drizzle-orm@1.0.0-rc.6 @opentelemetry/api

# Using yarn
yarn add duron postgres drizzle-orm@1.0.0-rc.6 @opentelemetry/api
```

Duron is tested with `drizzle-orm` 1.0.0-rc.6 and `postgres` 4.2.0, on PostgreSQL 16 and 19, and with PGlite 0.6.1. Install that exact `drizzle-orm` version: Duron's peer range is `1.0.0-rc.6 || ^1.0.0`, and a later release candidate (such as `drizzle-orm@rc` once rc.7 ships) does not satisfy it. `drizzle-orm` 1.0 is ESM-only, so on Node.js use version `^20.19.0` or `>=22.12.0`.

`@opentelemetry/api` (`^1.9.0`) is a peer dependency: Duron uses only the OpenTelemetry API, and your application chooses the SDK. See [Telemetry](https://duron-docs.pages.dev/docs/telemetry).

## Quick Start

### 1. Define an Action

Actions are the building blocks of Duron. They define what work needs to be done:

```typescript
import { defineAction } from 'duron'
import { z } from 'zod'

const sendEmail = defineAction()({
  name: 'send-email',
  input: z.object({
    to: z.string().email(),
    subject: z.string(),
    body: z.string(),
  }),
  output: z.object({
    success: z.boolean(),
  }),
  handler: async (ctx) => {
    const { to, subject, body } = ctx.input

    // Use steps to break down work into retryable units
    const result = await ctx.step('send-email', async ({ signal }) => {
      const response = await fetch('https://api.email.com/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to, subject, body }),
        signal, // Pass signal to enable cancellation
      })

      if (!response.ok) {
        throw new Error('Failed to send email')
      }

      return await response.json()
    })

    return { success: result.success ?? true }
  },
})
```

### 2. Create a Client

```typescript
import { duron } from 'duron'
import { postgresAdapter } from 'duron/adapters/postgres'

const client = duron({
  database: postgresAdapter({
    connection: process.env.DATABASE_URL!,
  }),
  actions: {
    sendEmail,
  },
  logger: 'info',
})

await client.start()
```

### 3. Run Actions

```typescript
// Run an action (by its key in `actions`)
const jobId = await client.runAction('sendEmail', {
  to: 'user@example.com',
  subject: 'Hello',
  body: 'Welcome!',
})

// Wait for the job to complete
const job = await client.waitForJob(jobId)
console.log('Job completed:', job?.output)

// On shutdown: running jobs that do not finish return to the queue
await client.stop()
```

## Key Features

- **Type-Safe** - Full TypeScript support with Zod validation
- **Step-Based Execution** - Break down complex workflows into manageable, retryable steps
- **Intelligent Retry Logic** - Configurable exponential backoff with per-action and per-step options
- **Flexible Sync Patterns** - Pull, push, hybrid, or manual job fetching
- **Advanced Concurrency Control** - Per-action, per-group, and dynamic concurrency limits
- **Reliability & Recovery** - Automatic job recovery, multi-process coordination, and stuck job detection
- **Database Adapters** - PostgreSQL (production) and PGLite (development/testing)
- **REST API Server** - Built-in Elysia-based API with advanced filtering and pagination

## Documentation

- [Getting Started](https://duron-docs.pages.dev/docs/getting-started)
- [Upgrading](https://duron-docs.pages.dev/docs/upgrading)
- [Actions](https://duron-docs.pages.dev/docs/actions)
- [Jobs and Steps](https://duron-docs.pages.dev/docs/jobs-and-steps)
- [Client API](https://duron-docs.pages.dev/docs/client-api)
- [Server API](https://duron-docs.pages.dev/docs/server-api)
- [Adapters](https://duron-docs.pages.dev/docs/adapters)
- [Telemetry](https://duron-docs.pages.dev/docs/telemetry)
- [Multi-Worker Setup](https://duron-docs.pages.dev/docs/multi-worker)
- [How it works](https://duron-docs.pages.dev/docs/how-it-works)
- [Retries](https://duron-docs.pages.dev/docs/retries)
- [Error Handling](https://duron-docs.pages.dev/docs/error-handling)
- [Examples](https://duron-docs.pages.dev/docs/examples)

## Development

```bash
# Install dependencies
bun install

# Run tests (PGlite; set POSTGRES_TEST=true for PostgreSQL)
bun run test

# Build
bun run build

# Type check
bun run typecheck
```

## License

MIT
