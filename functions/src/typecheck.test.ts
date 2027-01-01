/**
 * Every source here typechecks, the tests and the Bun-only adapters included.
 *
 * The Node build (tsconfig.json) leaves those out, since they must not reach
 * lib/, so its check says nothing about them: a changed signature left five
 * callers in the tests that only failed when they ran (#1621, #6271).
 * tsconfig.bun.json takes everything in, against Bun's types.
 *
 * Run: cd functions && bun test src/typecheck.test.ts
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { test, expect } from 'bun:test'
import { spawnSync } from 'child_process'
import { join } from 'path'

test('the functions, their tests and the Bun adapters typecheck', () => {
  const root = join(__dirname, '..')
  const tsc = spawnSync(join(root, 'node_modules/.bin/tsc'), ['-p', 'tsconfig.bun.json', '--pretty', 'false'], { cwd: root, encoding: 'utf8' })
  expect(tsc.stdout + tsc.stderr).toBe('')
  expect(tsc.status).toBe(0)
}, 60_000)
