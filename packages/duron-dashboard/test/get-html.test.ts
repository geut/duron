import { describe, expect, it } from 'bun:test'
import { existsSync } from 'node:fs'
import path from 'node:path'

import { getHTML } from '../src/get-html.ts'

// getHTML inlines the built assets (dist/init.js, dist/init.css, dist/favicon.svg). Without a
// build the tests are skipped, except in CI (CI=true), where the build runs first.
const built = existsSync(path.join(import.meta.dirname, '..', 'dist', 'init.js'))
// oxlint-disable-next-line useLiteralKeys
const required = process.env['CI'] === 'true'

/** The config object that the page passes to `initDuron`. */
function configOf(html: string): unknown {
  const match = html.match(/globalThis\.initDuron\('#root', ([\s\S]*?)\)\n/)
  expect(match).not.toBeNull()
  return JSON.parse(match![1]!)
}

describe.skipIf(!built && !required)('getHTML (run `bun run build` first)', () => {
  it('builds the page with the options of each call', async () => {
    const first = await getHTML({ url: '/api', enableLogin: false, showLogo: true })
    const second = await getHTML({
      url: 'https://example.com/duron',
      enableLogin: true,
      showLogo: false,
      theme: 'dark',
    })
    expect(configOf(first)).toEqual({ url: '/api', enableLogin: false, showLogo: true })
    expect(configOf(second)).toEqual({
      url: 'https://example.com/duron',
      enableLogin: true,
      showLogo: false,
      theme: 'dark',
    })
  })

  it('escapes the config so that it cannot close the script tag', async () => {
    const url = '/api</script><script>alert(1)</script>'
    const html = await getHTML({ url, enableLogin: false, showLogo: true })
    expect(html).not.toContain('</script><script>alert(1)')
    expect(configOf(html)).toEqual({ url, enableLogin: false, showLogo: true })
  })
})
