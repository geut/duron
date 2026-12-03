import { type SQL, sql } from 'drizzle-orm'

/**
 * The columns that a job row has in both `jobs_active` and `jobs_archive`. Archive, recovery
 * and time-travel copies list them from here, so a new column is copied everywhere (a test
 * compares these lists with the schema).
 */
export const JOB_COLUMNS = [
  'id',
  'action_name',
  'group_key',
  'description',
  'status',
  'checksum',
  'input',
  'output',
  'error',
  'timeout_ms',
  'expires_at',
  'started_at',
  'finished_at',
  'client_id',
  'concurrency_limit',
  'concurrency_step_limit',
  'action_concurrency_limit',
  'created_at',
  'updated_at',
] as const

/**
 * The columns that a step row has in both `job_steps_active` and `job_steps_archive` (the
 * archive adds `job_finished_at`).
 */
export const STEP_COLUMNS = [
  'id',
  'job_id',
  'parent_step_id',
  'parallel',
  'name',
  'status',
  'output',
  'error',
  'started_at',
  'finished_at',
  'timeout_ms',
  'expires_at',
  'retries_limit',
  'retries_count',
  'delayed_ms',
  'history_failed_attempts',
  'created_at',
  'updated_at',
] as const

export type JobColumn = (typeof JOB_COLUMNS)[number]
export type StepColumn = (typeof STEP_COLUMNS)[number]

/** `a, b, c`: a column list for an INSERT. */
export function columnNames(columns: readonly string[]): SQL {
  return sql.raw(columns.join(', '))
}

/**
 * The SELECT list of a row copy: each column as is, or the expression that `replace` gives
 * for it. Expressions keep their position, so the list matches {@link columnNames}.
 */
export function copiedColumns<C extends string>(
  columns: readonly C[],
  replace: Partial<Record<C, SQL>> = {},
): SQL {
  return sql.join(
    columns.map((column) => replace[column] ?? sql.raw(column)),
    sql`, `,
  )
}
