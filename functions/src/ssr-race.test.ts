/**
 * Page rendering when reads are slow and requests overlap (#2487). The page
 * handler and the blog's run at the same time and both need to know which page
 * the request is for. That was a module variable the first set and the second
 * read, so a post's page came out with the site's own title on a cold start,
 * and could come out with another request's page (fixed in 09c2b78).
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { serveLocal, type LocalHost } from './adapters/bun/serve'
import { dataStore, setDataStoreProvider, type DataStoreProvider } from './datastore'
import { installAsOperator } from './install/operator'

const created = '2026-01-01T00:00:00.000Z'
let dir = ''
let host: LocalHost
let real: DataStoreProvider
/** Every lookup by a request's store, in order. */
const lookups: string[] = []

beforeAll(async () => {
  delete process.env.RENDER_ON_STORE // the per-request path, where the two handlers meet
  dir = mkdtempSync(join(tmpdir(), 'ssr-race-'))
  host = await serveLocal({ dataDir: dir, port: 0, firebaseJson: join(__dirname, '../../firebase.json') })
  await installAsOperator(dataStore, JSON.parse(readFileSync(join(__dirname, '../../manifests/blog.json'), 'utf-8')))
  await dataStore.set('config/app', { title: 'The site', description: '', defaultPath: 'blog' })
  for (const [path, title] of [['blog', 'Blog'], ['about', 'About us'], ['terms', 'Terms']]) {
    await dataStore.set(`blog:page/${path}`, { path, title, tags: ['public', 'visible'], source: '', _created: created })
  }
  for (const n of [1, 2]) {
    await dataStore.set(`blog:post/p${n}`, { path: `post-${n}`, title: `Post ${n}`, date: `2020-01-0${n}T00:00:00.000Z`, content: 'hello', _created: created })
  }
  // From here a request's store takes longer to say which page it is than
  // everything else takes together, which is what a cold start looks like.
  real = setDataStoreProvider(null)
  setDataStoreProvider({
    ...real,
    storeFor: (collections) => {
      const store = real.storeFor(collections)
      return new Proxy(store, {
        get(target, key) {
          const value = Reflect.get(target, key)
          if (typeof value !== 'function') return value
          if (key !== 'resolve') return value.bind(target)
          return async (path: string) => {
            lookups.push(path)
            await new Promise((r) => setTimeout(r, path.startsWith('blog:page/') ? 40 : 1))
            return target.resolve(path)
          }
        },
      })
    },
  })
})
afterAll(async () => {
  setDataStoreProvider(real)
  await host?.close()
  rmSync(dir, { recursive: true, force: true })
})

const titleOf = async (path: string) => (await (await fetch(`${host.url}${path}`)).text()).match(/<title>([^<]*)/)?.[1]

describe('the per-request render', () => {
  test("a post's page has the post's title, and looks its page up once for both handlers", async () => {
    lookups.length = 0
    expect(await titleOf('/blog/post-1')).toBe('Post 1')
    expect(lookups.filter((p) => p === 'blog:page/path=blog')).toHaveLength(1)
  })

  test('overlapping requests each get their own page', async () => {
    const paths = ['/blog/post-1', '/about', '/blog/post-2', '/terms', '/blog/post-1', '/about']
    expect(await Promise.all(paths.map(titleOf))).toEqual(['Post 1', 'About us', 'Post 2', 'Terms', 'Post 1', 'About us'])
  })
})

test('a call straight to the function, with no word from Hosting, is a page and not a crash', async () => {
  const res = await fetch(`${host.url}/demo-local/us-central1/prefetch/`)
  expect([res.status, (await res.text()).match(/<title>([^<]*)/)?.[1]]).toEqual([200, 'Post 2'])
})
