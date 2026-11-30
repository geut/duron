import { ClientOnly, Link } from '@tanstack/react-router'
import { HomeLayout } from 'fumadocs-ui/layouts/home'
import { Suspense } from 'react'

import { baseOptions } from '@/lib/layout.shared'

// Workaround for https://github.com/TanStack/router/issues/8473, as in routes/index.tsx. The
// host serves the SPA shell (index.html, the prerendered '/' page) for unknown paths, so a
// not-found page hydrates against the shell's empty route area. `ClientOnly` renders nothing
// until hydration, the same as the shell.

/** Not-found page of a matched route (unknown docs page). Its route wraps it in Suspense. */
export function NotFound() {
  return (
    <ClientOnly>
      <NotFoundPage />
    </ClientOnly>
  )
}

/**
 * Not-found page for a path no route matches. The router renders it in place of the root
 * outlet, without the two Suspense boundaries the shell has there (the outlet's and the '/'
 * route's), so add them.
 */
export function GlobalNotFound() {
  return (
    <Suspense>
      <Suspense>
        <NotFound />
      </Suspense>
    </Suspense>
  )
}

function NotFoundPage() {
  return (
    <HomeLayout {...baseOptions()}>
      {/* fumadocs-ui 16.x: HomeLayout's root contains the navbar, so center the content in a
          flex-1 wrapper (as on the home page) instead of styling the layout itself. */}
      <div className="flex flex-col flex-1 items-center justify-center gap-4 py-32 text-center">
        <h1 className="text-6xl font-bold text-fd-muted-foreground">404</h1>
        <h2 className="text-2xl font-semibold">Page Not Found</h2>
        <p className="text-fd-muted-foreground max-w-md">
          The page you are looking for might have been removed, had its name changed, or is
          temporarily unavailable.
        </p>
        <Link
          to="/"
          className="mt-4 px-4 py-2 rounded-lg bg-fd-primary text-fd-primary-foreground font-medium text-sm hover:opacity-90 transition-opacity"
        >
          Back to Home
        </Link>
      </div>
    </HomeLayout>
  )
}
