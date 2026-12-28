/**
 * Putting a sequenced collection back with its envelope intact (#4451): the
 * decisions, with no store and no network. scripts/restore-collection.js runs it.
 */
import fs from 'fs'
import path from 'path'
import { validate } from 'tosijs-schema'
import { STAMPED_FIELDS } from '../functions/src/collections/write-pipeline.ts'
import { collectionDir } from './backup-lib.js'

const NATIVE = ['timestamp', 'bytes', 'reference', 'geopoint']
const nativeIn = (v) =>
  v !== null && typeof v === 'object' && ((NATIVE.includes(v.__type) && 'value' in v) || Object.values(v).some(nativeIn))

/**
 * The rows of one collection, `[{ id, data }]`, from either:
 * - a `bun run backup` snapshot directory;
 * - a saved delta: what `GET /docs?p=<collection>&since=0` answered, one page
 *   (`{ rows, more }`) or an array of them, or just the rows.
 */
export function readRows(from, collection) {
  if (fs.statSync(from).isDirectory()) {
    const manifest = JSON.parse(fs.readFileSync(path.join(from, 'manifest.json'), 'utf8'))
    if (manifest.complete === false) throw new Error(`${from} is a partial snapshot`)
    const dir = path.join(from, collectionDir(collection))
    if (!fs.existsSync(dir)) throw new Error(`${from} has no ${collection}`)
    const rows = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))
      .map((d) => ({ id: d._id, data: d.data }))
    // /doc stores JSON only, so a Firestore native here was written by something else.
    const odd = rows.find((r) => nativeIn(r.data))
    if (odd) throw new Error(`${collection}/${odd.id} holds a Firestore native value: it was not written through /doc`)
    return rows
  }
  const saved = JSON.parse(fs.readFileSync(from, 'utf8'))
  const pages = Array.isArray(saved) && saved.every((p) => Array.isArray(p?.rows)) ? saved : [Array.isArray(saved) ? { rows: saved } : saved]
  if (!pages.every((p) => Array.isArray(p.rows))) throw new Error(`${from} is neither a snapshot nor a saved delta`)
  // A short page is not the last page: only `more: false` says so.
  if (pages.at(-1)?.more) throw new Error(`${from} stops part way: its last page says there is more`)
  return pages.flatMap((p) => p.rows).map(({ _id, ...data }) => ({ id: _id, data }))
}

const some = (list, n = 3) => `${list.slice(0, n).join(', ')}${list.length > n ? `, and ${list.length - n} more` : ''}`

/** Equal as JSON, whatever the order of the keys. */
export const same = (a, b) => {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false
  const [ka, kb] = [Object.keys(a), Object.keys(b)]
  return ka.length === kb.length && ka.every((k) => k in b && same(a[k], b[k]))
}

/**
 * May these rows go into this target, and which are missing from it?
 *
 * `config`: the collection as the target compiles it. `target`: what it holds,
 * `{ rows: Map<id, data>, counter: number | null }`.
 *
 * The target must be empty, and never have been written to: its counter would
 * say so. The one exception is a restore of these same rows that was
 * interrupted, which carries on.
 */
