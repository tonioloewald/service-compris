/**
 * Every relative link in the README resolves inside the npm tarball (0.4.0
 * review D6). The README ships in the package; a relative link to a file the
 * package leaves out is dead for anyone reading it in node_modules. Docs that
 * stay out of the package are linked absolutely: the doc site, or GitHub.
 */
import { test, expect } from 'bun:test'
import { existsSync, readFileSync } from 'fs'
import { dirname, join } from 'path'
import siteConfig from '../service-compris-site.config'

const ROOT = join(import.meta.dir, '..')
const files: string[] = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).files

const inTarball = (target: string) => files.some((f) => target === f || target.startsWith(`${f.replace(/\/$/, '')}/`))

test('relative README links point into the package', () => {
  const readme = readFileSync(join(ROOT, 'README.md'), 'utf8')
  const links = [...readme.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)].map((m) => m[1])
  expect(links.length).toBeGreaterThan(5)
  const relative = links.filter((target) => !/^[a-z]+:/i.test(target))
  expect(relative.filter((target) => !inTarball(target) || !existsSync(join(ROOT, target)))).toEqual([])
})

// The doc site publishes some of the repo's pages, not its files: a relative
// link to a source file or to a page left off it was a 404 there (0.5.0
// review, #4794). Link those on GitHub, and this checks that they are there.
test('every link on a doc-site page goes to another page of the site, or to a file that exists', () => {
  const pages = (siteConfig.docPaths as string[]).filter((p) => p.endsWith('.md'))
  expect(pages.length).toBeGreaterThan(5)
  const dead: string[] = []
  for (const page of pages) {
    const text = readFileSync(join(ROOT, page), 'utf8').replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '')
    for (const [, link] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = link.split('#')[0]
      if (target === '') continue
      const ours = /^https:\/\/github\.com\/tonioloewald\/service-compris\/(?:blob|tree)\/main\/(.+)$/.exec(target)?.[1]
      if (ours) {
        if (!existsSync(join(ROOT, ours))) dead.push(`${page}: ${link} is not in the repo`)
      } else if (!/^[a-z]+:/i.test(target) && !pages.includes(join(dirname(page), target))) {
        dead.push(`${page}: ${link} is not on the site`)
      }
    }
  }
  expect(dead).toEqual([])
})
