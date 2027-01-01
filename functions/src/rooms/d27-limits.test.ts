/**
 * The limits D27 (DECISIONS.md) names, by value (0.4.0 review E2). Anyone can
 * mint a guest, "so the limits do the work": a change to one of these is a
 * change to that decision, so make it there first, then here.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { test, expect } from 'bun:test'
import { MAX_OPEN_ROOMS, ROOM_LIFETIME_MS } from './rooms'
import { GUEST_LIFETIME_MS } from '../adapters/local/guest-identity'
import { DEFAULT_RATE_LIMIT } from '../utilities'
import { cpuMs } from '../cpu-time.suite'
import { SWEEP_EVERY_MS } from '../adapters/bun/rooms-host'
import { creationCounter, ROOM_CREATIONS_PER_HOUR } from '../room-endpoint'
import { CONNECTION_CAPS } from './relay'

const HOUR = 3600_000

// Each cap by its value, so raising one is a decision a test shows (0.5.0
// review: they were compared only with themselves).
test('the caps on rooms and sockets', () => {
  expect({ perAddress: ROOM_CREATIONS_PER_HOUR, ...CONNECTION_CAPS }).toEqual({
    perAddress: 20,
    perMemberInRoom: 4,
    perUid: 16,
    pendingPerAddress: 20,
  })
})

test('the count of rooms made per address: a window each, and a flood of addresses costs no more than its size', () => {
  let t = 0
  const counter = creationCounter(2, 1000, () => t)
  expect([counter.take('a'), counter.take('a'), counter.take('a')]).toEqual([0, 0, 1])
  t = 999
  expect(counter.take('a')).toBe(1)
  // Its own window is over, whether or not the sweep has been round.
  t = 1000
  expect([counter.take('a'), counter.take('b')]).toEqual([0, 0])
  // Those whose window is over are let go.
  t = 2000
  counter.take('c')
  expect(counter.size()).toBe(1)

  // It walked every address held at each one: 50,000 took 7.5 s.
  const hour = creationCounter(20, 3600_000, () => 0)
  const took = cpuMs(() => {
    for (let i = 0; i < 50_000; i++) hour.take(`198.51.100.${i}`)
  })
  expect(took).toBeLessThan(1500)
})

test("D27's limits", () => {
  expect({
    openRoomsPerGuest: MAX_OPEN_ROOMS,
    roomLifetimeHours: ROOM_LIFETIME_MS / HOUR,
    guestTokenHours: GUEST_LIFETIME_MS / HOUR,
    requestsPerMinute: DEFAULT_RATE_LIMIT.maxRequests * (60_000 / DEFAULT_RATE_LIMIT.windowMs),
    sweepEveryHours: SWEEP_EVERY_MS / HOUR,
  }).toEqual({
    openRoomsPerGuest: 5,
    roomLifetimeHours: 24,
    guestTokenHours: 24,
    requestsPerMinute: 100,
    sweepEveryHours: 1,
  })
})
