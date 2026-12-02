/** oxlint-disable no-console */
import { execFile as baseExecFile, spawn } from 'node:child_process'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { version as drizzleVersion } from 'drizzle-orm/package.json'
import { drizzle } from 'drizzle-orm/postgres-js'
import { migrate } from 'drizzle-orm/postgres-js/migrator'
import pRetry from 'p-retry'
import postgres from 'postgres'

const execFile = promisify(baseExecFile)

/** PostgreSQL image for native tests. Override with `DURON_TEST_POSTGRES_IMAGE`. */
export const TEST_POSTGRES_IMAGE = process.env['DURON_TEST_POSTGRES_IMAGE'] || 'postgres:19-alpine'

/**
 * Container for native tests. The default name includes the image, so a changed image starts a
 * new container instead of reusing one that runs another server version. Override with
 * `DURON_TEST_POSTGRES_CONTAINER` (for example to reuse an existing container); an existing
 * container must still run `TEST_POSTGRES_IMAGE` (see `createContainer`).
 */
export const TEST_POSTGRES_CONTAINER =
  process.env['DURON_TEST_POSTGRES_CONTAINER'] ||
  `duron-postgres-test-${TEST_POSTGRES_IMAGE.replace(/[^a-zA-Z0-9_.-]/g, '-')}`

/** Host port of the native test container. */
export const TEST_POSTGRES_PORT = 5440

const containersCreated = new Map<string, Promise<void>>()
const containersStarted = new Map<string, Promise<void>>()

/** A container precondition failed; its message is shown as is. */
class ContainerError extends Error {}

interface CreateContainerOptions {
  image: string
  containerName: string
  ports: [number, number]
  environment?: Record<string, string>
}

export async function ensureImageExists(image: string) {
  try {
    // Check if image exists locally
    const { stdout } = await execFile('docker', ['images', '-q', image])
    if (stdout.toString().trim()) {
      return // Image exists, no need to pull
    }
  } catch {
    // Image doesn't exist or error checking, proceed to pull
  }

  console.log('🔄 Pulling image...', image)
  const proc = spawn('docker', ['pull', image])

  const textDecoder = new TextDecoder()

  for await (const chunk of proc.stdout!) {
    const message = textDecoder.decode(chunk)
    console.log(message)
  }
}

/** Running containers other than `containerName` that publish `port`. */
async function portHolders(containerName: string, port: number) {
  const { stdout } = await execFile('docker', [
    'ps',
    '--filter',
    `publish=${port}`,
    '--format',
    '{{.Names}} ({{.Image}})',
  ]).catch(() => ({ stdout: '' }))
  return stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith(`${containerName} `))
}

function portInUse(containerName: string, image: string, port: number, holders: string[]) {
  return (
    `container "${containerName}" (${image}) cannot publish port ${port}: it is used by ` +
    `${holders.join(', ') || 'another process'}. Stop that to run the native tests with ${image}.`
  )
}

