/**
 * The text whose `hashtextextended(text, 0)` is the scheduled-prune advisory key of `schema`:
 * one key per Duron schema, so Duron schemas in one database, and application advisory locks
 * on other keys (such as the former constant 42), do not contend.
 */
export function pruneLockKeyText(schema: string): string {
  return `duron:prune:${schema}`
}
