/**
 * Taking an account over, so that one which fails partway is finished by the
 * next code (#4992).
 *
 * Someone proves an address whose account was made by somebody who never
 * proved it (identity.ts `signInByEmail`). The account is disabled, what its
 * maker left is removed, and it is enabled again. Stopping in between used to
 * leave it disabled for good, refusing the one person who holds the address;
 * and stopping just after left the maker's paired devices and unused tokens
 * working, since the account was verified by then and nothing looked again.
 *
 * So everything happens while the account is disabled, and enabling it is the
 * one step that finishes. A takeover begins by keeping a **mark** here
 * (`system:takeover/<uid>`), and the provider writes the mark on the account in
 * the same call that disables it. A disabled account carrying its mark is a
 * takeover to finish. Any other was disabled by an administrator and stays so.
 * The mark is random and is never sent to anyone, so an account can't be made
 * to look half taken over.
 */
import { randomBytes } from 'crypto'
import type { DataStore } from './datastore'

export const TAKEOVER_COLLECTION = 'system:takeover'
const path = (uid: string) => `${TAKEOVER_COLLECTION}/${uid}`

/** What the identity provider calls while it takes an account over. */
export interface Takeover {
  /** The mark of a takeover begun for this account, or null. */
  begun(uid: string): Promise<string | null>
  /** Begin one, before the account is touched: its mark, the same one if it had begun already. */
  begin(uid: string): Promise<string>
  /**
   * End what the account's maker left on the platform. Called while nobody can
   * sign in to it, and before it is enabled. Safe to call again.
   */
  clear(uid: string): Promise<void>
  /** It is finished: the account is enabled. */
  finished(uid: string): Promise<void>
}

type MarkStore = Pick<DataStore, 'get' | 'transaction' | 'delete'>

const markIn = (doc: { exists: boolean; data?: Record<string, unknown> }): string | null =>
  doc.exists && typeof doc.data?.mark === 'string' && doc.data.mark ? doc.data.mark : null

export function takeovers(store: MarkStore, clear: Takeover['clear'], now: () => number = Date.now): Takeover {
  return {
    begun: async (uid) => markIn(await store.get(path(uid))),
    // Kept, never replaced: the account may already carry the one that is there.
    begin: (uid) =>
      store.transaction(async (tx) => {
        const kept = markIn(await tx.get(path(uid)))
        if (kept) return kept
        const mark = `takeover-${randomBytes(18).toString('base64url')}`
        tx.set(path(uid), { mark, at: new Date(now()).toISOString() })
        return mark
      }),
    clear,
    finished: (uid) => store.delete(path(uid)),
  }
}
