/** oxlint-disable no-console */
import {
  TEST_POSTGRES_CONTAINER,
  TEST_POSTGRES_IMAGE,
  TEST_POSTGRES_PORT,
  createContainer,
  waitForContainer,
} from './docker.js'

console.log('🔄 Creating postgres container...')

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

console.log('✅ Postgres container created')

await waitForContainer(TEST_POSTGRES_CONTAINER, 'PostgreSQL init process complete')

console.log('✅ Postgres container started')
