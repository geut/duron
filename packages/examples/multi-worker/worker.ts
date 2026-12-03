import { sendEmail, variables } from '@shared-actions/index'
import { duron } from 'duron'
import { postgresAdapter } from 'duron/adapters/postgres'

// Worker process: Processes jobs from the database
// Each worker has a unique ID and processes jobs independently. The ID must be unique per
// running process: a shared ID makes recovery requeue the jobs another worker is running.
const workerId = process.env.WORKER_ID || `worker-${crypto.randomUUID()}`

const client = duron({
  id: workerId,
  syncPattern: 'hybrid', // Use hybrid sync pattern for efficient job processing
  database: postgresAdapter({
    connection: process.env.DATABASE_URL || 'postgres://duron:duron@localhost:5435/duron',
  }),
  actions: {
    sendEmail,
  },
  variables,
  logger: 'debug',
  recoverJobsOnStart: true,
  heartbeatInterval: 5000, // Heartbeat interval for liveness detection
  heartbeatTimeout: 15000, // Consider dead after 15s
})

await client.start()

client.logger.info(`✅ Worker ${workerId} started and ready to process jobs`)

// Stop gracefully on Ctrl+C and on SIGTERM (sent by the parent's `worker.kill()`): unfinished
// jobs return to the queue for the other workers. stop() rejects when cleanup does not finish.
const shutdown = async () => {
  client.logger.info(`Shutting down worker ${workerId}...`)
  try {
    await client.stop()
  } catch (error) {
    client.logger.error({ error }, 'Worker did not stop cleanly')
  }
  process.exit(0)
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
