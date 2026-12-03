import createSchema from './schema.js'

const {
  schema,
  jobsActiveTable,
  jobsArchiveTable,
  jobStepsActiveTable,
  jobStepsArchiveTable,
  clientsTable,
  claimLockTable,
} = createSchema('duron')

export {
  schema,
  jobsActiveTable,
  jobsArchiveTable,
  jobStepsActiveTable,
  jobStepsArchiveTable,
  clientsTable,
  claimLockTable,
}
