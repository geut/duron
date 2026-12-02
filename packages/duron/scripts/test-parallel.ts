/**
 * Runs the test files of packages/duron in parallel processes.
 *
 *   bun run scripts/test-parallel.ts [--jobs N] [--timeout MS] [--file-timeout MS] [--verbose]
 *     [file filters...]
 *
 * - Each test file runs in its own `bun test --timeout <MS> <file>` process (default timeout
 *   10000 ms). Files without wall-clock budgets run in a pool of N processes (default: half
 *   the CPU cores, `--jobs` or `DURON_TEST_JOBS` override). The files in `SERIAL` have
 *   wall-clock budgets that load could break: they run afterwards, one at a time, alone.
 * - Output: one line per finished file (pass/skip/fail counts, wall time). The complete
 *   output of every failed file is printed again after all files, then a per-file count table
 *   and the totals. Every file's complete output is also kept in the log directory
 *   (`DURON_TEST_LOG_DIR`, default a new temporary directory; its path is printed).
 * - Exit status 1 if a file failed: a non-zero `bun test` exit, a failed test, no summary
 *   (a crashed process), or the file ran longer than the file timeout (default 300000 ms,
 *   `--file-timeout` or `DURON_TEST_FILE_TIMEOUT`); a timed-out file is killed and reported
 *   with its name and its output so far, and the run continues.
 * - Filters select files whose path contains any of them, as with `bun test <filter>`.
 *
 * Environment such as POSTGRES_TEST is passed to every process. With POSTGRES_TEST=true the
 * container and the template databases are prepared once before the processes start.
 */
