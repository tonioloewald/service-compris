/**
 * What an app calls beside `/doc`, over real HTTP on the Bun host: `/signin`,
 * `/outbound` and `/run` (0.7.0 review, #4892). Their own tests hand a handler
 * a request object made by the test; these go through the server that parses
 * the path, the query and the body, and through the installed manifest.
 *
 * `/outbound` reads only public addresses, so nothing here fetches a feed.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { serveLocal, type LocalHost } from './serve'
import { dataStore } from '../../datastore'
import { OUTBOX_COLLECTION, setEmailSender, testEmailSender } from '../../email'
import { identity, setIdentityProvider } from '../../identity'
import { installAsOperator } from '../../install/operator'
import type { Manifest } from '../../install/manifest'
import { RUN_MAX_BODY_BYTES } from '../../procedures/run-endpoint'
import { devToken } from '../local/identity'

const GREET = `
function greet({ input: { name: '' }, caller: null }) {
  let greeting = 'hello ' + input.name
  return { greeting }
}`
const TESTS = [{ name: 'it greets', input: { name: 'ada' }, expect: { result: { greeting: 'hello ada' } } }]
const MANIFEST = {
  manifest: 1,
  name: 'app',
  version: '1.0.0',
  collections: {},
  capabilities: {
    'app:feeds': { kind: 'outbound', accept: ['rss'], maxBytes: 100_000, perHostPerMinute: 10, access: [{ role: 'public', use: 'ALL' }] },
  },
  procedures: {
    'app:greet': { source: GREET, capabilities: [], invoke: [{ role: 'public' }], tests: TESTS },
    'app:edit': { source: GREET, capabilities: [], invoke: [{ role: 'editor' }], tests: TESTS },
  },
} as unknown as Manifest

describe('an app\'s other endpoints, over HTTP', () => {
  let dir = ''
  let host: LocalHost
  const ada = devToken({ sub: 'app-ada' })
  const NOT_FOUND = [404, { error: 'not-found', message: 'not found' }]

  /** At the functions' address, or (`site`) through a Hosting rewrite. */
  const call = async (path: string, init: { method?: string; token?: string; body?: unknown; site?: boolean } = {}) => {
    const { method = 'GET', token, body, site = false } = init
    const res = await fetch(`${host.url}${site ? '' : '/demo-local/us-central1'}/${path}`, {
      method,
      headers: {
        'X-Forwarded-For': '198.51.100.48',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    })
    const text = await res.text()
    let json: unknown = text
    try {
      json = JSON.parse(text)
    } catch {
      // not JSON: the text is the answer
    }
    return { status: res.status, body: json, headers: res.headers, seen: [res.status, json] }
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'app-endpoints-'))
    const firebaseJson = join(dir, 'firebase.json')
    writeFileSync(firebaseJson, JSON.stringify({ hosting: { public: 'site', rewrites: [{ source: '/run/**', function: 'run' }] } }))
    host = await serveLocal({ dataDir: join(dir, 'data'), port: 0, firebaseJson })
    await installAsOperator(dataStore, MANIFEST)
  })
  afterAll(async () => {
    await host?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  describe('/run', () => {
    const post = (path: string, body: unknown, more = {}) => call(path, { method: 'POST', body, ...more })

    test('the name from the path, from ?p=, and through a Hosting rewrite, which keeps /run in the path', async () => {
      const greeted = [200, { greeting: 'hello ada' }]
      expect((await post('run/app:greet', { name: 'ada' })).seen).toEqual(greeted)
      expect((await post('run/app%3Agreet', { name: 'ada' })).seen).toEqual(greeted)
      expect((await post('run?p=app:greet', { name: 'ada' })).seen).toEqual(greeted)
      expect((await post('run/app:greet', { name: 'ada' }, { site: true })).seen).toEqual(greeted)
    })

    test('a body over 256 KB is refused by its size as sent', async () => {
      const sized = (bytes: number) => {
        const empty = JSON.stringify({ name: '' }).length
        return JSON.stringify({ name: 'x'.repeat(bytes - empty) })
      }
      const over = await post('run/app:greet', sized(RUN_MAX_BODY_BYTES + 1), { token: ada })
      expect([over.status, (over.body as { error: string }).error]).toEqual([413, 'bad-request'])
      // The size at which it still runs (or fails for a reason of its own, never for size).
      expect((await post('run/app:greet', sized(RUN_MAX_BODY_BYTES), { token: ada })).status).not.toBe(413)
      // Spaces a parsed body would have lost are counted.
      expect((await post('run/app:greet', `{"name":"a"}${' '.repeat(RUN_MAX_BODY_BYTES)}`, { token: ada })).status).toBe(413)
    })

    test('a body that is not an object, a role not held, and no such procedure', async () => {
      expect((await post('run/app:greet', [1], { token: ada })).status).toBe(400)
      expect((await post('run/app:edit', { name: 'ada' }, { token: ada })).status).toBe(404)
      const unsigned = [await post('run/app:greet', [1]), await post('run/app:edit', {}), await post('run/app:none', {}), await post('run', {})]
      for (const answer of unsigned) expect(answer.seen).toEqual(NOT_FOUND)
    })
  })

  describe('/outbound', () => {
    const read = (query: string, token?: string) => call(`outbound?${query}`, { token })
    const to = (url: string) => `capability=app:feeds&url=${encodeURIComponent(url)}`

    test('a private address is refused through the installed capability', async () => {
      const refused = await read(to('http://127.0.0.1/feed.xml'), ada)
      expect(refused.status).toBe(403)
      expect(JSON.stringify(refused.body)).not.toContain('127.0.0.1')
      expect(refused.headers.get('access-control-allow-origin')).toBeNull()
      expect((await read(to('http://127.0.0.1/feed.xml'))).seen).toEqual(NOT_FOUND)
    })

    test('one capability and one url: repeated, missing or malformed is refused', async () => {
      const twice = `${to('https://a.example/')}&url=${encodeURIComponent('https://b.example/')}`
      for (const query of ['', 'capability=app:feeds', twice, 'capability=app:feeds&url=nonsense']) {
        expect([query, (await read(query, ada)).status]).toEqual([query, 400])
      }
      expect((await read(`capability=app:none&url=${encodeURIComponent('https://a.example/')}`, ada)).seen).toEqual(NOT_FOUND)
    })

    test('GET only, and it says so', async () => {
      const posted = await call('outbound', { method: 'POST', body: {} })
      expect([posted.status, posted.headers.get('allow')]).toEqual([405, 'GET'])
    })
  })

  describe('/signin', () => {
    const post = (body: unknown) => call('signin', { method: 'POST', body })
    const CODE = /\b(\d{6})\b/

    test('off on a host that sends no email', async () => {
      expect((await post({ action: 'send', email: 'ada@example.invalid' })).seen).toEqual(NOT_FOUND)
    })

    test('a code is sent, works once, and answers with the token this host mints', async () => {
      const previousSender = setEmailSender(testEmailSender(dataStore))
      const provider = identity()
      const signedIn: string[] = []
      setIdentityProvider({
        ...provider,
        signInByEmail: async (email) => {
          signedIn.push(email)
          return { uid: 'app-by-email', customToken: 'a-custom-token', created: true }
        },
      })
      try {
        const sent = await post({ action: 'send', email: ' Ada@Example.invalid ' })
        expect(sent.status).toBe(200)
        expect(sent.headers.get('cache-control')).toBe('no-store')
        const [message] = await dataStore.query(OUTBOX_COLLECTION, { orderBy: '~', limit: 5 })
        expect(message.data.to).toBe('ada@example.invalid')
        const code = CODE.exec(String(message.data.text))?.[1] as string
        // The code is in the email and nowhere in the answer.
        expect(JSON.stringify(sent.body)).not.toContain(code)

        const wrong = code === '000000' ? '000001' : '000000'
        expect((await post({ action: 'verify', email: 'ada@example.invalid', code: wrong })).seen).toEqual(NOT_FOUND)
        expect(signedIn).toEqual([])
        const verified = await post({ action: 'verify', email: 'ada@example.invalid', code })
        expect(verified.status).toBe(200)
        expect(JSON.stringify(verified.body)).toContain('a-custom-token')
        expect(signedIn).toEqual(['ada@example.invalid'])
        expect((await post({ action: 'verify', email: 'ada@example.invalid', code })).seen).toEqual(NOT_FOUND)
      } finally {
        setIdentityProvider(provider)
        setEmailSender(previousSender)
      }
    })

    test('a page on another origin may call it, without cookies', async () => {
      // An origin on this machine, named back: with dev identities the local
      // host refuses any other, and never says `*` (loopback-guard.ts).
      const res = await fetch(`${host.url}/demo-local/us-central1/signin`, {
        method: 'OPTIONS',
        headers: { Origin: 'http://localhost:3999', 'Access-Control-Request-Method': 'POST', 'X-Forwarded-For': '198.51.100.48' },
      })
      expect(res.status).toBe(204)
      expect(res.headers.get('access-control-allow-origin')).toBe('http://localhost:3999')
      expect(res.headers.get('access-control-allow-methods')).toContain('POST')
      // The answer itself never allows cookies, so a page that sent them can't read it.
      const answered = await fetch(`${host.url}/demo-local/us-central1/signin`, {
        method: 'POST',
        headers: { Origin: 'http://localhost:3999', 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.48' },
        body: JSON.stringify({ action: 'nonsense' }),
      })
      expect(answered.headers.get('access-control-allow-origin')).toBe('http://localhost:3999')
      expect(answered.headers.get('access-control-allow-credentials')).toBeNull()
    })
  })
})
