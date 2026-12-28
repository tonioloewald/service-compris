/**
 * A sequenced collection moved from one host to another, envelope and all
 * (#4451): what host A answers from `since=0`, host B then answers too. Real
 * hosts, real HTTP; the script is scripts/restore-collection.js.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { spawnSync } from 'child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { serveLocal, type LocalHost } from './serve'
import { dataStore } from '../../datastore'
import { grantRole } from '../../role-fixture.suite'
import { devToken } from '../local/identity'
import { installAsOperator } from '../../install/operator'
import { installedRegistry } from '../../install/installed'
import type { Manifest } from '../../install/manifest'
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - a plain JS script, no declarations
import { restoreCollection, storeTarget } from '../../../../scripts/restore-collection.js'

const SCRIPT = join(__dirname, '../../../../scripts/restore-collection.js')
const EVENTS = 'log:event'
const MANIFEST = {
  manifest: 1,
  name: 'log',
  version: '1.0.0',
  collections: {
    [EVENTS]: {
      schema: { type: 'object', properties: { kind: { type: 'string' }, n: { type: 'number' }, tags: { type: 'array', items: { type: 'string' } } }, required: ['kind'], additionalProperties: false },
      envelope: { seq: true },
      immutable: true,
      access: [{ role: 'author', read: 'ALL', write: 'ALL', list: 'ALL' }],
    },
  },
} as unknown as Manifest

type Row = Record<string, unknown> & { _id: string; _seq: number }
type Page = { rows: Row[]; cursor: number; more: boolean }
let root = ''

/** A host with the library installed and two authors, for as long as `fn` runs. */
async function onHost<T>(name: string, fn: (host: LocalHost) => Promise<T>): Promise<T> {
  const dataDir = join(root, name)
  mkdirSync(dataDir, { recursive: true })
  const host = await serveLocal({ dataDir, port: 0, firebaseJson: join(__dirname, '../../../../firebase.json') })
  installedRegistry.invalidate()
  try {
    if (!(await dataStore.get('grant/log')).exists) {
      await installAsOperator(dataStore, MANIFEST)
      for (const uid of ['ada', 'ben']) await grantRole(dataStore, uid, uid, ['author'])
    }
    return await fn(host)
  } finally {
    await host.close()
  }
}
const as = (uid: string) => ({ 'Authorization': `Bearer ${devToken({ uid })}`, 'Content-Type': 'application/json' })
const add = async (host: LocalHost, uid: string, id: string, data: object) => {
  const r = await fetch(`${host.url}/demo-local/us-central1/doc`, { method: 'POST', headers: as(uid), body: JSON.stringify({ p: `${EVENTS}/${id}`, data }) })
  expect([id, r.status]).toEqual([id, 200])
}
const delta = async (host: LocalHost, c = 100): Promise<Page[]> => {
  const pages: Page[] = []
  let since = 0
  do {
    const r = await fetch(`${host.url}/demo-local/us-central1/docs?p=${EVENTS}&since=${since}&c=${c}`, { headers: as('ada') })
    expect(r.status).toBe(200)
    pages.push((await r.json()) as Page)
    since = pages[pages.length - 1].cursor
  } while (pages[pages.length - 1].more)
  return pages
}
const rowsOf = (pages: Page[]) => pages.flatMap((p) => p.rows)

let exported: Page[] = []
let snapshot = ''
let saved = ''
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'restore-collection-'))
  exported = await onHost('a', async (host) => {
    for (let i = 1; i <= 23; i++) await add(host, i % 3 ? 'ada' : 'ben', `e${i}`, { kind: i % 2 ? 'made' : 'done', n: i / 2, tags: ['x', `t${i}`] })
    return delta(host, 7)
  })
  saved = join(root, 'delta.json')
  writeFileSync(saved, JSON.stringify(exported))
  // The same rows as `bun run backup` writes them.
  snapshot = join(root, 'snapshot')
  mkdirSync(join(snapshot, EVENTS), { recursive: true })
  writeFileSync(join(snapshot, 'manifest.json'), JSON.stringify({ complete: true, collections: [{ name: EVENTS, count: 23 }] }))
  for (const { _id, ...data } of rowsOf(exported)) writeFileSync(join(snapshot, EVENTS, `${_id}.json`), JSON.stringify({ _id, _collection: EVENTS, data }))
})
afterAll(() => rmSync(root, { recursive: true, force: true }))