/** oxlint-disable no-console */
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { availableParallelism, tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..')

/**
 * Files with wall-clock budgets (elapsed-time assertions, bounded observations of timers,
 * cadences or lifecycle deadlines) that CPU or database load from other processes could
 * break. They run after the pool, one at a time.
 */
const SERIAL = [
  /^lifecycle/,
  /^prune-/,
  /^discovery-throughput/,
  // stop.test.ts (drain scope, stop inside a handler) and shutdown-release.test.ts.
  /^stop/,
  /^shutdown-/,
  /^wait-native/,
  /^claim-isolation/,
  // claim.test.ts holds the PGlite claim-retry tests (backoff delays, stop during a retry).
  /^claim\.test/,
  /^cross-mechanism/,
  /^step-abort-settlement/,
  // wait-timing.test.ts: wait lifecycle and cadence, a 350 ms shared read budget with 100 ms
  // held (context), exact call counts after 30 ms sleeps (cohorts).
  /^wait-timing/,
  // E5: periodic recovery must have run 100 ms after its 1.5 s interval.
  /^local-cancellation\.test/,
  // Timers armed within a 20 ms sleep; a 150 ms quiet window inside a ~300 ms cooldown.
  /^worker-discovery/,
]

const isSerial = (file: string) => SERIAL.some((re) => re.test(file.replace(/^test\//, '')))

interface Options {
  jobs: number
  timeout: number
  fileTimeout: number
  verbose: boolean
  filters: string[]
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    jobs:
      Number(process.env['DURON_TEST_JOBS']) || Math.max(1, Math.floor(availableParallelism() / 2)),
    timeout: 10_000,
    fileTimeout: Number(process.env['DURON_TEST_FILE_TIMEOUT']) || 300_000,
    verbose: false,
    filters: [],
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    const value = () => {
      const next = argv[++i]
      if (next === undefined) throw new Error(`${arg} needs a value`)
      return Number(next)
    }
    if (arg === '--jobs' || arg === '-j') options.jobs = value()
    else if (arg.startsWith('--jobs=')) options.jobs = Number(arg.slice(7))
    else if (arg === '--file-timeout') options.fileTimeout = value()
    else if (arg.startsWith('--file-timeout=')) options.fileTimeout = Number(arg.slice(15))
    else if (arg === '--timeout') options.timeout = value()
    else if (arg.startsWith('--timeout=')) options.timeout = Number(arg.slice(10))
    else if (arg === '--verbose') options.verbose = true
    else if (arg.startsWith('-')) throw new Error(`unknown option ${arg}`)
    else options.filters.push(arg)
  }
  if (!Number.isInteger(options.jobs) || options.jobs < 1) throw new Error('--jobs must be >= 1')
  if (!Number.isInteger(options.timeout) || options.timeout < 1) throw new Error('bad --timeout')
  if (!Number.isInteger(options.fileTimeout) || options.fileTimeout < 1) {
    throw new Error('bad --file-timeout')
  }
  return options
}

interface Result {
  file: string
  pass: number
  skip: number
  fail: number
  ms: number
  exitCode: number
  timedOut: boolean
  ok: boolean
  logFile: string
  output: string
}

// Bun's final summary lines, e.g. " 12 pass", " 3 skip", " 0 fail".
const count = (output: string, label: string) => {
  const matches = [...output.matchAll(new RegExp(`^\\s*(\\d+) ${label}$`, 'gm'))]
  return matches.length ? Number(matches.at(-1)![1]) : undefined
}

const formatMs = (ms: number) => `${(ms / 1000).toFixed(1)}s`

/** Durations of the last run, to start the longest files first. */
const DURATIONS_FILE = join(ROOT, 'node_modules', '.cache', 'duron-test-durations.json')
function loadDurations(): Record<string, number> {
  try {
    return JSON.parse(readFileSync(DURATIONS_FILE, 'utf8'))
  } catch {
    return {}
  }
}

/**
 * Reads a stream into text as it arrives. `stop` returns what was read so far: a process that
 * leaves a child holding the pipe open must not keep the runner waiting.
 */
function collect(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let text = ''
  const done = (async () => {
    try {
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        text += decoder.decode(chunk.value, { stream: true })
      }
    } catch {
      // Cancelled by `stop`.
    }
  })()
  return {
    async stop() {
      // After the process exits, give the pipe a moment to drain, then stop reading.
      await Promise.race([done, Bun.sleep(2_000)])
      await reader.cancel().catch(() => undefined)
      return text + decoder.decode()
    },
  }
}

async function runFile(
  file: string,
  options: Options,
  logDir: string,
  env: Record<string, string | undefined>,
): Promise<Result> {
  const started = performance.now()
  const proc = Bun.spawn(['bun', 'test', '--timeout', String(options.timeout), `./${file}`], {
    cwd: ROOT,
    env: { ...env, FORCE_COLOR: '0' },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  // bun test reports results on stderr; keep both streams in order of arrival per stream.
  const stdoutText = collect(proc.stdout)
  const stderrText = collect(proc.stderr)
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    proc.kill('SIGKILL')
  }, options.fileTimeout)
  const exitCode = await proc.exited
  clearTimeout(timer)
  const [stdout, stderr] = await Promise.all([stdoutText.stop(), stderrText.stop()])
  const ms = performance.now() - started
  let output = stdout + (stdout && stderr ? '\n' : '') + stderr
  if (timedOut) {
    output += `\n[test-parallel] ${file} killed after the file timeout of ${options.fileTimeout} ms`
  }
  const logFile = join(logDir, `${file.replaceAll('/', '__')}.log`)
  writeFileSync(logFile, output)
  const pass = count(output, 'pass')
  const skip = count(output, 'skip') ?? 0
  const fail = count(output, 'fail')
  return {
    file,
    pass: pass ?? 0,
    skip,
    fail: fail ?? 0,
    ms,
    exitCode,
    timedOut,
    // No summary means the process did not finish its tests (crash, abort).
    ok: !timedOut && exitCode === 0 && pass !== undefined && fail === 0,
    logFile,
    output,
  }
}

function report(result: Result, options: Options) {
  const status = result.ok ? 'ok  ' : 'FAIL'
  console.log(
    `${status} ${result.file.padEnd(44)} ${String(result.pass).padStart(4)} pass ` +
      `${String(result.skip).padStart(3)} skip ${String(result.fail).padStart(3)} fail ` +
      `${formatMs(result.ms).padStart(7)}` +
      (result.timedOut ? ' (timed out, killed)' : result.ok ? '' : ` (exit ${result.exitCode})`),
  )
  if (options.verbose) console.log(result.output)
}

async function pool(
  files: string[],
  jobs: number,
  options: Options,
  logDir: string,
  env: Record<string, string | undefined>,
) {
  const queue = [...files]
  const results: Result[] = []
  await Promise.all(
    Array.from({ length: Math.min(jobs, queue.length) }, async () => {
      for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
        const result = await runFile(file, options, logDir, env)
        report(result, options)
        results.push(result)
      }
    }),
  )
  return results
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const glob = new Bun.Glob('test/**/*.test.ts')
  const files = [...glob.scanSync({ cwd: ROOT })]
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => !options.filters.length || options.filters.some((f) => file.includes(f)))
    .toSorted()
  if (!files.length) {
    console.error('No test files match.')
    process.exit(1)
  }

  const logDir = process.env['DURON_TEST_LOG_DIR']
    ? join(process.env['DURON_TEST_LOG_DIR'])
    : mkdtempSync(join(tmpdir(), 'duron-tests-'))
  mkdirSync(logDir, { recursive: true })

  const durations = loadDurations()
  // Longest first (last run's duration, else file size), so the pool ends evenly.
  const weight = (file: string) => durations[file] ?? statSync(join(ROOT, file)).size / 10
  const parallel = files.filter((f) => !isSerial(f)).toSorted((a, b) => weight(b) - weight(a))
  const serial = files.filter(isSerial).toSorted((a, b) => weight(b) - weight(a))

  const started = performance.now()
  const env: Record<string, string | undefined> = { ...process.env }
  if (process.env['POSTGRES_TEST'] === 'true') {
    // One container start and template build, instead of a race between the processes.
    const { CONTAINER_READY_ENV, prepareNativeTests } = await import('../test/docker.js')
    await prepareNativeTests()
    env[CONTAINER_READY_ENV] = '1'
  }
  console.log(
    `Running ${files.length} files: ${parallel.length} in ${options.jobs} parallel processes, ` +
      `then ${serial.length} serially. Logs: ${logDir}`,
  )
  const results = await pool(parallel, options.jobs, options, logDir, env)
  if (serial.length) {
    console.log(`Parallel phase done in ${formatMs(performance.now() - started)}; serial files:`)
    results.push(...(await pool(serial, 1, options, logDir, env)))
  }
  const wall = performance.now() - started

  try {
    mkdirSync(join(DURATIONS_FILE, '..'), { recursive: true })
    const next = { ...durations }
    for (const result of results) next[result.file] = Math.round(result.ms)
    writeFileSync(DURATIONS_FILE, JSON.stringify(next, null, 2))
  } catch {
    // The cache only orders the next run.
  }

  const failed = results
    .filter((result) => !result.ok)
    .toSorted((a, b) => a.file.localeCompare(b.file))
  for (const result of failed) {
    console.log(
      `\n${'='.repeat(30)} FAILED ${result.file} ` +
        `(${result.timedOut ? 'timed out' : `exit ${result.exitCode}`}) ${'='.repeat(30)}`,
    )
    console.log(result.output.trimEnd())
  }

  console.log('\nPer file:')
  for (const result of results.toSorted((a, b) => a.file.localeCompare(b.file))) {
    console.log(
      `  ${result.file.replace(/^test\//, '').padEnd(40)} ${String(result.pass).padStart(4)} pass ` +
        `${String(result.skip).padStart(3)} skip ${String(result.fail).padStart(3)} fail`,
    )
  }
  const total = (key: 'pass' | 'skip' | 'fail') => results.reduce((sum, r) => sum + r[key], 0)
  console.log(
    `\n ${total('pass')} pass\n ${total('skip')} skip\n ${total('fail')} fail\n` +
      `Ran ${total('pass') + total('skip') + total('fail')} tests across ${results.length} files ` +
      `in ${options.jobs} processes. [${formatMs(wall)}]`,
  )
  if (failed.length) {
    console.log(`\n${failed.length} file(s) failed: ${failed.map((r) => r.file).join(', ')}`)
    console.log(`Logs: ${logDir}`)
    process.exit(1)
  }
}

await main()
// Exit explicitly: with POSTGRES_TEST the container helpers of test/docker.ts can leave a
// handle open (a `docker logs -f` child), which kept the runner alive after its summary.
process.exit(0)
