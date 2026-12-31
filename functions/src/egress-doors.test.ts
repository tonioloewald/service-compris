/**
 * Every server-side request in the functions' source is a door, and only one
 * door may take a URL a caller chose: fetchPublic, through pinnedFetch
 * (egress.ts). A new `fetch(` or `http(s).request` must be added here with why
 * its destination is fixed, or go through fetchPublic (0.7.0 review, #4889).
 */
import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { readFileSync } from 'fs'
import { join, resolve } from 'path'

const ROOT = resolve(import.meta.dir, '..')

/** Each file allowed a direct request, and why its destination is not a caller's choice. */
const DOORS: Record<string, string> = {
  'src/egress.ts': "pinnedFetch: the one door for a caller's URL, after checkPublicUrl, connected to the checked address",
  'src/adapters/firebase/identity.ts': "the Firebase Management API, a fixed Google URL naming this host's own project",
  'src/gen.ts': 'the OpenAI API, a fixed URL',
}

/** Pages the platform serves: their `fetch(` calls are browser code inside a template, to the same origin. */
const PAGES = ['src/auth/consent-page.ts', 'src/claim-page.ts', 'src/install/proposal-page.ts']

const REQUEST = /\bfetch\(|\bhttps?\.(request|get)\(/

/** Packages and Node modules that open connections. `http` and `https` also hold what a server needs, so for those it is what is imported that counts. */
const CLIENTS = new Set(['http2', 'net', 'tls', 'dgram', 'undici', 'axios', 'got', 'ky', 'superagent', 'request', 'node-fetch', 'cross-fetch', 'ws'])
/** What a file may take from these without being able to connect anywhere. */
const HARMLESS: Record<string, string[]> = { net: ['isIP', 'isIPv4', 'isIPv6'], http: ['createServer', 'Server'], https: ['createServer', 'Server'], ws: ['WebSocketServer'] }

/**
 * The modules this source imports that can make a request, however the import
 * is written: `node:` or not, over several lines, renamed, `import()` or
 * `require()` (0.8.0 review m8). Read by Bun's parser, so types don't count.
 */
function clientImports(source: string): string[] {
  const code = new Bun.Transpiler({ loader: 'ts' }).transformSync(source)
  return new Bun.Transpiler({ loader: 'js' }).scanImports(code).flatMap(({ path, kind }) => {
    const name = path.replace(/^node:/, '')
    if (!CLIENTS.has(name) && name !== 'http' && name !== 'https') return []
    const harmless = HARMLESS[name]
    if (harmless && kind === 'import-statement') {
      const taken = [...code.matchAll(/import\s*([^;]*?)\s*from\s*["']([^"']+)["']/g)].filter((m) => m[2] === path).map((m) => m[1])
      const named = taken.every((t) => /^\{[^}]*\}$/.test(t))
      const names = taken.flatMap((t) => t.replace(/[{}]/g, '').split(',')).map((n) => n.trim().split(/\s+as\s+/)[0]).filter(Boolean)
      if (taken.length && named && names.every((n) => harmless.includes(n))) return []
    }
    return [name]
  })
}

describe('server-side requests (#4889)', () => {
  test('only the listed files make one, each for a stated reason', () => {
    const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'src', 'shared'], { cwd: ROOT, encoding: 'utf8' })
      .split('\n')
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.isolated.ts') && !f.endsWith('.suite.ts'))
    const found: string[] = []
    for (const file of files) {
      const source = readFileSync(join(ROOT, file), 'utf8')
      if (!(file in DOORS)) for (const name of clientImports(source)) found.push(`${file}: imports ${name}`)
      if (PAGES.includes(file)) continue
      source
        .split('\n')
        .forEach((line, i) => {
          const code = line.trim()
          if (code.startsWith('//') || code.startsWith('*')) return
          if (REQUEST.test(code) && !(file in DOORS)) found.push(`${file}:${i + 1}: ${code.slice(0, 100)}`)
        })
    }
    expect(found).toEqual([])
  })

  test('the apparatus sees what it must: every listed door still makes a request, and the pattern catches the shapes', () => {
    const makes = (source: string) => REQUEST.test(source) || clientImports(source).length > 0
    for (const file of Object.keys(DOORS)) expect([file, makes(readFileSync(join(ROOT, file), 'utf8'))]).toEqual([file, true])
    for (const shape of [
      'await fetch(url)',
      'https.request(u)',
      "import fetch from 'node-fetch'; fetch",
      "import { request } from 'https'; request(u)",
      "import { get as g } from 'http'; g(u)",
      "import { request } from 'node:https'; request(u)",
      "import {\n  createServer,\n  request,\n} from 'http'\ncreateServer(); request(u)",
      "import * as h from 'https'; h.globalAgent",
      "import http from 'http'; http",
      "const h = await import('https'); h",
      "const { request: r } = require('node:http'); r(u)",
      "import { connect } from 'node:tls'; connect(443)",
      "import { isIP, connect } from 'net'; isIP(a); connect(443)",
      "import { fetch as f } from 'undici'; f(u)",
      "import axios from 'axios'; axios(u)",
      "import got from 'got'; got(u)",
      "import WebSocket from 'ws'; new WebSocket(u)",
    ]) {
      expect([shape, makes(shape)]).toEqual([shape, true])
    }
    // A server, an address check, or types, is not a request.
    for (const shape of [
      "import { createServer, type Server } from 'http'; createServer()",
      "import type { IncomingMessage } from 'http'",
      "import { isIP } from 'net'; isIP(a)",
      "import { WebSocketServer, type WebSocket } from 'ws'; new WebSocketServer()",
    ]) {
      expect([shape, makes(shape)]).toEqual([shape, false])
    }
  })
})
