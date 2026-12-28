/**
 * storage.rules and the Cloud Storage adapter, on the Storage emulator (#2485).
 *
 * The rules are the checkout's own, loaded into the emulator by this file, so
 * what is tested is what would be deployed. scripts/storage-rules.test.ts reads
 * them as text and runs everywhere; this asks them. Skips, saying so, without
 * an emulator.
 *
 * Run: cd functions && TEST_STORAGE_EMULATOR_HOST=127.0.0.1:9299 bun test src/adapters/firebase/storage.integration.test.ts
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { createHash } from 'crypto'
import { readFileSync } from 'fs'
import { join } from 'path'
import { objectKey } from '../../blob-handler'
import { LEGACY_FOLDERS } from '../../legacy-storage'
import { cloudStorageObjects } from './cloud-storage'

const HOST = process.env.FIREBASE_STORAGE_EMULATOR_HOST ?? ''
// Refuse outright rather than trust the preload: this suite WRITES.
if (!/^127\.0\.0\.1:\d+$/.test(HOST) || !(process.env.GCLOUD_PROJECT ?? '').startsWith('demo-')) {
  throw new Error('storage: not pointed at the Storage emulator; is test-setup.ts preloaded?')
}
const BUCKET = 'demo-test.appspot.com'
const O = `http://${HOST}/v0/b/${BUCKET}/o`

let running = false
try {
  const res = await fetch(`http://${HOST}/internal/setRules`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rules: { files: [{ name: 'storage.rules', content: readFileSync(join(__dirname, '../../../../storage.rules'), 'utf-8') }] } }),
    signal: AbortSignal.timeout(5000),
  })
  running = res.ok
  if (!running) console.log(await res.text())
} catch {
  running = false
}

const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
/** A signed-in caller with these role claims, as the emulator reads them (it doesn't check the signature). */
const signedIn = (roles: string[]) =>
  `Firebase ${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: 'u1', user_id: 'u1', aud: 'demo-test', iss: 'https://securetoken.google.com/demo-test', iat: 1, exp: 9999999999, roles })}.`
const as = (auth?: string) => (auth ? { Authorization: auth } : {}) as Record<string, string>
const upload = (name: string, auth?: string) =>
  fetch(`${O}?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'Content-Type': 'text/plain', ...as(auth) }, body: 'hi' }).then((r) => r.status)
const read = (name: string, auth?: string) => fetch(`${O}/${encodeURIComponent(name)}?alt=media`, { headers: as(auth) }).then((r) => r.status)
const list = (prefix: string, auth?: string) =>
  fetch(`${O}?prefix=${encodeURIComponent(prefix)}&delimiter=/`, { headers: as(auth) }).then((r) => r.status)
const ADMIN_SDK = 'Bearer owner' // the emulator's name for a caller the rules don't apply to

if (!running) {
  test('storage.rules and the Cloud Storage adapter', () => {
    console.log(`   [SKIPPED] Storage emulator not running at ${HOST}: storage.rules NOT verified`)
  })
} else {
  const everyone = [undefined, signedIn([]), signedIn(['author', 'editor']), signedIn(['admin', 'developer', 'owner', 'configurator'])]

  describe('storage.rules', () => {
    const legacy = LEGACY_FOLDERS.map((f) => `${f}/u1/a.txt`)
    const areaKeys = ['blog:public', 'blog:private', 'users:u1'].map((area) => objectKey(area, 'a.txt', { sha256: 'a'.repeat(64), object: 'b'.repeat(16) }))
    const closed = [...areaKeys, 'a.txt', 'other/a.txt', 'Blog/a.txt', 'blog:/a.txt', 'publicx/a.txt']
    beforeAll(async () => {
      for (const name of [...legacy, ...closed]) expect(await upload(name, ADMIN_SDK)).toBe(200)
    })

    test('anyone reads every legacy folder: the rules allow all that /stored does', async () => {
      for (const who of everyone) for (const name of legacy) expect([name, await read(name, who)]).toEqual([name, 200])
    })

    test('nobody reads anything else, whatever their roles: a storage area is served only by /blob', async () => {
      for (const who of everyone) for (const name of closed) expect([name, await read(name, who)]).toEqual([name, 403])
    })

    test('nobody lists a storage area, or the bucket', async () => {
      for (const who of everyone) {
        for (const prefix of ['', 'blog:private/', 'blog:public/', 'other/']) expect([prefix, await list(prefix, who)]).toEqual([prefix, 403])
      }
    })

    test('only public/ takes a direct write, from an admin, developer or owner', async () => {
      for (const role of ['admin', 'developer', 'owner']) expect([role, await upload('public/new.txt', signedIn([role]))]).toEqual([role, 200])
      for (const who of [undefined, signedIn([]), signedIn(['author']), signedIn(['configurator'])]) expect(await upload('public/new.txt', who)).toBe(403)
      for (const who of everyone) {
        for (const name of ['blog/new.txt', 'users/u1/new.txt', 'blog:public/new.txt', 'blog:private/new.txt', 'new.txt']) {
          expect([name, await upload(name, who)]).toEqual([name, 403])
        }
      }
    })
  })

  describe('the Cloud Storage adapter', () => {
    const objects = cloudStorageObjects({ onCannotSign: () => undefined })
    // The bucket by name, as a shared host has it: the SDK's app may already
    // have been started by another test file, with no default bucket.
    const shared = { HOST_BUCKET: BUCKET, HOST_DATABASE: 'unused', HOST_CODEBASE: 'unused', HOST_SITE: 'none' }
    const before = Object.fromEntries(Object.keys(shared).map((k) => [k, process.env[k]]))
    beforeAll(() => void Object.assign(process.env, shared))
    afterAll(() => {
      for (const [k, v] of Object.entries(before)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    })
    const tokensOf = async (name: string) =>
      (await (await fetch(`http://${HOST}/storage/v1/b/${BUCKET}/o/${encodeURIComponent(name)}`, { headers: as(ADMIN_SDK) })).json()).metadata?.firebaseStorageDownloadTokens

    test('stores a view of a larger buffer as only its own bytes', async () => {
      const all = Buffer.from('before-THE FILE-after')
      const view = all.subarray(7, 15)
      await objects.put('blog:private/view', view, 'text/plain')
      expect(await objects.head('blog:private/view')).toEqual({ bytes: 8, contentType: 'text/plain' })
      expect(await objects.hash('blog:private/view')).toBe(createHash('sha256').update('THE FILE').digest('hex'))
    })

    test('no object in an area has a download token, a copy of a legacy file that had one included', async () => {
      // A token is a link that skips the rules for good, and the Storage SDK
      // gives one to every file it uploads.
      expect(await upload('blog/tokened.txt', ADMIN_SDK)).toBe(200)
      expect(await tokensOf('blog/tokened.txt')).toBeTruthy()
      await objects.copy('blog/tokened.txt', 'blog:private/copied')
      expect(await tokensOf('blog:private/copied')).toBeUndefined()
      expect(await objects.head('blog:private/copied')).toEqual({ bytes: 2, contentType: 'text/plain' })
      await objects.put('blog:private/put', Buffer.from('hi'), 'text/plain')
      expect(await tokensOf('blog:private/put')).toBeUndefined()
    })

    test('deleting is quiet when the object is already gone', async () => {
      await objects.delete('blog:private/view')
      await objects.delete('blog:private/view')
      expect(await objects.head('blog:private/view')).toBeNull()
    })
  })
}
