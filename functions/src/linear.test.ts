/**
 * Code that reads a stranger's input must take time in proportion to it. Four
 * reviews found one that didn't (0.4.0 T17, 0.5.0's room counter and address
 * parser, 0.8.0 B1), each time in a shape the last fix hadn't covered, so the
 * class is held here in three parts (#5008):
 *
 * - lint refuses a regex literal that can go super-linear (.eslintrc.js);
 * - a regex built at run time, which lint can't read, is on a closed list;
 * - every parser below is fed each token, and each pair of tokens, repeated to
 *   16 KB in several surroundings. That finds what lint doesn't see, such as
 *   `/<head(\s[^>]*)?>/` starting again at every `<head `.
 *
 * A new parser that input reaches without a sign-in is added to PARSERS.
 */
import { describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { readFileSync } from 'fs'
import { join, resolve } from 'path'
import { deliveryHeaders, parseBlobRoute } from './blob-handler'
import { contentTypeAllowed, validateBlobPath } from './collections/blob'
import { listOrder, modifiedAfterQuery } from './collections/list'
import { parseCollection } from './collections/namespace'
import { configKey, fieldAndValue } from './collections/store'
import { ipv6Groups, isPublicAddress } from './egress'
import { refusedUrl } from './install/outbound-capability'
import { clientKey } from './ip-ranges'
import { storedObjectPath } from './legacy-storage'
import { charsetOf, sniffFeed } from './outbound'
import { deviceOf, normaliseCode } from './pairing'
import { siteOriginFrom } from './preview/endpoint'
import { parseFeed, textOf } from './preview/feed'
import { withPreview } from './preview/head'
import { hydratedPaths, notFoundPath, pagePathFor } from './render/site'
import { normaliseEmail } from './signin'
import { firstImage, siteOrigin } from './social-meta'
import { dropTrailing } from './text'
import { rateLimitKeys } from './utilities'

const ROOT = resolve(import.meta.dir, '..')
/** For the clock. The count is exact, so it needs less. */
const SIZE = 16_384
const COUNTED = 4_096

const PLAIN = ['a', '1', ' ', '\n', '/', '.', ':', '::', ':0', ',', ';', '-', '_', '=', '"', "'", '&', '#', '?', '@', '%', '%2f', '~', '|', '\\', '\u0000', 'é', '(', ')', '[', ']', '{', '*', '+']
const MARKUP = [
  'a', ' ', '\n', '=', '"', "'", '&', '&amp;', '&#', '<', '>', '</', '/>', '<a', '<!--', '-->', '<![CDATA[', ']]>', '<?xml ', '?>', '<!DOCTYPE ', '[', ']>',
  '<item>', '<item ', '</item>', '</item ', '<guid>', '<guid ', '</guid>', '<title>', '<title ', '</title>', '<image>', '</image>', '<itunes:image href="',
]
const PAGE = ['a', ' ', '=', '"', "'", '<', '>', '<head', '<head ', '<head>', '</head', '</head ', '<meta', '<meta ', ' name', ' name=', ' property="', 'og:title', ' content="']
const POST = ['a', ' ', '"', "'", '=', '<', '>', '(', ')', '[', ']', '!', '![', '](', '![](', '![a](', '<img', '<img ', ' src', ' src=', ' src="']

/** What stands around the repeated tokens: nothing, or enough to get past the first check. */
type Around = [before: string, after: string]
const BARE: Around[] = [['', ''], ['', '!'], ['x', 'x']]

interface Parser {
  run: (input: string) => unknown
  tokens?: string[]
  around?: Around[]
  /** Around each repetition, for a parser that takes its input item by item. `§` is its number. */
  each?: Around[]
}

const RSS: Around[] = [
  ['<rss><channel>', ''],
  ['<rss><channel><title>t</title><item><guid>g</guid><title>', '</title></item></channel></rss>'],
  ['<rss><channel><item><guid>g</guid>', '</item></channel></rss>'],
]
/** Many items, each hiding something: tags that never close, and text the item's scan skips as CDATA but its title's scan reads. */
const ITEMS: Around[] = [['<item ', '</item '], ['<item><guid>g§</guid><title <![CDATA[ >', ']]></title></item>']]
const ATOM: Around[] = [['<feed>', ''], ['<feed><entry><id>g</id><title>', '</title></entry></feed>']]
const asAtom = (s: string) => s.replaceAll('item', 'entry').replaceAll('guid', 'id')
const atomTokens = MARKUP.map(asAtom)
const refuse = { hosts: ['x.example'], queryNames: ['token'], pathSegments: ['private'] }

const PARSERS: Record<string, Parser> = {
  // A feed: from whatever server the address in a link names.
  'parseFeed (rss)': { run: (s) => parseFeed(s, 'rss'), tokens: MARKUP, around: RSS },
  'parseFeed (rss), item by item': { run: (s) => parseFeed(s, 'rss'), tokens: MARKUP, around: [RSS[0]], each: ITEMS },
  'parseFeed (atom)': { run: (s) => parseFeed(s, 'atom'), tokens: atomTokens, around: ATOM },
  'parseFeed (atom), item by item': { run: (s) => parseFeed(s, 'atom'), tokens: atomTokens, around: [ATOM[0]], each: ITEMS.map(([a, b]): Around => [asAtom(a), asAtom(b)]) },
  textOf: { run: (s) => textOf(s), tokens: MARKUP },
  sniffFeed: { run: (s) => sniffFeed(Buffer.from(s)), tokens: MARKUP },
  charsetOf: { run: (s) => charsetOf(s, Buffer.from(s)), tokens: [...PLAIN, 'charset', 'encoding="', '<?xml '], around: [...BARE, ['text/xml', '"'], ['<?xml ', '?>']] },
  // Request paths and queries.
  dropTrailing: { run: (s) => dropTrailing(s, '/') },
  parseBlobRoute: { run: (s) => parseBlobRoute(s), around: [...BARE, ['/blob/blog:public/', '']] },
  validateBlobPath: { run: (s) => validateBlobPath(s) },
  storedObjectPath: { run: (s) => storedObjectPath(s), tokens: [...PLAIN, '/stored/'], around: [...BARE, ['/stored/', '\n']] },
  'the page an address names': {
    run: (s) => [pagePathFor(s, undefined), notFoundPath(s), hydratedPaths(s, [{ regexp: '/([\\w-]+)/?$', path: 'post/path=[1]' }])],
    around: [...BARE, ['/blog/', '/']],
  },
  'collection paths': { run: (s) => [configKey(s), fieldAndValue(s), parseCollection(s)] },
  'list options': {
    run: (s) => [listOrder(s), modifiedAfterQuery('', s), modifiedAfterQuery(s, '2026-01-01')],
    around: [...BARE, ['_modified', '('], ['2026-01-01T00:00:00.', 'Z']],
  },
  refusedUrl: { run: (s) => refusedUrl(refuse, new URL(s)), around: [['https://a.example/', ''], ['https://a.example/?', '']] },
  // Headers.
  'the rate-limit key': { run: (s) => rateLimitKeys({ 'x-forwarded-for': s, via: s }, undefined), around: [...BARE, ['1.2.3.4,', ',1.2.3.4']] },
  clientKey: { run: (s) => clientKey(s) },
  'IP addresses': { run: (s) => [ipv6Groups(s), isPublicAddress(s)], around: [...BARE, ['::', '1.2.3.4']] },
  siteOrigin: { run: (s) => siteOrigin({ 'x-forwarded-host': s }) },
  siteOriginFrom: { run: (s) => siteOriginFrom(s), around: [...BARE, ['a.example', '']] },
  'media types': { run: (s) => [deliveryHeaders(s), contentTypeAllowed(s, ['image/*'])], around: [...BARE, ['image/', '']] },
  deviceOf: { run: (s) => deviceOf(s), tokens: [...PLAIN, 'Edg', 'Chrome/', 'Mac OS'] },
  // Bodies.
  normaliseEmail: { run: (s) => normaliseEmail(s), around: [...BARE, ['a@', '']] },
  normaliseCode: { run: (s) => normaliseCode(s) },
  // Written by an author or the operator, but read for every visitor.
  firstImage: { run: (s) => firstImage(s), tokens: POST },
  withPreview: {
    run: (s) => withPreview(s, { title: 't', description: 'd', image: 'https://i.example/i.png' }, 'https://s.example/'),
    tokens: PAGE,
    around: [['', ''], ['<html><head>', '</head></html>']],
  },
}

/**
 * How many characters `run` had indexOf and includes look through. Exact, where
 * the clock is blind: a scanner that searches the rest of its input once per tag
 * shows here at 4 KB, and in time only at megabytes. Regexes are left to the
 * clock, which sees a slow one at 16 KB.
 */
/* eslint-disable no-extend-native -- put back before this returns */
function searched(run: () => unknown): number {
  let total = 0
  const { indexOf, includes } = String.prototype
  String.prototype.indexOf = function(needle: string, at = 0) {
    const found = indexOf.call(this, needle, at)
    total += Math.max(0, (found === -1 ? this.length : found + 1) - Math.max(0, at))
    return found
  }
  String.prototype.includes = function(needle: string, at = 0) {
    return this.indexOf(needle, at) !== -1
  }
  try {
    run()
  } finally {
    String.prototype.indexOf = indexOf
    String.prototype.includes = includes
  }
  return total
}
/* eslint-enable no-extend-native */

const fastest = (run: () => unknown, times: number) => {
  let best = Infinity
  for (let i = 0; i < times; i++) {
    const start = performance.now()
    run()
    best = Math.min(best, performance.now() - start)
  }
  return best
}

/** Each token, and each ordered pair, repeated to a size, in each surrounding. */
function* shapes({ tokens = PLAIN, around = BARE, each = [['', '']] }: Parser): Generator<{ name: string; make: (size: number) => string }> {
  for (const [before, after] of around) {
    for (const [open, close] of each) {
      for (const a of tokens) {
        for (const b of tokens) {
          const unit = open + (a === b ? a : a + b) + close
          const repeated = (n: number) => (unit.includes('§') ? Array.from({ length: n }, (_, i) => unit.replace('§', String(i))).join('') : unit.repeat(n))
          yield { name: JSON.stringify([before, unit, after]), make: (size) => before + repeated(Math.ceil(size / unit.length)) + after }
        }
      }
    }
  }
}

/** Characters searched for each character of input, at most. */
const PASSES = 60

/** Why `run` is not linear on this shape, or null. */
function superLinear(parser: Parser, make: (size: number) => string): string | null {
  const go = (s: string) => () => {
    try {
      parser.run(s)
    } catch {
      // Refusing by throwing is an answer; only how long it takes matters here.
    }
  }
  const passes = (size: number) => {
    const s = make(size)
    return searched(go(s)) / s.length
  }
  // A lot is fine for a parser that reads only the start of its input; growing with it is not.
  const few = passes(COUNTED)
  if (few > PASSES && passes(COUNTED * 4) > few * 2) return `searches ${COUNTED} characters ${Math.round(few)} times over, and more of them more often`
  // Slow once may be the machine. Slow every time, and slower than the input grew, is the code.
  const input = make(SIZE)
  if (fastest(go(input), 1) < 8) return null
  const small = fastest(go(input), 3)
  if (small < 8) return null
  const large = fastest(go(make(SIZE * 2)), 2)
  return large > small * 3 ? `${small.toFixed(0)} ms at 16 KB, ${large.toFixed(0)} ms at 32 KB` : null
}

function slowShapes(parser: Parser, most = 3): string[] {
  const found: string[] = []
  for (const { name, make } of shapes(parser)) {
    const why = superLinear(parser, make)
    if (why) found.push(`${name}: ${why}`)
    if (found.length >= most) break
  }
  return found
}

describe('time in proportion to the input, for whatever a stranger can send (#5008)', () => {
  for (const [name, parser] of Object.entries(PARSERS)) {
    test(name, () => expect(slowShapes(parser)).toEqual([]), 60_000)
  }

  test('the apparatus sees the shapes that got through before', () => {
    const toTheEnd = (s: string) => {
      // 0.8.0 B1: from each tag, look for its end in the rest of the input.
      for (let at = s.indexOf('<'); at !== -1; at = s.indexOf('<', at + 1)) s.indexOf('-->', at)
    }
    const caught: Record<string, Parser> = {
      'a scan to the end from every tag': { run: toTheEnd, tokens: ['<', '<a'] },
      'trailing slashes': { run: (s) => s.replace(/\/+$/, ''), tokens: ['/', 'a'] },
      'tags that may hold a <': { run: (s) => s.replace(/<[^>]*>/g, ''), tokens: ['<', 'a'] },
      'a head tag that may hold a <': { run: (s) => /<head(?:\s[^>]*)?>/i.exec(s), tokens: ['<head ', 'a'] },
      'a dotted quad at the end': { run: (s) => /(\d+\.\d+\.\d+\.\d+)$/.exec(s), tokens: ['1', '.'] },
    }
    for (const [name, parser] of Object.entries(caught)) expect([name, slowShapes(parser, 1).length]).toEqual([name, 1])
    expect(slowShapes({ run: (s) => s.trim().split('/').join(), tokens: ['/', ' '] })).toEqual([])
  }, 60_000)
})

test('dropTrailing takes that character off the end and nothing else', () => {
  expect(['/a//b//', '/', '', 'a', '//a'].map((s) => dropTrailing(s, '/'))).toEqual(['/a//b', '', '', 'a', '//a'])
})

describe('regexes lint cannot read (#5008)', () => {
  /** Each file that builds one at run time: whose pattern it is, and what bounds it. */
  const BUILT: Record<string, string> = {
    'src/page.ts': "a page's own pattern, written by whoever may write pages, over at most MAX_URL of the address",
    'src/render/site.ts': "a page's own pattern, at most 200 characters, over at most MAX_URL of the address",
    'src/adapters/local/http.ts': "firebase.json's rewrites and the endpoint names: the operator's own files",
    'src/preview/feed.ts': 'an attribute name from that file, in a start tag of at most TAG_MAX',
    'src/collections/document-size.ts': "Firestore's own refusal message, built from constants",
  }
  const shipped = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', 'src', 'shared'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter((f) => f.endsWith('.ts') && !/\.(test|suite|isolated)\.ts$/.test(f))
  const source = (file: string) => readFileSync(join(ROOT, file), 'utf8')

  test('are only the listed ones', () => {
    const builds = shipped.filter((f) =>
      source(f)
        .split('\n')
        .some((line) => !/^\s*(\/\/|\*|\/\*)/.test(line) && /\bRegExp\(/.test(line))
    )
    expect(builds.sort()).toEqual(Object.keys(BUILT).sort())
  })

  test('and nothing turns the lint off', () => {
    expect(shipped.filter((f) => /eslint-disable[^\n]*regexp\/|\/\* *eslint-disable *\*\//.test(source(f)))).toEqual([])
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { rules } = require('../.eslintrc.js') as { rules: Record<string, [string, unknown]> }
    expect([rules['regexp/no-super-linear-backtracking'][0], rules['regexp/no-super-linear-move'][0]]).toEqual(['error', 'error'])
  })
})