export async function createContainer({
  image,
  containerName,
  ports,
  environment,
}: CreateContainerOptions) {
  if (containersCreated.has(containerName)) {
    return containersCreated.get(containerName)!
  }

  const promise = (async () => {
    // Set when this call started the container, so a failed start can stop it again.
    let started = true
    try {
      // Ensure the image exists before running
      await ensureImageExists(image)

      // Docker publishes no port for a container whose start failed on a taken port, even
      // after the port is free, so check for another test container first.
      const holders = await portHolders(containerName, ports[0])
      if (holders.length > 0) {
        throw new ContainerError(portInUse(containerName, image, ports[0], holders))
      }

      await execFile('docker', [
        'run',
        '--name',
        containerName,
        ...Object.entries(environment ?? {}).flatMap(([key, value]) => ['-e', `${key}=${value}`]),
        '-p',
        `${ports[0]}:${ports[1]}`,
        '-d',
        image,
      ]).catch(async (error: Error) => {
        if (error.message.includes('port is already allocated')) {
          // The created container would never publish the port, even once it is free.
          await execFile('docker', ['rm', '-f', '-v', containerName]).catch(() => undefined)
          throw new ContainerError(
            portInUse(containerName, image, ports[0], await portHolders(containerName, ports[0])),
          )
        }
        if (!error.message.includes('is already in use by container')) throw error
        // Reuse the existing container only if it runs the requested image: another image
        // would silently test another server version.
        const { stdout } = await execFile('docker', [
          'inspect',
          '--format',
          '{{.Config.Image}} {{.State.Running}}',
          containerName,
        ])
        const [existingImage, running] = stdout.trim().split(' ')
        if (existingImage !== image) {
          throw new ContainerError(
            `container "${containerName}" runs image ${existingImage}, not ${image}. Remove it, ` +
              'or set DURON_TEST_POSTGRES_IMAGE / DURON_TEST_POSTGRES_CONTAINER to match it.',
          )
        }
        started = running !== 'true'
        if (started) {
          await execFile('docker', ['start', containerName]).catch((startError: Error) => {
            if (!startError.message.includes('port is already allocated')) throw startError
          })
        }
      })

      // A container that could not bind its host port can still run without it; the tests
      // would then reach whatever else serves that port.
      const { stdout: published } = await execFile('docker', [
        'port',
        containerName,
        `${ports[1]}/tcp`,
      ]).catch(() => ({ stdout: '' }))
      if (!published.split('\n').some((line) => line.trim().endsWith(`:${ports[0]}`))) {
        if (started) await execFile('docker', ['stop', containerName]).catch(() => undefined)
        throw new ContainerError(
          `${portInUse(containerName, image, ports[0], await portHolders(containerName, ports[0]))} ` +
            `If the port is free, the container was started while it was taken: remove it ` +
            `(docker rm -f -v ${containerName}).`,
        )
      }
    } catch (error) {
      if (error instanceof ContainerError) throw new Error(`❌ ${error.message}`, { cause: error })
      const err = error as Error
      throw new Error(`❌ Failed to start container "${containerName}": ${err.message}`, {
        cause: error,
      })
    }
  })()

  containersCreated.set(containerName, promise)
  return promise
}

/**
 * Waits until PostgreSQL in the container accepts TCP connections (`pg_isready` on
 * 127.0.0.1 inside the container). During the image's first initialization its temporary
 * server listens only on the Unix socket, so this waits for the final server. Unlike waiting
 * for a log line, it works for a restarted container whose logs were rotated.
 */
