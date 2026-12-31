/**
 * Render on store (D23) as a COMPUTED STORE (owner, 2026-10-03): every page,
 * fragment and the sitemap is a derived value that is invalidated by writes to
 * what it READ, and computed on the next read. No eager rendering on the write
 * path, no render-all, no hand-written "what does this write affect" table:
 * each renderer records its own dependencies while it reads (computed.ts).
 *
 * Rendering is always public (D10): documents are read through the same
 * getDoc/getDocs a visitor's request uses, with a request that carries no
 * credentials, so access filters apply exactly as they do to an anonymous
 * visitor. Nothing a privileged writer can see is baked into a stored value.
 *
 * Where values live: `system:render/<encoded namespace:key>`. `system:` is
 * reserved and unregistered, so nothing reaches it through /doc. RENDER_VERSION
 * is the namespace: bump it when a renderer or the page template changes, and
 * every value misses and recomputes on its next read.
 */
import { log } from '../log'
import { dropTrailing } from '../text'
import type { Response } from 'express'
import { getDoc } from '../doc'
import { getDocs } from '../docs'
import { computedBackend, dataStore } from '../datastore'
import type { AuthenticatedRequest } from '../utilities'
import type { WriteChange } from '../collections/access'
import { config as siteConfig } from '../config'
import { isPublished, POST_COLLECTION } from '../../shared/post'
import { PAGE_COLLECTION } from '../../shared/page'
import { collectionsFor } from '../install/installed'
import { ComputedStore, Deps, depsOfWrite } from './computed'
import { INVALIDATING_COLLECTIONS, isInvalidatedDep, RENDER_VERSION } from './rules'
export { INVALIDATING_COLLECTIONS }
import {
  blogIndexFragment,
  composePrefetched,
  namesBeyondPage,
  navFragment,
  notFoundPath,
  pagePathFor,
  postIndexEntry,
  routeArtifact,
  routeKey,
  routeKeysFor,
  routeTableFragment,
  sitemapXml,
  type AppConfig,
  type BlogIndexFragment,
  type NavFragment,
  type PrefetchPattern,
  type RouteArtifact,
  type RouteTable,
  type SiteSettings,
  withTitlePrefix,
} from './site'

export { RENDER_VERSION }
const RENDER_COLLECTION = `system:render-${RENDER_VERSION}`
/** Shared by all versions: which deps were invalidated, and when (see computed.ts, Races). */
const LOG_COLLECTION = 'system:render-log'
/**
 * Backstop for changes no hook observes (console edits, seeds, restores,
 * access-rule changes). A day, not an hour: the CDN already serves hot pages,
 * and an hour would make loewald's long tail miss on nearly every read
 * (re-review). After an out-of-band edit, purge with scripts/render-store.js.
 */
const BACKSTOP_MAX_AGE_SECONDS = 24 * 3600

export const renderStore = new ComputedStore(computedBackend(RENDER_COLLECTION, LOG_COLLECTION), RENDER_VERSION, {
  defaultPolicy: { maxAgeSeconds: BACKSTOP_MAX_AGE_SECONDS },
  isInvalidatedDep,
  onError: (what, e) => log.error(`render store: ${what} failed`, e),
})

// ── public reads that record what they read ──────────────────────────────

/** A GET with no credentials: getDoc/getDocs then see exactly what an anonymous visitor sees. */
const PUBLIC_REQUEST = { method: 'GET', headers: {} } as unknown as AuthenticatedRequest
const NO_RESPONSE = {} as Response

async function readPublic(path: string, deps: Deps): Promise<Record<string, any> | undefined> {
  deps.add(`doc:${path}`)
  // A lookup by field (`post/path=x`) is invalidated by value only for UNIQUE
  // fields (depsOfWrite); a lookup by any other field (a tag) never would be.
  const lookup = path.match(/^([^/]+)\/([^=/]+)=/)
  if (lookup) {
    const live = (await collectionsFor(lookup[1]))[lookup[1]]
    if (!((live?.unique as string[] | undefined) ?? []).includes(lookup[2])) {
      deps.cannotStore(`${path}: lookup by a non-unique field`)
    }
  }
  // noCache: the per-instance doc cache is not invalidated by writes.
  const r = await getDoc(PUBLIC_REQUEST, NO_RESPONSE, path, { noCache: true })
  return r.ok ? (r.data as Record<string, any>) : undefined
}

async function listPublic(path: string, deps: Deps, limit: number, order = '') {
  deps.add(`list:${path.split('/')[0]}`)
  return getDocs(PUBLIC_REQUEST, NO_RESPONSE, path, limit, false, order)
}

// ── what is computed ─────────────────────────────────────────────────────

/**
 * The settings a route COMPUTE uses: static only (config.ts). The post-title
 * prefix from config/blog is applied when serving (withTitlePrefix), so routes
 * do not depend on config/blog and editing it does not invalidate them all.
 */
const ROUTE_SETTINGS: SiteSettings = {
  defaultHead: siteConfig.defaultHead,
  postTitlePrefix: '',
  alwaysPrefetchBlog: siteConfig.alwaysPrefetchBlog,
  defaultToBlogMetadata: siteConfig.defaultToBlogMetadata,
}