export function planRestore({ collection, config, rows, target, allowInvalid = false, allowGaps = false }) {
  const problems = []
  const warnings = []
  if (!config) return { problems: [`${collection} is not installed on the target: install its manifest there first`], warnings, missing: [], counter: 0 }
  if (!config.seq) problems.push(`${collection} is not sequenced on the target (envelope.seq)`)
  if (!rows.length) problems.push('there are no rows to restore')

  const byId = new Map(rows.map((r) => [r.id, r.data]))
  const badIds = rows.filter((r) => typeof r.id !== 'string' || !r.id || r.id.includes('/'))
  if (badIds.length) problems.push(`${badIds.length} row(s) have no usable id`)
  if (byId.size !== rows.length) problems.push(`${rows.length - byId.size} row(s) repeat an id`)

  const sorted = [...rows].sort((a, b) => a.data._seq - b.data._seq)
  const unnumbered = rows.filter((r) => !Number.isInteger(r.data._seq) || r.data._seq < 1)
  const counter = unnumbered.length || !rows.length ? 0 : sorted.at(-1).data._seq
  if (unnumbered.length) problems.push(`no _seq on ${some(unnumbered.map((r) => r.id))}`)
  else {
    const repeated = sorted.filter((r, i) => i && r.data._seq === sorted[i - 1].data._seq)
    if (repeated.length) problems.push(`two rows have _seq ${some(repeated.map((r) => r.data._seq))}`)
    const gaps = counter - new Set(sorted.map((r) => r.data._seq)).size
    // Nothing is ever renumbered or removed from an immutable collection, so a
    // gap is a row this export doesn't have: one its reader may not see, or lost.
    // Only the host's owner, in the database itself, can have removed one.
    if (gaps && config.immutable && !allowGaps) {
      problems.push(
        `${gaps} number(s) between 1 and ${counter} are missing: the export is not complete. ` +
          'If those rows were removed on purpose, by hand: --allow-gaps'
      )
    } else if (gaps) warnings.push(`${gaps} number(s) between 1 and ${counter} are unused: rows rewritten or deleted since`)
  }
  const undated = rows.filter((r) => typeof r.data._created !== 'string')
  if (undated.length) problems.push(`no _created on ${some(undated.map((r) => r.id))}`)

  for (const field of config.unique ?? []) {
    const seen = new Set()
    const twice = rows.filter(({ data }) => data[field] !== undefined && (seen.has(data[field]) || !seen.add(data[field])))
    if (twice.length) problems.push(`"${field}" must be unique, and is not on ${some(twice.map((r) => r.id))}`)
  }
  if (config.schema) {
    const invalid = rows.filter(({ data }) => {
      const content = { ...data }
      for (const f of STAMPED_FIELDS) delete content[f]
      return !validate(content, config.schema, { strict: true })
    })
    if (invalid.length) {
      const says = `${invalid.length} row(s) do not fit the target's schema: ${some(invalid.map((r) => r.id))}`
      if (allowInvalid) warnings.push(says)
      else problems.push(`${says}. An older version may have allowed them: --allow-invalid keeps them as they are`)
    }
  }

  const missing = sorted.filter((r) => !target.rows.has(r.id))
  const foreign = [...target.rows].filter(([id, data]) => !byId.has(id) || !same(byId.get(id), data))
  if (foreign.length) problems.push(`the target is not empty: it holds ${foreign.length} row(s) that are not in this export, or differ`)
  else if (target.counter === null ? target.rows.size > 0 : target.counter !== counter) {
    problems.push(`the target has been written to before (its counter ${target.counter === null ? 'is missing' : `is at ${target.counter}`})`)
  }
  if (!problems.length && target.rows.size && missing.length) warnings.push(`carrying on with a restore that stopped after ${target.rows.size} row(s)`)
  return { problems, warnings, missing, counter }
}

/** Rows in groups small enough for one atomic commit: 500 writes and 10 MiB at most on Firestore. */
export function* chunks(rows, { maxRows = 400, maxBytes = 4_000_000 } = {}) {
  let chunk = []
  let bytes = 0
  for (const row of rows) {
    const size = JSON.stringify(row.data).length * 2
    if (chunk.length && (chunk.length >= maxRows || bytes + size > maxBytes)) {
      yield chunk
      chunk = []
      bytes = 0
    }
    chunk.push(row)
    bytes += size
  }
  if (chunk.length) yield chunk
}

/**
 * Do it. The counter goes in FIRST, in the same commit as the first rows, and
 * must not exist: from then on nobody else's write can take a number of ours,
 * and a second restore is refused. The rows follow in order, so a replica that
 * looks early sees the start of the log and never a hole.
 *
 * `store`: `{ read(): Promise<{rows, counter}>, create({ counter?, rows }): Promise<void> }`;
 * `create` writes all of it or nothing, and refuses a document that exists.
 */
export async function restore({ store, plan, target, onProgress = () => undefined }) {
  let done = target.rows.size
  let counter = target.counter === null ? plan.counter : undefined
  for (const rows of chunks(plan.missing)) {
    await store.create({ counter, rows })
    counter = undefined
    done += rows.length
    onProgress(done)
  }
}