const run = (...args: string[]) => {
  const r = spawnSync('bun', [SCRIPT, '--collection', EVENTS, ...args], { encoding: 'utf8' })
  return { code: r.status, out: r.stdout + r.stderr }
}

describe('a delta from 0 on the new host is the old one, envelope included', () => {
  test('the export is what it should be: 23 rows from two people, over several pages', () => {
    expect(exported.length).toBe(4)
    expect(rowsOf(exported).map((r) => r._seq)).toEqual(Array.from({ length: 23 }, (_, i) => i + 1))
    expect(new Set(rowsOf(exported).map((r) => (r._by as { uid?: string }).uid)).size).toBe(2)
  })

  for (const [what, from] of [['a saved delta', () => saved], ['a backup snapshot', () => snapshot]] as const) {
    test(`from ${what}, with the script`, async () => {
      const name = `b-${what.split(' ')[1]}`
      const dataDir = join(root, name)
      await onHost(name, async () => undefined) // installed, empty, stopped

      const dry = run('--from', from(), '--data', dataDir)
      expect([dry.code, dry.out]).toEqual([0, expect.stringContaining('Would write 23 row(s) and set the counter to 23')])
      await onHost(name, async (host) => expect(rowsOf(await delta(host))).toEqual([]))

      const done = run('--from', from(), '--data', dataDir, '--write')
      expect([done.code, done.out]).toEqual([0, expect.stringContaining('Restored: 23 row(s), read back and identical. The next write is 24.')])
      const again = run('--from', from(), '--data', dataDir, '--write')
      expect([again.code, again.out]).toEqual([0, expect.stringContaining('Nothing to do')])

      await onHost(name, async (host) => {
        expect(await delta(host, 7)).toEqual(exported)
        // It goes on as the old one would have, and what was restored is as immutable as before.
        await add(host, 'ben', 'e24', { kind: 'made' })
        expect(rowsOf(await delta(host)).at(-1)).toMatchObject({ _id: 'e24', _seq: 24 })
        const rewrite = await fetch(`${host.url}/demo-local/us-central1/doc`, { method: 'PUT', headers: as('ada'), body: JSON.stringify({ p: `${EVENTS}/e1`, data: { kind: 'other' } }) })
        expect(rewrite.status).toBe(409)
      })
      const late = run('--from', from(), '--data', dataDir, '--write')
      expect([late.code, late.out]).toEqual([1, expect.stringContaining('the target is not empty')])
    })
  }

  test('one that stops part way carries on, and nothing else gets in', async () => {
    await onHost('c', async (host) => {
      const target = storeTarget(dataStore, EVENTS)
      const rows = rowsOf(exported).map(({ _id, ...data }) => ({ id: _id, data }))
      await target.create({ counter: 23, rows: rows.slice(0, 9) })
      const result = await restoreCollection({ target, collection: EVENTS, rows, write: true })
      expect(result).toMatchObject({ problems: [], written: 14, warnings: ['carrying on with a restore that stopped after 9 row(s)'] })
      expect(await delta(host, 7)).toEqual(exported)
    })
  })

  test('a write that wins the race is kept, and the restore writes nothing', async () => {
    await onHost('d', async (host) => {
      const real = storeTarget(dataStore, EVENTS)
      const rows = rowsOf(exported).map(({ _id, ...data }) => ({ id: _id, data }))
      const target = {
        ...real,
        create: async (batch: unknown) => {
          await add(host, 'ben', 'first', { kind: 'made' }) // after the check, before the commit
          return real.create(batch)
        },
      }
      await expect(restoreCollection({ target, collection: EVENTS, rows, write: true })).rejects.toThrow('exists')
      expect(rowsOf(await delta(host)).map((r) => r._id)).toEqual(['first'])
    })
  })
})
