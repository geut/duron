import fs from 'node:fs/promises'
import path from 'node:path'

/**
 * Theme values that can be applied to the dashboard.
 */
export type Theme = 'light' | 'dark'

/**
 * Theme options for configuring the dashboard theme.
 * - 'light': Always use light theme
 * - 'dark': Always use dark theme
 * - 'system': Use the system preference (default)
 */
export type ThemeOption = Theme | 'system'

/**
 * Options for generating the dashboard HTML.
 */
export interface GetHTMLOptions {
  /**
   * The base URL for the Duron API.
   */
  url: string
  /**
   * Enable authentication flow (login/logout) in the dashboard.
   */
  enableLogin: boolean
  /**
   * Controls whether the Duron logo is shown in the navbar.
   */
  showLogo: boolean
  /**
   * The theme to use for the dashboard.
   * - 'light': Always use light theme
   * - 'dark': Always use dark theme
   * - 'system': Use the system preference (default)
   */
  theme?: ThemeOption
}

interface Assets {
  favicon: string
  css: string
  js: string
}

/** The inlined assets: read once per process, and again after a failed read. */
let cachedAssets: Promise<Assets> | null = null

async function readAssets(): Promise<Assets> {
  const dist = path.join(import.meta.dirname, '..', 'dist')

  const cssContent = await fs.readFile(path.join(dist, 'init.css'), 'utf-8')
  // Escape </style> to prevent breaking the style tag
  const css = `<style>${cssContent.replace(/<\/style>/gi, '<\\/style>')}</style>`

  const jsContent = await fs.readFile(path.join(dist, 'init.js'), 'utf-8')
  // Escape </script> to prevent breaking the script tag
  const js = `<script type="module">${jsContent.replace(/<\/script>/gi, '<\\/script>')}</script>`

  const faviconFile = await fs.readFile(path.join(dist, 'favicon.svg'))
  const mimeType = 'image/svg+xml'
  const dataUri = `data:${mimeType};base64,${faviconFile.toString('base64')}`
  const favicon = `<link rel="icon" href="${dataUri}" type="${mimeType}" />`

  return { favicon, css, js }
}

function getAssets(): Promise<Assets> {
  if (!cachedAssets) {
    cachedAssets = readAssets()
    cachedAssets.catch(() => {
      cachedAssets = null
    })
  }
  return cachedAssets
}

/**
 * Generate the HTML for the Duron Dashboard.
 * The bundled assets are read once and cached; the page is built with the options of each call.
 *
 * @param options - Configuration options for the dashboard
 * @returns The complete HTML string for the dashboard
 *
 * @example
 * ```ts
 * import { getHTML } from 'duron-dashboard/get-html'
 *
 * const html = await getHTML({
 *   url: 'http://localhost:3000/api',
 *   enableLogin: true,
 *   showLogo: true,
 *   theme: 'dark'
 * })
 * ```
 */
export async function getHTML({
  url,
  enableLogin,
  showLogo,
  theme,
}: GetHTMLOptions): Promise<string> {
  const { favicon, css, js } = await getAssets()

  // `<` is escaped so that a value cannot close the script tag (for example `</script>`).
  const config = JSON.stringify({ url, enableLogin, showLogo, theme }, null, 2).replace(
    /</g,
    '\\u003c',
  )

  return `
    <!doctype html>
    <html lang="en">
      <head>
        <meta charset="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <title>Duron Dashboard</title>
        ${favicon}
        ${css}
        ${js}
        <script>
          function autoInit() {
            globalThis.initDuron('#root', ${config})
          }

          if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', autoInit)
          } else {
            autoInit()
          }
        </script>
      </head>
      <body>
        <div id="root"></div>
      </body>
    </html>
  `
}
