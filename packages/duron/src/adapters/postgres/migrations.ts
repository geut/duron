import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** The schema that the bundled migration SQL names (`"duron".<table>`). */
export const BUNDLED_MIGRATIONS_SCHEMA = 'duron'

/** The migrations folder bundled with the package (`migrations/postgres`). */
export const BUNDLED_MIGRATIONS_FOLDER = join(
  import.meta.dirname,
  '..',
  '..',
  '..',
  'migrations',
  'postgres',
)

/** `name` as a quoted SQL identifier. */
function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

/**
 * Call `run` with a migrations folder whose SQL creates Duron's tables in `schema`.
 *
 * - For the `duron` schema, this is the bundled folder itself, so a database that has the
 *   bundled migrations keeps them as they are (Drizzle compares migrations by folder name).
 * - For another schema, it is a temporary copy of the bundled folder in which each
 *   `"duron"` identifier is replaced with the quoted `schema`. The copy has the same folder
 *   names, and it is removed after `run`.
 */
export async function withSchemaMigrations<T>(
  schema: string,
  run: (migrationsFolder: string) => Promise<T>,
): Promise<T> {
  if (schema === BUNDLED_MIGRATIONS_SCHEMA) return run(BUNDLED_MIGRATIONS_FOLDER)

  const root = await mkdtemp(join(tmpdir(), 'duron-migrations-'))
  try {
    const bundled = quoteIdentifier(BUNDLED_MIGRATIONS_SCHEMA)
    const target = quoteIdentifier(schema)
    for (const entry of await readdir(BUNDLED_MIGRATIONS_FOLDER, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const source = join(BUNDLED_MIGRATIONS_FOLDER, entry.name, 'migration.sql')
      const migration = await readFile(source, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null
        throw error
      })
      if (migration === null) continue
      await mkdir(join(root, entry.name))
      await writeFile(
        join(root, entry.name, 'migration.sql'),
        migration.replaceAll(bundled, target),
      )
    }
    return await run(root)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
