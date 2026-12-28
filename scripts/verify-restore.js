#!/usr/bin/env bun
/**
 * Live check of scripts/restore-collection.js (#4451), on a sandbox: write a
 * log through the host, save its delta, take the log away as if this were
 * another host, put it back with the script, and read the delta again.
 *
 *   bun scripts/verify-restore.js [--alias sandbox]
 *
 * It works in a library of its own, `restoretest`, and removes what it made.
 */
import { execSync, spawnSync } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import * as lib from './sandbox-lib.js'
import { firestoreRest } from './firestore-rest.js'
import { same } from './restore-collection-lib.js'

const { val } = lib.parseArgs(process.argv)
const alias = val('alias') ?? 'sandbox'
const { projectId } = lib.resolveSandbox(alias)
await lib.assertProbeAllowed(projectId, { alias })
const base = lib.functionsBaseOf(projectId, { alias })
const client = firestoreRest({ projectId, database: lib.hostDatabaseOf(projectId, { alias }), token: lib.token })
const EVENTS = 'restoretest:event'
const COUNT = 25

let step = 0
let failures = 0
const ok = (what, pass, detail = '') => {
  step++
  if (!pass) failures++
  console.log(`${pass ? '  ok' : 'FAIL'}  ${step}. ${what}${pass || detail === '' ? '' : `: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`)
}

/** Everything the library left in the database, gone: the log, its counter, and with `all` the library too. */
const wipe = async ({ all = false } = {}) => {
  const paths = [...(await client.listAll(EVENTS)).keys()].map((id) => `${EVENTS}/${id}`)
  paths.push(`system:seq/${EVENTS}`, ...(all ? ['grant/restoretest', 'manifest/restoretest@1.0.0'] : []))
  await client.commit(paths.map((p) => ({ delete: `${client.root}/${p}` })))
}

console.log(`\nverify-restore → ${projectId}\n`)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-restore-'))
const minted = execSync(`bun ${path.join(lib.projectRoot, 'scripts/sandbox-token.js')} --alias ${alias} --role restoretest --grant configurator,author --export`, { encoding: 'utf-8', cwd: lib.projectRoot })
const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${minted.match(/SANDBOX_ID_TOKEN=(\S+)/)[1]}` }
const post = (at, body) => fetch(`${base}/${at}`, { method: 'POST', headers, body: JSON.stringify(body) })
const delta = async () => (await fetch(`${base}/docs?p=${EVENTS}&since=0&c=100`, { headers })).json()
const script = (...args) => {
  const r = spawnSync('bun', [path.join(lib.projectRoot, 'scripts/restore-collection.js'), '--from', path.join(tmp, 'delta.json'), '--collection', EVENTS, '--alias', alias, ...args], { encoding: 'utf8' })
  return { code: r.status, out: (r.stdout + r.stderr).trim() }
}

try {
  await wipe({ all: true })
  const installed = await post('install', {
    manifest: {
      manifest: 1,
      name: 'restoretest',
      version: '1.0.0',
      collections: {
        [EVENTS]: {
          schema: { type: 'object', properties: { kind: { type: 'string' }, n: { type: 'number' }, tags: { type: 'array', items: { type: 'string' } }, more: { type: 'object' } }, required: ['kind'], additionalProperties: false },
          envelope: { seq: true },
          immutable: true,
          access: [{ role: 'author', read: 'ALL', write: 'ALL', list: 'ALL' }],
        },
      },
    },
  })
  ok('the library installs', installed.status === 200, `${installed.status} ${(await installed.text()).slice(0, 120)}`)
  await new Promise((r) => setTimeout(r, 7000)) // every instance looks for new rules every five seconds

  const writes = Array.from({ length: COUNT }, (_, i) => ({ p: `${EVENTS}/e${i}`, data: { kind: i % 2 ? 'made' : 'done', n: i / 2, tags: [`t${i}`, ''], more: i % 5 ? { a: null, b: [1, 2.5] } : {} } }))
  const wrote = await post('docs', { writes })
  ok(`${COUNT} rows are written through the host`, wrote.status === 200, `${wrote.status}`)
  const before = await delta()
  ok('and its delta has them all, numbered from 1', before.rows?.length === COUNT && before.cursor === COUNT && !before.more, { n: before.rows?.length, cursor: before.cursor })
  fs.writeFileSync(path.join(tmp, 'delta.json'), JSON.stringify(before))

  const full = script('--write')
  ok('restoring over the same rows does nothing', full.code === 0 && full.out.includes('Nothing to do'), full.out)

  await wipe()
  ok('taken away, the log is empty', (await delta()).rows?.length === 0)
  const dry = script()
  ok('without --write the script only says what it would do', dry.code === 0 && dry.out.includes(`Would write ${COUNT} row(s)`) && (await delta()).rows?.length === 0, dry.out)
  const done = script('--write')
  ok('with it, the rows are restored and read back', done.code === 0 && done.out.includes('read back and identical'), done.out)
  const after = await delta()
  ok('the delta from 0 is what it was, envelope included', same(after, before), { n: after.rows?.length, cursor: after.cursor })

  await post('doc', { p: `${EVENTS}/next`, data: { kind: 'made' } })
  ok(`the next write is number ${COUNT + 1}`, (await delta()).rows?.at(-1)?._seq === COUNT + 1)
  const late = script('--write')
  ok('and a restore is refused from then on', late.code === 1 && late.out.includes('not empty'), late.out)
} catch (e) {
  ok('the run finished', false, e.message)
} finally {
  await fetch(`${base}/install?name=restoretest`, { method: 'DELETE', headers }).catch(() => {})
  await wipe({ all: true })
  await lib.forgetTestUsers(projectId, { alias }, minted)
  fs.rmSync(tmp, { recursive: true, force: true })
}
console.log(failures ? `\n${failures} of ${step} checks FAILED\n` : `\nall ${step} checks passed\n`)
process.exit(failures ? 1 : 0)
