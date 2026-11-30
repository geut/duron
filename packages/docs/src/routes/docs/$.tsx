import { createFileRoute, notFound } from '@tanstack/react-router'
import { createServerFn } from '@tanstack/react-start'
import { staticFunctionMiddleware } from '@tanstack/start-static-server-functions'
import type * as PageTree from 'fumadocs-core/page-tree'
import browserCollections from 'fumadocs-mdx:collections/browser'
import { DocsLayout } from 'fumadocs-ui/layouts/docs'
import defaultMdxComponents from 'fumadocs-ui/mdx'
import { DocsBody, DocsDescription, DocsPage, DocsTitle } from 'fumadocs-ui/page'
import { useMemo } from 'react'

import { baseOptions } from '@/lib/layout.shared'
import { source } from '@/lib/source'

export const Route = createFileRoute('/docs/$')({
  // An unknown page is served the SPA shell, whose route area is an empty Suspense boundary
  // (see routes/index.tsx). This boundary matches it while the loader runs during hydration.
  wrapInSuspense: true,
  component: Page,
  loader: async ({ params }) => {
    const slugs = params._splat?.split('/') ?? []
    // In the static build, the loader server function reads data prerendered per page. An
    // unknown page has none, and the host's SPA fallback would return HTML instead of JSON,
    // so check the page list first.
    if (!(await knownPagePaths()).has(slugs.join('/'))) throw notFound()
    const data = await loader({ data: slugs })
    await clientLoader.preload(data.path)
    return data
  },
})

const getPagePaths = createServerFn({
  method: 'GET',
})
  .middleware([staticFunctionMiddleware])
  .handler(async () => source.getPages().map((page) => page.slugs.join('/')))

let pagePaths: Promise<Set<string>> | undefined

function knownPagePaths() {
  pagePaths ??= getPagePaths().then(
    (paths) => new Set(paths),
    (error: unknown) => {
      pagePaths = undefined
      throw error
    },
  )
  return pagePaths
}

const loader = createServerFn({
  method: 'GET',
})
  .validator((slugs: string[]) => slugs)
  .middleware([staticFunctionMiddleware])
  .handler(async ({ data: slugs }) => {
    const page = source.getPage(slugs)
    if (!page) throw notFound()

    return {
      tree: source.pageTree as object,
      path: page.path,
    }
  })

// Props is `object`: the page component is rendered without props (`<Content />`).
const clientLoader = browserCollections.docs.createClientLoader<object>({
  component({ toc, frontmatter, default: MDX }) {
    return (
      <DocsPage toc={toc}>
        <DocsTitle>{frontmatter.title}</DocsTitle>
        <DocsDescription>{frontmatter.description}</DocsDescription>
        <DocsBody>
          <MDX
            components={{
              ...defaultMdxComponents,
            }}
          />
        </DocsBody>
      </DocsPage>
    )
  },
})

function Page() {
  const data = Route.useLoaderData()
  const Content = clientLoader.getComponent(data.path)
  const tree = useMemo(() => transformPageTree(data.tree as PageTree.Root), [data.tree])

  return (
    <DocsLayout {...baseOptions()} tree={tree}>
      <Content />
    </DocsLayout>
  )
}

function mapNode<T extends PageTree.Node>(item: T): T {
  if (typeof item.icon === 'string') {
    item = {
      ...item,
      icon: (
        <span
          dangerouslySetInnerHTML={{
            __html: item.icon,
          }}
        />
      ),
    }
  }

  if (item.type === 'folder') {
    return {
      ...item,
      index: item.index ? mapNode(item.index) : undefined,
      children: item.children.map(mapNode),
    }
  }

  return item
}

function transformPageTree(root: PageTree.Root): PageTree.Root {
  return {
    ...root,
    children: root.children.map(mapNode),
    fallback: root.fallback ? transformPageTree(root.fallback) : undefined,
  }
}
