import { ClientOnly, createFileRoute, Link } from '@tanstack/react-router'
import { HomeLayout } from 'fumadocs-ui/layouts/home'

import { Logo } from '@/components/logo'
import { baseOptions } from '@/lib/layout.shared'

// Workaround for https://github.com/TanStack/router/issues/8473 (SPA mode: hydrating the
// prerendered shell throws React #418). '/' is the SPA shell (spa.prerender.outputPath
// 'index.html'), so its route area is an empty Suspense boundary. Since Start 1.168.36 /
// Router 1.170.19 the client renders this route on its first pass, without that Suspense
// boundary, so hydration fails. Start <= 1.168.35 was clean. `wrapInSuspense` restores the
// boundary and `ClientOnly` renders nothing until hydration, the same as the shell. Remove
// both when the upstream issue is fixed.
export const Route = createFileRoute('/')({
  wrapInSuspense: true,
  component: Home,
})

function Home() {
  return (
    <ClientOnly>
      <HomeLayout {...baseOptions()}>
        {/* fumadocs-ui 16.x: HomeLayout's root contains the navbar, so center the content in a
            flex-1 wrapper (as the upstream template does) instead of styling the layout itself. */}
        <div className="flex flex-col flex-1 justify-center py-32 text-center">
          <div className="flex items-center justify-center gap-3 mb-4">
            <Logo className="h-10" />
            <h1 className="font-medium text-xl">Documentation</h1>
          </div>
          <Link
            to="/docs/$"
            params={{
              _splat: '',
            }}
            className="px-3 py-2 rounded-lg bg-fd-primary text-fd-primary-foreground font-medium text-sm mx-auto"
          >
            Open Docs
          </Link>
        </div>
      </HomeLayout>
    </ClientOnly>
  )
}