/** config/blog's prefix, as its own small computed value (one read on a hit). */
const titlePrefix = () =>
  renderStore.get<string>('title-prefix', async (deps) => {
    const blog = await readPublic('config/blog', deps)
    return { value: (blog?.prefix as string | undefined) ?? '', storable: true }
  })

const nav = (parent?: Deps) =>
  renderStore.get<NavFragment>(
    'nav',
    async (deps) => {
      const appConfig = (await readPublic('config/app', deps)) as AppConfig | undefined
      const pages = await listPublic(`${PAGE_COLLECTION}/tags=visible`, deps, 100)
      return { value: navFragment(appConfig, pages), storable: true }
    },
    { parent }
  )

const blogIndex = (parent?: Deps) =>
  renderStore.get<BlogIndexFragment>(
    'blog-index',
    async (deps) => {
      const posts = await listPublic(POST_COLLECTION, deps, 30, 'date(desc)')
      return { value: blogIndexFragment(posts, new Date().toISOString()), storable: true }
    },
    { parent }
  )

/**
 * Every page the PUBLIC can read. The public may LIST only `visible` pages, so
 * the page paths come from a privileged list (paths only), and each page is
 * then read AS THE PUBLIC: a page it cannot read is not in the table, so it is
 * not routed, rendered or revealed (adversarial review: no privileged reads
 * in what is stored).
 */
const routeTable = (parent?: Deps) =>
  renderStore.get<RouteTable>(
    'route-table',
    async (deps) => {
      deps.add(`list:${PAGE_COLLECTION}`)
      const paths = (await dataStore.query(PAGE_COLLECTION, { fields: ['path'], orderBy: '~' }))
        .map((d) => d.data.path as string | undefined)
        .filter((p): p is string => typeof p === 'string')
      const pages = (await Promise.all(paths.map((p) => readPublic(`${PAGE_COLLECTION}/path=${p}`, deps)))).filter(
        (p): p is Record<string, any> => Boolean(p)
      )
      return { value: routeTableFragment(pages), storable: true }
    },
    { parent }
  )

/** Parse a route key back into its page and hydrated document paths. */
export function parseRouteKey(key: string): { pagePath: string; hydrated: string[] } {
  const [page, ...hydrated] = key.split('|')
  return { pagePath: page.replace(/^page:/, ''), hydrated }
}

/**
 * One route, rendered as the public, from its KEY alone (no request input).
 * `null` means the key does not apply: its named document does not exist, or
 * the public may not read it. Neither that nor a draft is stored, so a caller
 * cannot fill the store with keys of its choosing.
 */
const route = (key: string) =>
  renderStore.get<RouteArtifact | null>(key, async (deps) => {
    const settings = ROUTE_SETTINGS
    const { pagePath, hydrated: paths } = parseRouteKey(key)
    const page = await readPublic(`${PAGE_COLLECTION}/path=${pagePath}`, deps)
    const hydrated: Record<string, Record<string, any> | undefined> = {}
    for (const p of paths) hydrated[p] = await readPublic(p, deps)
    // A pattern that captures part of the URL names what the URL asks for, so
    // without that document there is no such page. One with nothing captured is
    // only something the page also wants: the page is served without it, as it
    // is when rendered per request, or one unreadable document would take every
    // page down with it (0.4.0 review T9).
    const extras = new Set((page?.prefetch as PrefetchPattern[] | undefined)?.map((x) => x.path).filter((p) => !/\[\d+\]/.test(p)))
    if (!page || paths.some((p) => hydrated[p] === undefined && !extras.has(p))) return { value: null, storable: false }
    const isDraft = Object.entries(hydrated).some(([p, d]) => p.startsWith(`${POST_COLLECTION}/`) && d && !isPublished(d))
    // (Whether the rest may be kept — only reads that writes invalidate — is
    // enforced by the store itself: isInvalidatedDep.)
    // Only the blog page's head reads the blog index (the latest post's
    // details), so only it depends on it: a post edit must not invalidate
    // every route on the site (adversarial review).
    const needsLatest = page.path === 'blog' && paths.length === 0 && settings.defaultToBlogMetadata
    const latestPost = needsLatest ? (await blogIndex(deps)).latestPosts[0] : undefined
    const artifact = routeArtifact({ pagePath, page, hydrated, latestPost, settings })
    return { value: artifact, storable: !isDraft }
  })

/** sitemap.xml from the PUBLIC list of posts; the host is read inside the compute (it is a dep). */
const sitemap = () =>
  renderStore.get<string | null>('sitemap', async (deps) => {
    const appConfig = (await readPublic('config/app', deps)) as AppConfig | undefined
    // `https:///blog/…` would be cached for an hour (0.4.0 review T8).
    if (!siteHost(appConfig)) return { value: null, storable: false }
    // Newest first: if a scan cap ever truncates, it drops the OLDEST posts
    // (sitemapXml sorts by date itself).
    const posts = await listPublic(POST_COLLECTION, deps, 5000, 'date(desc)')
    return {
      value: sitemapXml(siteHost(appConfig), posts.map((p) => postIndexEntry(p)), new Date().toISOString()),
      storable: true,
    }
  })

