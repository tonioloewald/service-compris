/**
 * The compiled functions, under the Node that Cloud Functions runs: do they
 * load, what do they load at cold start, and does a stored procedure compile
 * and run (0.7.0 review, #4892, #4916)?
 *
 *   node scripts/smoke-functions.cjs      # after `npm --prefix functions run build`
 *
 * Nothing else asks. The tests run the TypeScript under Bun, and tjs-lang gives
 * Bun its sources and Node its built files, so a build that is broken, or
 * missing from what npm installs, would first be seen in production. It runs
 * before every functions deploy (firebase.json `predeploy`) and in preflight.
 */
const path = require('path')
const assert = require('assert')

if (process.versions.bun) throw new Error('run this with node: under Bun it would test what the tests already do')
const lib = path.join(__dirname, '../functions/lib/src')

const GREET = `
function greet({ input: { name: '' }, caller: null }) {
  let greeting = 'hello ' + input.name
  return { greeting }
}`
const READ = `
function read({ input: { url: '' }, caller: null }) {
  let answer = feedItem({ url: input.url, id: 'a' })
  return { found: answer.found }
}`

// Loaded on first use, by `/run` and the install gate alone: at cold start they
// cost every function about a third more load time (0.7.0 review M4).
const heavyLoaded = () => Object.keys(require.cache).filter((file) => /[\\/]node_modules[\\/](tjs-lang|@apple[\\/]app-store-server-library)[\\/]/.test(file))

async function main() {
  // What a cold start loads, asked of Node. cold-start.test.ts reads the source
  // for imports, and can't see an `import()` at the top of a file (#4916).
  require(path.join(lib, 'index.js'))
  await new Promise((done) => setTimeout(done, 50))
  const early = heavyLoaded()
  assert.deepEqual(early.slice(0, 3), [], `${early.length} modules of tjs-lang or Apple's library load at cold start`)
  const atColdStart = Object.keys(require.cache).length

  // Every endpoint, with all each of them imports. It names no vendor, so
  // nothing here needs a project or signs in to anything.
  const { ENDPOINTS } = require(path.join(lib, 'kernel.js'))
  for (const [name, { handler }] of Object.entries(ENDPOINTS)) assert.equal(typeof handler, 'function', `${name} has no handler`)

  const vm = require(path.join(lib, 'procedures/vm.js'))
  require(path.join(lib, 'procedures/appstore.js'))
  for (const name of ['tjs-lang', 'app-store-server-library']) assert.ok(heavyLoaded().some((file) => file.includes(name)), `the cold-start check can't see ${name}`)
  const compiled = vm.compileProcedure(GREET, [])
  assert.ok(compiled.ast, `a procedure does not compile: ${compiled.error}`)
  const ran = await vm.runProcedure(compiled.ast, { input: { name: 'node' }, caller: { uid: null, person: null, roles: [] } }, {}, { fuel: 1000 })
  assert.deepEqual([ran.error, ran.result], [undefined, { greeting: 'hello node' }])
  const broken = vm.compileProcedure('function broken( {', [])
  assert.ok(broken.error, 'a source that does not compile was accepted')
  // An atom of the platform's own is declared to the compiler only with its capability.
  assert.ok(vm.compileProcedure(READ, ['outbound']).ast, 'a procedure with a capability does not compile')

  console.log(`compiled functions: ${Object.keys(ENDPOINTS).length} endpoints load under Node ${process.version} (${atColdStart} modules at cold start), and a stored procedure runs`)
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(`\nThe compiled functions do not work under Node ${process.version}:\n`, e)
    process.exit(1)
  }
)