export async function waitForContainer(containerName: string, timeoutMs = 60_000) {
  if (containersStarted.has(containerName)) {
    return containersStarted.get(containerName)!
  }

  const promise = (async () => {
    const deadline = performance.now() + timeoutMs
    for (;;) {
      const ready = await execFile(
        'docker',
        [
          'exec',
          containerName,
          'pg_isready',
          '-h',
          '127.0.0.1',
          '-U',
          'duron',
          '-d',
          'duron',
          // A docker exec that hangs counts as not ready, so the deadline still applies.
        ],
        { timeout: 5_000 },
      ).then(
        () => true,
        () => false,
      )
      if (ready) return
      if (performance.now() >= deadline) {
        throw new Error(
          `❌ Failed to start container "${containerName}": PostgreSQL not ready after ${timeoutMs} ms`,
        )
      }
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  })()
  containersStarted.set(containerName, promise)
  return promise
}

/**
 * Set by scripts/test-parallel.ts for its test processes after it prepared the container
 * (`prepareNativeTests`), so each process skips the `docker` checks and the readiness poll.
 */
export const CONTAINER_READY_ENV = 'DURON_TEST_CONTAINER_READY'

/** Starts (or reuses) the native test container and waits until it accepts connections. */
async function ensureContainer() {
  if (process.env[CONTAINER_READY_ENV] === '1') return
  await createContainer({
    image: TEST_POSTGRES_IMAGE,
    containerName: TEST_POSTGRES_CONTAINER,
    ports: [TEST_POSTGRES_PORT, 5432],
    environment: {
      POSTGRES_USER: 'duron',
      POSTGRES_PASSWORD: 'duron',
      POSTGRES_DB: 'duron',
    },
  })
  await waitForContainer(TEST_POSTGRES_CONTAINER)
}

const databaseUrl = (name: string) =>
  `postgres://duron:duron@localhost:${TEST_POSTGRES_PORT}/${name}`

const MIGRATIONS_FOLDER = join(import.meta.dirname, '..', 'migrations', 'postgres')

/**
 * Key of the template databases: a hash of every file in the migrations folder, the Drizzle
 * version (it owns the migrations table format) and the template recipe version. A change to
 * any of them selects new templates, so a stale template is never used.
 */
const TEMPLATE_KEY = (() => {
  const hasher = new Bun.CryptoHasher('sha256')
  hasher.update('duron-test-template-v1\0')
  hasher.update(`drizzle-orm@${drizzleVersion}\0`)
  const files = readdirSync(MIGRATIONS_FOLDER, { recursive: true, encoding: 'utf8' })
    .filter((file) => statSync(join(MIGRATIONS_FOLDER, file)).isFile())
    .toSorted()
  for (const file of files) {
    hasher.update(`${file}\0`)
    hasher.update(readFileSync(join(MIGRATIONS_FOLDER, file)))
    hasher.update('\0')
  }
  return hasher.digest('hex').slice(0, 16)
})()

/**
 * The two templates. `base` is what every test database was before templates: an empty
 * database with the pgcrypto extension. `migrated` is `base` with all migrations applied in
 * the `duron` schema, exactly as `migrateOnStart` applies them.
 */
const TEMPLATES = {
  base: `duron_test_tpl_base_${TEMPLATE_KEY}`,
  migrated: `duron_test_tpl_migrated_${TEMPLATE_KEY}`,
} as const

/** One administrative connection per process, to the container's `duron` database. */
let adminSql: ReturnType<typeof postgres> | undefined
function admin() {
  // idle_timeout closes the idle socket, so the connection never keeps a process alive.
  adminSql ??= postgres(databaseUrl('duron'), { max: 2, idle_timeout: 2, onnotice: () => {} })
  return adminSql
}

const templatesReady = new Map<keyof typeof TEMPLATES, Promise<string>>()

/**
 * Builds the template once per key and server. Test processes run in parallel, so the build
 * holds a session advisory lock; a template is complete only once it is marked
 * `IS_TEMPLATE` (a crashed build leaves an unmarked database, which the next build drops).
 * Completed templates also refuse connections, so nothing can hold them open while a test
 * database is copied from them.
 */
function ensureTemplate(kind: keyof typeof TEMPLATES): Promise<string> {
  let ready = templatesReady.get(kind)
  if (ready) return ready
  ready = (async () => {
    const name = TEMPLATES[kind]
    const source = kind === 'migrated' ? await ensureTemplate('base') : 'template1'
    const session = await admin().reserve()
    try {
      await session`SELECT pg_advisory_lock(hashtext(${name}))`
      try {
        const [existing] = await session<{ datistemplate: boolean }[]>`
          SELECT datistemplate FROM pg_database WHERE datname = ${name}
        `
        if (existing?.datistemplate) return name
        if (existing) await session.unsafe(`DROP DATABASE "${name}" WITH (FORCE)`)
        await session.unsafe(`CREATE DATABASE "${name}" TEMPLATE "${source}"`)
        const build = postgres(databaseUrl(name), { max: 1, onnotice: () => {} })
        try {
          if (kind === 'base') await build`CREATE EXTENSION IF NOT EXISTS pgcrypto`
          else {
            // The same migrator and options as PostgresAdapter `migrateOnStart`.
            await migrate(drizzle({ client: build }), {
              migrationsFolder: MIGRATIONS_FOLDER,
              migrationsTable: 'migrations',
              migrationsSchema: 'duron',
            })
          }
        } finally {
          await build.end({ timeout: 5 })
        }
        await session.unsafe(
          `ALTER DATABASE "${name}" WITH IS_TEMPLATE true ALLOW_CONNECTIONS false`,
        )
        return name
      } finally {
        await session`SELECT pg_advisory_unlock(hashtext(${name}))`
      }
    } finally {
      session.release()
    }
  })()
  // A failed build is retried by the next caller instead of failing every later test.
  ready.catch(() => templatesReady.delete(kind))
  templatesReady.set(kind, ready)
  return ready
}

/**
 * Drops the templates of other keys (older migrations). Best effort: a template that another
 * run is building (its advisory lock is held) or copying from is skipped. A run of another key
 * that loses its template rebuilds it (see `getPostgresConnection`).
 */
async function dropStaleTemplates() {
  const current: string[] = Object.values(TEMPLATES)
  const rows = await admin()<{ datname: string }[]>`
    SELECT datname FROM pg_database WHERE starts_with(datname, 'duron_test_tpl_')
  `
  const stale = rows.map((row) => row.datname).filter((name) => !current.includes(name))
  const dropped: string[] = []
  for (const name of stale) {
    const session = await admin().reserve()
    try {
      const [lock] = await session<{ locked: boolean }[]>`
        SELECT pg_try_advisory_lock(hashtext(${name})) AS locked
      `
      if (!lock?.locked) continue
      try {
        await session.unsafe(`ALTER DATABASE "${name}" WITH IS_TEMPLATE false`)
        await session.unsafe(`DROP DATABASE "${name}"`)
        dropped.push(name)
      } catch {
        // In use by another run; a later run drops it.
      } finally {
        await session`SELECT pg_advisory_unlock(hashtext(${name}))`
      }
    } finally {
      session.release()
    }
  }
  if (dropped.length) console.log(`Dropped stale test templates: ${dropped.join(', ')}`)
}

/**
 * Starts the container, builds both templates and drops stale ones, then closes this
 * process's admin connection. The parallel runner calls it once before it starts the test
 * processes, and sets `DURON_TEST_CONTAINER_READY=1` for them.
 */
export async function prepareNativeTests() {
  await ensureContainer()
  await ensureTemplate('migrated')
  await dropStaleTemplates()
  await adminSql?.end({ timeout: 5 })
  adminSql = undefined
}

export interface PostgresConnectionOptions {
  /**
   * `true`: the database already has all migrations (a `migrateOnStart` adapter only checks
   * them). Default `false`: an empty database with pgcrypto, as before templates.
   */
  migrated?: boolean
}

/**
 * Creates one database for a test with a random name, copied from a template with
 * `CREATE DATABASE ... TEMPLATE` over SQL (no `docker exec` per test). The caller owns it and
 * drops it with `deleteDb`.
 */
export const getPostgresConnection = async ({
  migrated = false,
}: PostgresConnectionOptions = {}) => {
  await ensureContainer()
  const kind = migrated ? 'migrated' : 'base'

  // One name per provisioning call: retries reuse it, so a partly provisioned database is never
  // orphaned under a forgotten name. Nothing is dropped here; a final failure names the database.
  const name = crypto.randomUUID().split('-').at(-1)!
  let createIssued = false
  await pRetry(
    async () => {
      const template = await ensureTemplate(kind)
      const retry = createIssued
      createIssued = true
      await admin()
        .unsafe(`CREATE DATABASE "${name}" TEMPLATE "${template}"`)
        .catch((error: { code?: string }) => {
          // The template is gone (3D000 invalid_catalog_name): a run with other migrations
          // dropped it as stale. Rebuild both templates on the next attempt.
          if (error.code === '3D000') templatesReady.clear()
          // Only a retry may adopt the database its own earlier attempt created
          // (42P04 duplicate_database).
          if (!retry || error.code !== '42P04') throw error
        })
    },
    {
      retries: 3,
      factor: 2,
      minTimeout: 100,
      maxTimeout: 100,
    },
  ).catch((error: unknown) => {
    throw new Error(`Failed to provision test database ${name}; it is retained if it exists`, {
      cause: error,
    })
  })

  return {
    CONNECTION_URL: databaseUrl(name),
    deleteDb: async () => {
      // Like `dropdb`: fails while sessions are still connected to the database.
      await admin().unsafe(`DROP DATABASE "${name}"`)
    },
  }
}
