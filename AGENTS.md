# AGENTS.md

## Runtime

- **Bun only.** Never use npm, pnpm, yarn, Node.js, or Vite (except `packages/docs` which uses Vite for SSR).
- Prefer Bun-native APIs: `Bun.serve`, `bun:sqlite`, `Bun.sql`, `Bun.file`, `Bun.$`, `bun:test`.
- Bun auto-loads `.env` files. Do not use `dotenv`.

## Monorepo

Bun workspaces: `docs/*` and `packages/*`.

| Package                    | Role                        | Key Entrypoints                                                                                             |
| -------------------------- | --------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `packages/duron`           | Core library                | `duron`, `duron/client`, `duron/action`, `duron/server`, `duron/adapters/postgres`, `duron/adapters/pglite` |
| `packages/duron-dashboard` | React dashboard             | `duron-dashboard`, `duron-dashboard/get-html`                                                               |
| `packages/docs`            | Fumadocs docs site          | Uses Vite for SSR                                                                                           |
| `packages/examples`        | Example apps                | `basic/start.ts`, `multi-worker/parent.ts`                                                                  |
| `packages/shared-actions`  | Shared actions for examples | —                                                                                                           |

## Developer Commands

```bash
# Install
bun install

# One package
cd packages/duron && bun run dev          # watch mode (tsc --watch)
cd packages/duron-dashboard && bun run dev # dashboard dev server on :3001

# Root shortcuts
bun run dev:duron          # watch core
bun run dev:dashboard      # dashboard dev server
bun run dev:examples:basic # basic example

# Verification (CI runs in this order)
bun run typecheck   # bun check across packages (Bun's built-in type checker)
bun run lint        # oxlint check
bun run lint:fix    # oxlint fix
bun run fmt:check   # oxfmt check
bun run fmt         # oxfmt fix
bun test --timeout 10000  # runs packages/duron tests (same as `bun run test`)

# Build
bun run build       # all packages
bun run build:docs  # docs only
```

## Database

- PostgreSQL 19 for dev: `docker-compose up -d` → `postgres://duron:duron@localhost:5435/duron`. A container created with the earlier PostgreSQL 16 image is recreated empty; its data stays in the old anonymous volume.
- PGLite for tests/development.
- Generate migrations:
  ```bash
  cd packages/duron
  bun run generate:postgres   # drizzle-kit generate
  ```

## Testing

- Framework: `bun:test`
- Tests live in `packages/duron/test/*.test.ts`
- Run single file: `bun test --timeout 10000 specific.test.ts`
- Default per-test timeout: pass `--timeout 10000` (the `test` script and CI do). Bun ignores a `timeout` key in `bunfig.toml` (oven-sh/bun#7789), so a plain `bun test` uses 5000 ms.
- Core tests run with `bun test --timeout 10000` (no `--concurrent`: many suites share native resources and time-sensitive lifecycle budgets, and fail under cross-file concurrency)
- A plain `bun test --timeout 10000` runs PGlite only and needs no Docker. PostgreSQL tests run only with `POSTGRES_TEST=true`; every file that uses PostgreSQL gates it on that variable.
- With `POSTGRES_TEST=true`, `test/docker.ts` auto-creates a Docker container on port 5440 for the PostgreSQL tests. Docker must be running.
  - Image: `DURON_TEST_POSTGRES_IMAGE` (default `postgres:19-alpine`). The suite is also verified on `postgres:16-alpine`.
  - Container: `duron-postgres-test-<image>` (for example `duron-postgres-test-postgres-19-alpine`), so a changed image never reuses a container of another version. `DURON_TEST_POSTGRES_CONTAINER` overrides the name; an existing container must run the selected image.
  - Only one test container can publish port 5440: stop the other one before switching images.

## Lint / Format (Oxlint/Oxfmt)

- Config: `.oxlintrc.json` (oxlint), `.oxfmtrc.json` (oxfmt)
- Rules worth knowing:
  - `noConsole` → warn (use logger instead)
  - `noNonNullAssertion` → off
  - Line width: 100
  - Single quotes, no semicolons
  - Organize imports automatically

## Build Details

- `packages/duron`: `tsc --project tsconfig.node.json` (tsc only emits `dist`; type checking uses `bun check --no-script`)
- `packages/duron-dashboard`: `NODE_ENV=production bun run build.ts && bun run build:get-html`
- Docs: `vite build`

## Frontend Patterns

- HTML imports with `Bun.serve()` — no Vite (except `packages/docs`)
- HTML files can import `.tsx/.jsx/.js` directly, Bun bundles automatically
- `<link>` tags bundle CSS. Import `.css` files in JS too.
- Run with `bun --hot ./index.ts`

## Dashboard

- Do **not** modify files in `src/components/ui/` (managed by Shadcn UI).
- Use existing UI components from `src/components/ui/`.
- Dashboard dev server starts on `http://localhost:3001`.

## Env Variables

| Variable         | Purpose                      |
| ---------------- | ---------------------------- |
| `DATABASE_URL`   | PostgreSQL connection string |
| `JWT_SECRET`     | Dashboard auth               |
| `OPENAI_API_KEY` | AI examples                  |

## CI

Workflow `.github/workflows/test.yml` (Bun pinned with `BUN_VERSION`, currently 1.4.5) has two jobs:

- `test`: `bun install --frozen-lockfile` → `typecheck` → `lint` → `fmt:check` → `build` → `bun test --timeout 10000` (PGlite only, no Docker).
- `native`: matrix over `postgres:16-alpine` and `postgres:19-alpine` (`DURON_TEST_POSTGRES_IMAGE`), `POSTGRES_TEST=true bun test --timeout 10000`. `test/docker.ts` starts the container on the runner's Docker.

## Branch Workflow

- Create feature branches from `main` for all changes
- Do **not** use git worktrees
- Commit directly to the feature branch
- **Before every commit, run verification locally:**
  ```bash
  bun run typecheck   # TypeScript check across all packages
  bun run lint        # Lint check
  bun test --timeout 10000  # Full test suite (not just packages/duron)
  ```

## Telemetry

Duron depends only on `@opentelemetry/api` (peer dependency `^1.9.0`). The application owns the SDK.

- `telemetry: { tracerProvider }` → Duron gets its tracer with `tracerProvider.getTracer('duron')`. The application creates the provider (Resource, span processors, exporters) and shuts it down.
- No config → disabled (no-op tracer; the global tracer provider is not used)
- Duron does not create a Resource and does not register, flush or shut down the provider.
- Tests use `@opentelemetry/sdk-trace` 3 (`TracerProvider` + `InMemorySpanExporter`) as dev dependencies only.

## Key Files

| Path                                              | Description                   |
| ------------------------------------------------- | ----------------------------- |
| `packages/duron/src/client.ts`                    | Job queue client              |
| `packages/duron/src/action.ts`                    | Action definitions            |
| `packages/duron/src/server.ts`                    | REST API server               |
| `packages/duron/src/step-manager.ts`              | Step execution & nested steps |
| `packages/duron/src/adapters/adapter.ts`          | Base adapter                  |
| `packages/duron/src/action-job.ts`                | Job spans (OTel)              |
| `packages/duron-dashboard/src/DuronDashboard.tsx` | Dashboard root                |
