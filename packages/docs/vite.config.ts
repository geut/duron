import { resolve } from 'node:path'

import tailwindcss from '@tailwindcss/vite'
import { tanstackStart } from '@tanstack/react-start/plugin/vite'
import react from '@vitejs/plugin-react'
import mdx from 'fumadocs-mdx/vite'
import { defineConfig } from 'vite'

export default defineConfig({
  server: {
    port: 3001,
  },
  resolve: {
    // Vite 8 resolves tsconfig `paths` natively (replaces the vite-tsconfig-paths plugin).
    tsconfigPaths: true,
    alias: {
      '@assets': resolve(import.meta.dirname, '../assets'),
    },
  },
  plugins: [
    mdx(await import('./source.config.ts')),
    tailwindcss(),
    tanstackStart({
      spa: {
        enabled: true,
        prerender: {
          outputPath: 'index.html',
          enabled: true,
        },
      },

      pages: [
        {
          path: '/docs',
        },
        {
          path: '/api/search',
        },
      ],
    }),
    react(),
  ],
})
