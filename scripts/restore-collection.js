#!/usr/bin/env bun
/**
 * Put a SEQUENCED collection back exactly as it was: `_seq`, `_by` and
 * `_created` included (#4451).
 *
 *   bun scripts/restore-collection.js --from <export> --collection board:event --alias staging            # says what it would do
 *   bun scripts/restore-collection.js --from <export> --collection board:event --alias staging --write
 *   bun scripts/restore-collection.js --from <export> --collection board:event --data .local --write      # a Bun host's data directory, stopped
 *
 * `<export>` is a `bun run backup` snapshot directory, or a JSON file holding
 * what `GET /docs?p=<collection>&since=0` answered: one page, or an array of
 * the pages up to `more: false`.
 *
 * `/doc` can't do this, and should not: it numbers each write itself, signs it
 * as whoever is writing, and dates it now. So this writes to the database with
 * the operator's own credentials, which no caller of the host has, and no
 * endpoint was added for it. In exchange it checks first:
 *
 * - the collection is installed on the target, and is sequenced there;
 * - the target is EMPTY, and always was: its counter doesn't exist. (A restore
 *   of the same rows that stopped part way carries on.)
 * - the rows are complete: an immutable collection's run from 1 with no gap
 *   (`--allow-gaps`: a row was removed on purpose, in the database itself),
 *   ids and unique fields don't repeat, each has `_created`, and all fit the
 *   target's schema (`--allow-invalid` keeps rows an older version allowed).
 *
 * Afterwards it reads everything back and compares.
 *
 * Keep writers and replicas off the target until it says it is done. A write
 * that comes in the middle is numbered after the last row, so it is not lost,
 * but a replica that sees it first takes the rest as already seen.
 *
 * `_by` names people of the host the rows came from. They are kept as they are,
 * and may be nobody on this one.
 *
 * On a production host it also needs `--production`; on somebody else's,
 * `--i-own-this-host`.
 */
import fs from 'fs'
import path from 'path'
import * as lib from './sandbox-lib.js'
import { decode, encode, firestoreRest } from './firestore-rest.js'
import { planRestore, readRows, restore, same } from './restore-collection-lib.js'
import { compileManifest } from '../functions/src/install/compile.ts'
import { SEQ_COLLECTION } from '../functions/src/collections/sequence.ts'

/** The collection as its installed manifest declares it, or undefined. `get` reads one document, or null. */
export async function installedConfig(collection, get) {
  const name = collection.split(':')[0]
  const grant = await get(`grant/${name}`)
  // `pending` is a live library whose upgrade waits for approval: its version is in force.
  if (!grant?.activeVersion || grant.status === 'revoked') return undefined
  const manifest = await get(`manifest/${name}@${grant.activeVersion}`)
  return manifest ? compileManifest(manifest)[collection] : undefined
}

/** A Firestore host, over REST with the operator's token. */
export function firestoreTarget(client, collection) {
  const at = (p) => `${client.root}/${p}`
  const create = (p, data) => ({ update: { name: at(p), fields: encode(data) }, currentDocument: { exists: false } })
  const get = async (p) => {
    const fields = await client.get(p)
    return fields && decode(fields)
  }
  return {
    get,
    read: async () => ({
      rows: new Map([...(await client.listAll(collection))].map(([id, d]) => [id, decode(d.fields)])),
      counter: (await get(`${SEQ_COLLECTION}/${collection}`))?.value ?? null,
    }),
    create: ({ counter, rows }) =>
      client.commit([
        ...(counter === undefined ? [] : [create(`${SEQ_COLLECTION}/${collection}`, { value: counter, at: new Date().toJSON() })]),
        ...rows.map((r) => create(`${collection}/${r.id}`, r.data)),
      ]),
  }
}

