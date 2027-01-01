/**
 * What an access filter answers, read one way everywhere (0.5.0 review, #4794).
 *
 * A filter grants by returning the row. `/blob` and `/docs` used to take one
 * that returned `undefined` for a grant: a file was served, and a list held a
 * `null`. No manifest compiles to such a filter; a hand-written config can be one.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'
import { readFileSync, readdirSync } from 'fs'
import { join } from 'path'
import { ALL, getMethodAccess, isRefusal, joinAccess, mayOrderBy, type AccessFilterFunc, type CollectionMap } from './access'
import { decideRead } from './blob'
import { listRecords } from './list'
import { makeStoreCapability } from './store-capability'
import { anonymousUser } from './roles'

const REFUSALS: Array<[string, unknown]> = [
  ['an Error', new Error('no')],
  ['undefined', undefined],
  ['null', null],
  ['false', false],
  ['an empty string', ''],
  ['true', true],
]
const answering = (value: unknown) => (async () => value) as unknown as AccessFilterFunc
const mapOf = (filter: AccessFilterFunc, extra: Record<string, unknown> = {}): CollectionMap =>
  ({ thing: { access: { public: { read: filter, list: filter } }, ...extra } }) as unknown as CollectionMap

describe('only a returned row is a grant', () => {
  for (const [name, value] of REFUSALS) {
    test(`a filter that returns ${name} refuses, in a list, a file, a procedure and a join`, async () => {
      expect(isRefusal(value)).toBe(true)
      const filter = answering(value)

      const rows = [{ path: 'thing/a', exists: true, data: { secret: 1 } }]
      const store = {
        resolve: async (p: string) => p,
        query: async () => rows,
        scan: async function* () {
          yield rows
        },
      }
      for (const fields of [false, ['secret']] as const) {
        const got = await listRecords(store as never, 'thing', { limit: 5, fields: fields as never, filter: filter as never, collections: mapOf(filter) })
        expect(got).toEqual([])
      }

      const area = mapOf(filter, { blob: { maxBytes: 10, contentTypes: ['text/plain'] } })
      expect((await decideRead(area, 'thing', { path: 'a.txt' } as never, anonymousUser)).status).toBe('refused')

      const capability = makeStoreCapability(
        mapOf(filter),
        { get: () => ({ secret: 1 }), list: () => [{ id: 'a', data: { secret: 1 } }] } as never,
        anonymousUser
      )
      expect(await capability.get('thing/a')).toBeUndefined()
      expect(await capability.list('thing')).toEqual([])

      const both = joinAccess([filter, answering(new Error('also no'))]) as AccessFilterFunc
      expect(await both({}, anonymousUser)).toBeInstanceOf(Error)
      // And one that grants still does, whichever comes first.
      for (const pair of [[filter, answering({ a: 1 })], [answering({ a: 1 }), filter]]) {
        expect(await (joinAccess(pair) as AccessFilterFunc)({}, anonymousUser)).toEqual({ a: 1 })
      }
    })
  }

  test('every call of an access filter in the sources asks isRefusal, or hands the filter to listRecords', () => {
    const root = join(import.meta.dir, '..')
    const files = (readdirSync(root, { recursive: true }) as string[]).filter(
      (f) => f.endsWith('.ts') && !/\.(test|suite|isolated)\.ts$/.test(f)
    )
    const calls: string[] = []
    const wrong: string[] = []
    for (const file of files) {
      const source = readFileSync(join(root, file), 'utf8')
      // Each names its answer, and that name is what isRefusal is asked about.
      for (const m of source.matchAll(/const (\w+) = await access\(/g)) {
        calls.push(file)
        if (!source.slice(m.index).slice(0, 700).includes(`isRefusal(${m[1]})`)) wrong.push(file)
      }
      expect([file, source.match(/await access\(/g)?.length ?? 0]).toEqual([file, calls.filter((c) => c === file).length])
    }
    expect(calls.sort()).toEqual(['collections/blob.ts', 'collections/store-capability.ts', 'doc.ts', 'doc.ts', 'docs.ts'])
    expect(wrong).toEqual([])
  })
})

describe('mayOrderBy: a list is ordered only by what its grants show', () => {
  const whole = answering({})
  const config = (access: Record<string, unknown>) => ({ thing: { access } }) as unknown as CollectionMap
  const list = (access: Record<string, unknown>, roles: string[], fields: string[] | false = false) =>
    getMethodAccess(config(access), 'thing', 'LIST', { ...anonymousUser, roles } as never, fields)

  test('a field map shows its own fields, before and after the request narrows it', () => {
    const access = { public: { list: { title: ALL, body: ALL } } }
    for (const fields of [false, ['title']] as const) {
      const got = list(access, [], fields as never)
      expect(['title', 'body', 'secret', '_created', '_by'].map((f) => mayOrderBy(got, f))).toEqual([true, true, false, true, false])
    }
  })

  test('with several grants, every one has to show the field: a row may come from any', () => {
    const access = { public: { list: { title: ALL } }, author: { list: { title: ALL, notes: ALL } }, editor: { list: whole }, admin: { list: ALL } }
    // Two field maps are one wider map.
    expect(mayOrderBy(list(access, ['author']), 'notes')).toBe(true)
    // Whole rows under one grant, narrowed ones under the other.
    expect(mayOrderBy(list(access, ['editor']), 'notes')).toBe(false)
    expect(mayOrderBy(list(access, ['editor']), 'title')).toBe(true)
    expect(mayOrderBy(list(access, ['admin']), 'notes')).toBe(true)
    expect(mayOrderBy(list({ public: { list: whole } }, []), 'anything')).toBe(true)
  })
})
