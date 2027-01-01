/**
 * How long computing takes, for tests that hold code to a time.
 *
 * It counts this process's own CPU time, in milliseconds. The wall clock also
 * counts every other program on the machine: with a busy one, a parser that
 * needs 740 ms took 2.1 s, over its limit of 2, and refused a commit that had
 * nothing to do with it. A test of a deadline or a timeout is about the wall
 * clock, and uses `performance.now()`.
 */
export function cpuMs(run: () => unknown): number {
  const before = process.cpuUsage()
  run()
  const { user, system } = process.cpuUsage(before)
  return (user + system) / 1000
}
