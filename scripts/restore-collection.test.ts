/**
 * What a restore refuses (#4451). The round trip between two hosts is
 * functions/src/adapters/bun/restore-collection.test.ts.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - plain JS module, no declarations
import { chunks, planRestore, readRows } from './restore-collection-lib.js'

type Row = { id: string; data: Record<string, unknown> }
const schema = { type: 'object', properties: { slug: { type: 'string' } }, required: ['slug'], additionalProperties: false }
const config = { seq: true, immutable: true, unique: ['slug'], schema }
const row = (n: number, over: Record<string, unknown> = {}): Row => ({ id: `r${n}`, data: { slug: `s${n}`, _seq: n, _created: '2026-01-01T00:00:00.000Z', _by: { uid: 'u' }, ...over } })
const rows = [3, 1, 2].map((n) => row(n))
const empty = { rows: new Map<string, unknown>(), counter: null as number | null }
const holding = (list: Row[], counter: number | null) => ({ rows: new Map(list.map((r) => [r.id, r.data])), counter })
const plan = (over: Record<string, unknown> = {}) => planRestore({ collection: 'x:event', config, rows, target: empty, ...over })
const problem = (over: Record<string, unknown>) => plan(over).problems.join('; ')

describe('planRestore', () => {
  test('into an empty target: every row, in order, and the counter after the last', () => {
    const p = plan()
    expect(p.problems).toEqual([])
    expect(p.missing.map((r: Row) => r.data._seq)).toEqual([1, 2, 3])
    expect(p.counter).toBe(3)
  })

  test('refuses rows that are not the whole log', () => {
    expect(problem({ rows: [row(1), row(3)] })).toContain('1 number(s) between 1 and 3 are missing')
    expect(problem({ rows: [row(2), row(3)] })).toContain('missing')
    expect(problem({ rows: [] })).toContain('no rows')
    expect(problem({ rows: [row(1), row(2, { _seq: undefined })] })).toContain('no _seq on r2')
    expect(problem({ rows: [row(1), row(2, { _created: undefined })] })).toContain('no _created on r2')
  })

  test('refuses what could not have come from one collection', () => {
    expect(problem({ rows: [row(1), { ...row(2), id: 'r1' }] })).toContain('repeat an id')
    expect(problem({ rows: [row(1), { ...row(2, { _seq: 1 }) }] })).toContain('two rows have _seq 1')
    expect(problem({ rows: [row(1), row(2, { slug: 's1' })] })).toContain('"slug" must be unique')
    expect(problem({ rows: [row(1), { ...row(2), id: 'a/b' }] })).toContain('no usable id')
  })

  test('a row removed from the log on purpose is a gap to be said out loud', () => {
    const p = plan({ rows: [row(1), row(3)], allowGaps: true })
    expect([p.problems, p.counter, p.warnings.length]).toEqual([[], 3, 1])
    expect(problem({ rows: [row(1), row(3)] })).toContain('--allow-gaps')
  })

  test('a collection that can be rewritten has gaps, and may', () => {
    const p = plan({ config: { ...config, immutable: false }, rows: [row(1), row(4)] })
    expect([p.problems, p.counter]).toEqual([[], 4])
    expect(p.warnings.join()).toContain('2 number(s) between 1 and 4 are unused')
  })

  test('rows the schema refuses are refused, or kept when asked to', () => {
    const odd = [row(1), row(2, { extra: 1 })]
    expect(problem({ rows: odd })).toContain("1 row(s) do not fit the target's schema: r2")
    expect(plan({ rows: odd, allowInvalid: true }).problems).toEqual([])
  })

  test('refuses a target that holds, or ever held, anything else', () => {
    expect(problem({ target: holding([row(9)], 9) })).toContain('not empty')
    expect(problem({ target: holding([row(1, { slug: 'changed' })], 3) })).toContain('not empty')
    // Emptied since, but its numbers were given out: a replica somewhere has seen them.
    expect(problem({ target: holding([], 5) })).toContain('written to before (its counter is at 5)')
    expect(problem({ target: holding([row(1)], null) })).toContain('its counter is missing')
    expect(problem({ config: undefined })).toContain('not installed')
    expect(problem({ config: { ...config, seq: false } })).toContain('not sequenced')
  })
})

describe('chunks', () => {
  test('stay under a commit\'s limits and lose nothing', () => {
    const many = Array.from({ length: 1001 }, (_, i) => row(i + 1))
    expect([...chunks(many)].map((c) => c.length)).toEqual([400, 400, 201])
    const big = [1, 2, 3].map((n) => row(n, { slug: 'x'.repeat(900_000) }))
    expect([...chunks(big)].map((c) => c.length)).toEqual([2, 1])
    expect([...chunks([])]).toEqual([])
  })
})

describe('readRows', () => {
  const inDir = (fn: (dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), 'restore-rows-'))
    try {
      fn(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
  const file = (dir: string, value: unknown) => {
    const f = join(dir, 'export.json')
    writeFileSync(f, JSON.stringify(value))
    return f
  }
  const r = { _id: 'r1', _seq: 1 }

  test('one page, several pages or bare rows', () => {
    inDir((dir) => {
      for (const saved of [{ rows: [r], cursor: 1, more: false }, [{ rows: [r], more: false }], [r]]) {
        expect(readRows(file(dir, saved), 'x:event')).toEqual([{ id: 'r1', data: { _seq: 1 } }])
      }
    })
  })

  test('refuses an export that stops part way, and anything else', () => {
    inDir((dir) => {
      expect(() => readRows(file(dir, { rows: [r], more: true }), 'x:event')).toThrow('stops part way')
      expect(() => readRows(file(dir, { error: 'not-found' }), 'x:event')).toThrow('neither a snapshot nor a saved delta')
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ complete: false }))
      expect(() => readRows(dir, 'x:event')).toThrow('partial')
    })
  })

  test('refuses a snapshot row that holds a Firestore native', () => {
    inDir((dir) => {
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ complete: true }))
      mkdirSync(join(dir, 'x:event'))
      writeFileSync(join(dir, 'x:event', 'r1.json'), JSON.stringify({ _id: 'r1', data: { _seq: 1, at: { __type: 'timestamp', value: 'x' } } }))
      expect(() => readRows(dir, 'x:event')).toThrow('x:event/r1 holds a Firestore native')
    })
  })
})
