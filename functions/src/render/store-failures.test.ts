/**
 * Stored pages when something is missing or fails (0.4.0 review T8, T9, T10):
 * a document a page also wants, the site's host, the store itself.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { serveLocal, type LocalHost } from '../adapters/bun/serve'
import { dataStore } from '../datastore'
import { installAsOperator } from '../install/operator'
import { setLogSink } from '../log'
import { invalidateAfterWrite, renderStore } from './store'

const created = '2026-01-01T00:00:00.000Z'
const post = (path: string, title: string) => ({ path, title, date: '2020-01-01T00:00:00.000Z', content: 'hello', _created: created })
const saved = { flag: process.env.RENDER_ON_STORE, host: process.env.SITE_HOST }
let dir = ''
let host: LocalHost

/** Write a document and do what the endpoint does after a write. */
const write = async (collection: string, id: string, after: Record<string, unknown>) => {
  const path = `${collection}/${id}`
  const stored = await dataStore.get(path)
  const before = stored.exists ? stored.data : undefined
  await dataStore.set(path, after)
  await invalidateAfterWrite(collection)(after, null, { path, before, after })
}
const get = async (path: string) => {
  const res = await fetch(`${host.url}${path}`)
  const html = await res.text()
  return { status: res.status, title: html.match(/<title>([^<]*)/)?.[1], html }
}
/** Run with the store's `method` failing the first `times`; what was logged as an error. */
const failing = async (method: 'get' | 'invalidateDependents', times: number, fn: () => Promise<void>, matching = '') => {
  const store = renderStore as unknown as Record<string, unknown>
  const original = store[method] as (...args: unknown[]) => unknown
  const errors: string[] = []
  let left = times
  store[method] = function (this: unknown, ...args: unknown[]) {
    if (String(args[0]).includes(matching) && left-- > 0) return Promise.reject(new Error('the store is down'))
    return original.apply(this, args)
  }
  setLogSink({ info: () => undefined, warn: () => undefined, error: (...args: unknown[]) => void errors.push(args.map(String).join(' ')) })
  try {
    await fn()
  } finally {
    delete store[method]
    setLogSink(console)
  }
  return errors
}

beforeAll(async () => {
  process.env.RENDER_ON_STORE = 'true'
  delete process.env.SITE_HOST
  dir = mkdtempSync(join(tmpdir(), 'store-failures-'))
  host = await serveLocal({ dataDir: dir, port: 0, firebaseJson: join(__dirname, '../../../firebase.json') })
  await installAsOperator(dataStore, JSON.parse(readFileSync(join(__dirname, '../../../manifests/blog.json'), 'utf-8')))
  await dataStore.set('config/app', { title: 'The site', description: '', defaultPath: 'blog' })
  await dataStore.set('blog:page/blog', {
    path: 'blog',
    title: 'Blog',
    tags: ['public', 'visible'],
    source: '',
    // What the URL names, and something every page of the blog also wants.
    prefetch: [{ regexp: '^\\/(([\\w\\d]+\\/)*)([\\w-]+)\\/?$', path: 'blog:post/path=[3]' }, { path: 'blog:post/path=pinned' }],
    _created: created,
  })
  await dataStore.set('blog:post/p1', post('post-1', 'Post 1'))
})
afterAll(async () => {
  if (saved.flag === undefined) delete process.env.RENDER_ON_STORE
  else process.env.RENDER_ON_STORE = saved.flag
  if (saved.host !== undefined) process.env.SITE_HOST = saved.host
  await host?.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('a document a page also wants (T9)', () => {
  test('is left out when it is missing, and shows once it is there', async () => {
    const without = await get('/blog/post-1')
    expect([without.status, without.title]).toEqual([200, 'Post 1'])
    expect(without.html).not.toContain('The pinned one')
    await write('blog:post', 'pin', post('pinned', 'The pinned one'))
    expect((await get('/blog/post-1')).html).toContain('The pinned one')
  })

  test('a post the URL names is still a 404 when there is none', async () => {
    expect((await get('/blog/no-such-post')).status).toBe(404)
  })
})

describe('the sitemap (T8)', () => {
  const locs = (xml: string) => xml.match(/<loc>[^<]*/g) ?? []

  test('with no host configured, uses the one it was asked on, never an empty one', async () => {
    const { status, html } = await get('/sitemap.xml')
    expect(status).toBe(200)
    expect(locs(html).length).toBeGreaterThan(2)
    expect(locs(html).filter((l) => !/^<loc>https:\/\/[\w.]+\//.test(l))).toEqual([])
  })

  test('is still answered when the stored one cannot be had', async () => {
    await write('config', 'app', { title: 'The site', description: '', defaultPath: 'blog', host: 'example.org' })
    const stored = locs((await get('/sitemap.xml')).html)
    expect(stored).toContain('<loc>https://example.org/blog/2020/1/1/post-1')
    const errors = await failing('get', 1, async () => {
      const { status, html } = await get('/sitemap.xml')
      expect([status, locs(html).sort()]).toEqual([200, stored.sort()])
    }, 'sitemap')
    expect(errors.join()).toContain('the stored sitemap failed')
  })
})

describe('a post that was just unpublished (T10)', () => {
  test('is gone from what is served though the store failed twice', async () => {
    await write('blog:post', 'p2', post('post-2', 'Post 2'))
    expect((await get('/blog/post-2')).title).toBe('Post 2')
    const errors = await failing('invalidateDependents', 2, () => write('blog:post', 'p2', { ...post('post-2', 'Taken back'), date: '' }))
    expect(errors).toEqual([])
    expect((await get('/blog/post-2')).title).not.toBe('Post 2')
  })

  test('a commit of many posts refreshes the pages once, not once for each (T2)', async () => {
    const store = renderStore as unknown as Record<string, unknown>
    const original = store.invalidateDependents as (deps: string[]) => Promise<string[]>
    const rounds: string[][] = []
    store.invalidateDependents = function (this: unknown, deps: string[]) {
      rounds.push(deps)
      return original.call(this, deps)
    }
    try {
      await Promise.all(Array.from({ length: 50 }, (_, i) => write('blog:post', `many-${i}`, post(`many-${i}`, `Many ${i}`))))
    } finally {
      delete store.invalidateDependents
    }
    expect(rounds.length).toBeLessThan(5)
    expect(new Set(rounds.flat().filter((d) => d.startsWith('doc:blog:post/many-'))).size).toBe(50)
    expect((await get('/blog/many-49')).title).toBe('Many 49')
  })

  test('and when the store stays down, the log says what to run', async () => {
    const errors = await failing('invalidateDependents', 99, () => write('blog:post', 'p1', post('post-1', 'Post 1, again')))
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain('render-store.js --alias <alias> purge --all --yes')
  })
})
