# Duron Dashboard

A beautiful React dashboard for monitoring and managing Duron jobs in real-time. Duron Dashboard can be used as a React component library or as a standalone HTML application.

## Installation

```bash
# Using bun
bun add duron-dashboard

# Using npm
npm install duron-dashboard

# Using pnpm
pnpm add duron-dashboard

# Using yarn
yarn add duron-dashboard
```

`react` and `react-dom` (`^19.0.0`) are optional peer dependencies: the React component uses your application's React, so install them to render `<DuronDashboard>`. `getHTML` bundles its own React and needs neither.

## Usage

### As a React Component

Import and use the `DuronDashboard` component in your React application:

```tsx
import 'duron-dashboard/index.css'

import { DuronDashboard } from 'duron-dashboard'

function App() {
  return <DuronDashboard url="https://api.example.com/api" />
}
```

The `url` prop should point to your Duron server API endpoint (typically `/api`). Other props: `enableLogin` (default `false`), `showLogo` and `showThemeToggle` (default `true`), `theme` (default `'system'`), `customFetch`, `className` and `pollingInterval` (default `2000` ms).

### As an Inline HTML Application

Use the `getHTML` function to render a fully inlined HTML application. This is useful for server-side rendering where you want to serve a complete HTML page with all assets inlined.

`getHTML` options: `url` (the Duron API base URL), `enableLogin` and `showLogo` (both required), and `theme` (`'light'`, `'dark'` or `'system'`, default `'system'`). The bundled assets are read once and cached; each call builds the page with its own options.

#### Elysia

```ts
import { getHTML } from 'duron-dashboard/get-html'
import { Elysia } from 'elysia'

const app = new Elysia()

app.get('/', async () => {
  const html = await getHTML({
    url: 'http://localhost:3000/api',
    enableLogin: false,
    showLogo: true,
  })
  return new Response(html, {
    headers: { 'Content-Type': 'text/html' },
  })
})

app.listen(3000)
```

#### Hono

```ts
import { getHTML } from 'duron-dashboard/get-html'
import { Hono } from 'hono'

const app = new Hono()

app.get('/dashboard', async (c) => {
  const html = await getHTML({
    url: 'https://api.example.com/api',
    enableLogin: false,
    showLogo: true,
  })
  return c.html(html)
})
```

#### Express

```ts
import { getHTML } from 'duron-dashboard/get-html'
import express from 'express'

const app = express()

app.get('/dashboard', async (req, res) => {
  const html = await getHTML({
    url: 'https://api.example.com/api',
    enableLogin: false,
    showLogo: true,
  })
  res.send(html)
})
```

#### Fastify

```ts
import { getHTML } from 'duron-dashboard/get-html'
import Fastify from 'fastify'

const app = Fastify()

app.get('/dashboard', async (request, reply) => {
  const html = await getHTML({
    url: 'https://api.example.com/api',
    enableLogin: false,
    showLogo: true,
  })
  reply.type('text/html').send(html)
})
```

## Features

- **Real-time Updates** - Automatic polling for job status changes
- **Job Management** - View, filter, search, and manage jobs
- **Step Details** - Inspect individual steps within jobs
- **Action Runner** - Create and run new jobs directly from the dashboard
- **Advanced Filtering** - Filter by status, action name, date ranges, and more
- **Dark Mode** - Built-in dark mode support
- **Responsive Design** - Works on desktop and mobile devices

## Authentication

If your Duron server has `login` configured, set `enableLogin: true` (in `getHTML` or as a `DuronDashboard` prop, where it defaults to `false`). Users are then prompted to log in.

## Development

```bash
# Install dependencies
bun install

# Start development server
bun dev

# Build
bun run build

# Type check
bun run typecheck
```

## License

MIT