// ── serving ──────────────────────────────────────────────────────────────

export interface Served {
  status: number
  head: RouteArtifact['head']
  prefetched: Record<string, unknown>
  /** The page as HTML for a fetcher without JavaScript, when the route has one (#4063). */
  body?: string
}

/** What a URL is served as. A hit is a handful of document reads and no queries. */
export async function serve(url: string): Promise<Served> {
  const [n, table, blog, prefix] = await Promise.all([nav(), routeTable(), blogIndex(), titlePrefix()])
  const settings = ROUTE_SETTINGS
  // Most specific first: a post, then its page (the blog index). The page alone
  // answers `/blog/`, but not `/blog/<slug>` whose post does not exist: that
  // is not found (#3891). An unknown page has no keys at all.
  const keys = routeKeysFor(url, n.appConfig, table)
  for (const [i, key] of keys.entries()) {
    // Decided before the read: a URL naming more than its page is only ever
    // answered by its most specific key (0.4.0 review E3).
    if (i > 0 && namesBeyondPage(url)) break
    const artifact = await route(key)
    if (!artifact) continue
    return {
      status: 200,
      head: withTitlePrefix(artifact, prefix),
      prefetched: composePrefetched(artifact, n, blog, settings),
      body: artifact.body,
    }
  }
  // Not found: the site's 404 page if it has one, else its home page, with
  // status 404 and `notFound` (the path asked for) so the client says so (#3891).
  const notFound = Object.prototype.hasOwnProperty.call(table, '404') ? await route('page:404') : null
  const homePath = pagePathFor('/', n.appConfig)
  const home = !notFound && Object.prototype.hasOwnProperty.call(table, homePath) ? await route(routeKey(homePath, [])) : null
  const shown =
    notFound ??
    home ??
    routeArtifact({ pagePath: pagePathFor(url, n.appConfig), page: undefined, hydrated: {}, latestPost: undefined, settings })
  return {
    status: 404,
    head: withTitlePrefix(shown, prefix),
    prefetched: { ...composePrefetched(shown, n, blog, settings), notFound: notFoundPath(url) },
    body: shown.body,
  }
}

/** The site's host for absolute URLs at render time: config/app `host`, else SITE_HOST. */
export function siteHost(appConfig: AppConfig | undefined): string {
  return dropTrailing((appConfig as { host?: string } | undefined)?.host || process.env.SITE_HOST || '', '/')
}

/** The stored sitemap, or null when no host is configured to put in its addresses. */
export async function serveSitemap(): Promise<string | null> {
  return sitemap()
}

// ── invalidation ─────────────────────────────────────────────────────────

/** Try again a few times: about a second and a half in all, and only when the store failed. */
async function insist<T>(fn: () => Promise<T>): Promise<T> {
  for (const waitMs of [100, 400, 1000]) {
    try {
      return await fn()
    } catch {
      await new Promise((r) => setTimeout(r, waitMs))
    }
  }
  return fn()
}

/**
 * Invalidations asked for at the same moment go as one. A commit of a hundred
 * posts asks a hundred times, mostly for the same lists, and each used to be
 * its own round trips, one after another, while the writer waited (0.4.0 review T2).
 */
let gathering: { deps: Set<string>; done: Promise<unknown> } | null = null
function invalidateTogether(deps: string[]): Promise<unknown> {
  if (!gathering) {
    const batch = { deps: new Set<string>(), done: Promise.resolve() as Promise<unknown> }
    batch.done = new Promise((r) => setTimeout(r, 0)).then(() => {
      gathering = null // what is asked from here on may be of a later write: the next batch's
      return insist(() => renderStore.invalidateDependents([...batch.deps]))
    })
    gathering = batch
  }
  for (const dep of deps) gathering.deps.add(dep)
  return gathering.done
}

/**
 * After a committed write: invalidate everything computed from what it changed
 * (the document, its unique-field lookups before and after, its collection's
 * lists), cascading to everything computed from those. No rendering here.
 *
 * Tried again before giving up: until it lands, a post that was just
 * unpublished is still served to everyone (0.4.0 review T10).
 */
export const invalidateAfterWrite = (collection: string) =>
  async (_data: unknown, _roles: unknown, change?: WriteChange): Promise<void> => {
    if (!change) return
    try {
      // The LIVE config (the registry's, if that is where it comes from), not
      // the compiled one frozen at import: unique fields can change.
      const live = (await insist(() => collectionsFor(collection)))[collection]
      const lookupFields = (live?.unique as string[] | undefined) ?? []
      const id = change.path.split('/').pop() ?? ''
      await invalidateTogether(depsOfWrite(collection, id, change.before, change.after, lookupFields))
    } catch (e) {
      // Loud: a missed invalidation leaves a value stale until the backstop max age.
      log.error(
        `render: invalidation after a ${collection} write failed; pages may be stale for up to ${BACKSTOP_MAX_AGE_SECONDS}s. ` +
          'Purge them: bun scripts/render-store.js --alias <alias> purge --all --yes',
        e
      )
    }
  }