/** A Bun host's own store. */
export function storeTarget(store, collection) {
  const get = async (p) => {
    const doc = await store.get(p)
    return doc.exists ? doc.data : null
  }
  const counterPath = `${SEQ_COLLECTION}/${collection}`
  return {
    get,
    read: async () => ({
      rows: new Map((await store.query(collection, { orderBy: '~' })).map((d) => [d.path.split('/').pop(), d.data])),
      counter: (await get(counterPath))?.value ?? null,
    }),
    create: ({ counter, rows }) =>
      store.transaction(async (tx) => {
        const docs = [...(counter === undefined ? [] : [[counterPath, { value: counter, at: new Date().toJSON() }]]), ...rows.map((r) => [`${collection}/${r.id}`, r.data])]
        for (const [p] of docs) if ((await tx.get(p)).exists) throw new Error(`${p} exists`)
        for (const [p, data] of docs) tx.set(p, data)
      }),
  }
}

/** Check, and with `write` restore and read back. Returns `{ problems, warnings, … }`; nothing is written if there is a problem. */
export async function restoreCollection({ target, collection, rows, write = false, allowInvalid = false, allowGaps = false, onProgress }) {
  const config = await installedConfig(collection, target.get)
  const before = await target.read()
  const plan = planRestore({ collection, config, rows, target: before, allowInvalid, allowGaps })
  const summary = { problems: plan.problems, warnings: plan.warnings, toWrite: plan.missing.length, counter: plan.counter, written: 0 }
  if (plan.problems.length || !write) return summary
  await restore({ store: target, plan, target: before, onProgress })
  const after = await target.read()
  const wrong = rows.filter((r) => !after.rows.has(r.id) || !same(after.rows.get(r.id), r.data))
  if (wrong.length || after.counter < plan.counter) {
    summary.problems.push(`read back, ${wrong.length} row(s) differ and the counter is at ${after.counter}: ${wrong.slice(0, 3).map((r) => r.id).join(', ')}`)
  }
  return { ...summary, written: plan.missing.length }
}

if (import.meta.main) {
  const { has, val } = lib.parseArgs(process.argv)
  const [from, collection, alias, data] = ['from', 'collection', 'alias', 'data'].map((k) => val(k))
  const stop = (message, code = 2) => {
    console.error(message)
    process.exit(code)
  }
  if (!from || !collection || Boolean(alias) === Boolean(data)) {
    stop('usage: restore-collection.js --from <snapshot dir | delta.json> --collection <name:collection> (--alias <host> | --data <dir>) [--write]')
  }
  let target
  let where
  if (data) {
    const db = path.join(data, 'host.db')
    if (!fs.existsSync(db)) stop(`${data} is not a Bun host's data directory: it has no host.db`)
    const { SqliteStore } = await import('../functions/src/adapters/sqlite/store.ts')
    target = storeTarget(new SqliteStore(db), collection)
    where = data
  } else {
    const projectId = lib.readRc().projects?.[alias]
    if (!projectId) stop(`no project for alias ${alias} in .firebaserc`)
    if (projectId === lib.productionProjectId() && !has('production')) stop(`"${alias}" is PRODUCTION (${projectId}). Add --production to confirm.`)
    await lib.assertHost(projectId, { alias })
    const database = projectId === lib.productionProjectId() ? '(default)' : lib.hostDatabaseOf(projectId, { alias })
    target = firestoreTarget(firestoreRest({ projectId, database, token: lib.token }), collection)
    where = `${projectId} (${alias})`
  }
  const rows = readRows(from, collection)
  console.log(`${rows.length} row(s) of ${collection} from ${from} → ${where}`)
  const result = await restoreCollection({
    target,
    collection,
    rows,
    write: has('write'),
    allowInvalid: has('allow-invalid'),
    allowGaps: has('allow-gaps'),
    onProgress: (n) => console.log(`   ${n} written`),
  })
  for (const w of result.warnings) console.log(`   note: ${w}`)
  if (result.problems.length) stop(`${result.written ? 'WRONG' : 'Refused, nothing written'}:\n  ${result.problems.join('\n  ')}`, 1)
  if (!result.toWrite) console.log('Nothing to do: the target already holds exactly these rows.')
  else if (!has('write')) console.log(`Would write ${result.toWrite} row(s) and set the counter to ${result.counter}. Nothing was written; re-run with --write.`)
  else console.log(`Restored: ${result.written} row(s), read back and identical. The next write is ${result.counter + 1}.`)
}
