import { describe, expect, it } from 'bun:test'

import { getTableConfig } from 'drizzle-orm/pg-core'

import { JOB_COLUMNS, STEP_COLUMNS } from '../src/adapters/postgres/columns.js'
import createSchema from '../src/adapters/postgres/schema.js'

// The archive, recovery and time-travel copies list their columns from JOB_COLUMNS and
// STEP_COLUMNS: a column added to the schema must be added there, or the copies drop it.

const names = (table: Parameters<typeof getTableConfig>[0]) =>
  getTableConfig(table)
    .columns.map((column) => column.name)
    .toSorted()

describe('Copied job and step columns', () => {
  const tables = createSchema('duron')

  it('JOB_COLUMNS are the columns of jobs_active and of jobs_archive', () => {
    expect(names(tables.jobsActiveTable)).toEqual([...JOB_COLUMNS].toSorted())
    expect(names(tables.jobsArchiveTable)).toEqual([...JOB_COLUMNS].toSorted())
  })

  it('STEP_COLUMNS are the columns of job_steps_active, and of job_steps_archive with job_finished_at', () => {
    expect(names(tables.jobStepsActiveTable)).toEqual([...STEP_COLUMNS].toSorted())
    expect(names(tables.jobStepsArchiveTable)).toEqual(
      [...STEP_COLUMNS, 'job_finished_at'].toSorted(),
    )
  })
})
