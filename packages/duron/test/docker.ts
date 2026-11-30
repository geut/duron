/** oxlint-disable no-console */
import { execFile as baseExecFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'

import pRetry from 'p-retry'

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

export async function waitForContainer(containerName: string, expectedMessage: string) {
  if (containersStarted.has(containerName)) {
    return containersStarted.get(containerName)!
  }

  const promise = (async () => {
    const proc = spawn('docker', ['logs', '-f', containerName])

    const textDecoder = new TextDecoder()

    let done = false
    for await (const chunk of proc.stdout!) {
      const message = textDecoder.decode(chunk)
      if (message.includes(expectedMessage)) {
        done = true
        containersStarted.set(containerName, Promise.resolve())
        await new Promise((resolve) => setTimeout(resolve, 1000))
        proc.kill('SIGTERM')
        break
      }
    }

    if (!done) {
      throw new Error(`❌ Failed to start container "${containerName}": ${expectedMessage}`)
    }
  })()
  containersStarted.set(containerName, promise)
  return promise
}

export const getPostgresConnection = async () => {
  const containerName = TEST_POSTGRES_CONTAINER
  const port = TEST_POSTGRES_PORT
  await createContainer({
    image: TEST_POSTGRES_IMAGE,
    containerName,
    ports: [port, 5432],
    environment: {
      POSTGRES_USER: 'duron',
      POSTGRES_PASSWORD: 'duron',
      POSTGRES_DB: 'duron',
    },
  })

  await waitForContainer(containerName, 'PostgreSQL init process complete')

  // One name per provisioning call: retries reuse it, so a partly provisioned database is never
  // orphaned under a forgotten name. Nothing is dropped here; a final failure names the database.
  const name = crypto.randomUUID().split('-').at(-1)!
  let createIssued = false
  let created = false
  await pRetry(
    async () => {
      if (!created) {
        const retry = createIssued
        createIssued = true
        await execFile('docker', ['exec', containerName, 'createdb', '-U', 'duron', name]).catch(
          (error: Error) => {
            // Only a retry may adopt the database its own earlier attempt created.
            if (!retry || !error.message.includes('already exists')) throw error
          },
        )
        created = true
      }
      await execFile('docker', [
        'exec',
        containerName,
        'psql',
        '-U',
        'duron',
        '-d',
        name,
        '-c',
        'CREATE EXTENSION IF NOT EXISTS pgcrypto;',
      ])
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
    CONNECTION_URL: `postgres://duron:duron@localhost:${port}/${name}`,
    deleteDb: async () => {
      await execFile('docker', ['exec', containerName, 'dropdb', '-U', 'duron', name])
    },
  }
}
