/**
 * A manifest's grant as an instance remembers it, for the endpoints that act on
 * one per call: `/outbound`'s capability and `/run`'s procedure. They used to
 * keep a cache each, alike but for how each could be filled (#4886).
 *
 * - **An install or a revocation takes effect within GRANT_TTL_MS** on an
 *   instance that already read the grant, and at once on one that hadn't.
 * - **A name nobody installed is remembered apart,** and only so many of them:
 *   a stranger making names up costs a read each, and never pushes a real
 *   grant out. Real ones are as many as the host has installed.
 */
import type { DataStore } from '../datastore'
import type { Grant } from './apply'

export const GRANT_TTL_MS = 30_000
const UNKNOWN_MAX = 1000

interface Remembered {
  grants: Map<string, { at: number; grant: Grant }>
  unknown: Map<string, number>
}
/** By store, so one host's grants are never another's (tests make many). */
const remembered = new WeakMap<object, Remembered>()

/** The grant `namespace` was installed with, or null when there is none or it was revoked. */
export async function liveGrant(namespace: string, store: Pick<DataStore, 'get'>, now: number = Date.now()): Promise<Grant | null> {
  let memory = remembered.get(store)
  if (!memory) remembered.set(store, (memory = { grants: new Map(), unknown: new Map() }))
  const { grants, unknown } = memory
  const fresh = (at: number | undefined) => at !== undefined && now - at < GRANT_TTL_MS
  const kept = grants.get(namespace)
  if (kept && fresh(kept.at)) return kept.grant
  if (fresh(unknown.get(namespace))) return null

  const doc = await store.get(`grant/${namespace}`)
  const grant = doc.exists ? (doc.data as unknown as Grant) : null
  if (grant && (grant.status === 'active' || grant.status === 'pending')) {
    unknown.delete(namespace)
    grants.set(namespace, { at: now, grant })
    return grant
  }
  grants.delete(namespace)
  if (unknown.size >= UNKNOWN_MAX) unknown.clear()
  unknown.set(namespace, now)
  return null
}
