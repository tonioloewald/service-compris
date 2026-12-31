/**
 * Small text helpers whose obvious regex is slow on hostile input.
 *
 * `/x+$/` restarts at every `x` of a run that isn't at the end, so its time
 * grows with the square of the run: a 16 KB path of slashes cost a request
 * 100 ms. `linear.test.ts` and the lint's regexp rules keep that class out.
 */

/** `s` without the `ch`s at its end. */
export function dropTrailing(s: string, ch: string): string {
  let end = s.length
  while (end > 0 && s[end - 1] === ch) end--
  return s.slice(0, end)
}
