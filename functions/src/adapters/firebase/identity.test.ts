/**
 * Email sign-in on Firebase Auth (#4840): what happens to an account the
 * address's proven holder signs in to. Against a stubbed Auth.
 */
import { describe, expect, test } from 'bun:test'
import { pairDeviceWith, signInByEmailWith, type EmailSignInAuth } from './identity'
import { MINTED_AT } from '../../sessions-ended'
import { SIGNED_IN_BY, signInLevel } from '../../auth/sign-in-level'
import { MemoryStore } from '../../collections/store'
import { TAKEOVER_COLLECTION, takeovers } from '../../takeover'

/** A takeover with nothing on the platform to clear. */
const plain = () => takeovers(new MemoryStore(), async () => undefined)

type User = {
  uid: string
  email: string
  emailVerified: boolean
  disabled?: boolean
  phoneNumber?: string
  providerData: Array<{ providerId: string }>
  multiFactor?: { enrolledFactors: unknown[] }
}

/** `reads` is what each getUser answers, in turn (the last repeats). */
function stubAuth(user: User | null, reads: User[] = user ? [user] : []) {
  const calls: Array<[string, ...unknown[]]> = []
  let read = 0
  const auth = {
    getUserByEmail: async (email: string) => {
      calls.push(['getUserByEmail', email])
      if (!user) throw Object.assign(new Error('no user'), { code: 'auth/user-not-found' })
      return user
    },
    getUser: async (uid: string) => {
      calls.push(['getUser', uid])
      return reads[Math.min(read++, reads.length - 1)]
    },
    createUser: async (props: unknown) => {
      calls.push(['createUser', props])
      return { uid: 'new-uid' }
    },
    updateUser: async (uid: string, props: unknown) => {
      calls.push(['updateUser', uid, props])
      return user
    },
    revokeRefreshTokens: async (uid: string) => {
      calls.push(['revokeRefreshTokens', uid])
    },
    createCustomToken: async (uid: string, claims?: Record<string, unknown>) => {
      calls.push(['createCustomToken', uid, claims])
      return `token-${uid}`
    },
  } as unknown as EmailSignInAuth
  return { auth, calls }
}

const updates = (calls: Array<[string, ...unknown[]]>) =>
  calls.filter(([op]) => op === 'updateUser').map(([, , props]) => props as Record<string, unknown>)

describe('signInByEmailWith', () => {
  test('no account: one is made, verified', async () => {
    const { auth, calls } = stubAuth(null)
    expect(await signInByEmailWith(auth, 'ada@example.test', plain())).toEqual({ uid: 'new-uid', customToken: 'token-new-uid', created: true })
    expect(calls.find(([op]) => op === 'createUser')).toEqual(['createUser', { email: 'ada@example.test', emailVerified: true }])
  })

  test('a verified account is signed in to, untouched', async () => {
    const { auth, calls } = stubAuth({ uid: 'u1', email: 'ada@example.test', emailVerified: true, providerData: [{ providerId: 'google.com' }] })
    expect((await signInByEmailWith(auth, 'ada@example.test', plain())).uid).toBe('u1')
    // Untouched: looked up, and a token minted for it, nothing changed.
    expect(calls.map(([op]) => op)).toEqual(['getUserByEmail', 'createCustomToken'])
  })

  test('a disabled account is refused', async () => {
    const { auth } = stubAuth({ uid: 'u1', email: 'ada@example.test', emailVerified: true, disabled: true, providerData: [] })
    await expect(signInByEmailWith(auth, 'ada@example.test', plain())).rejects.toMatchObject({ code: 'auth/user-disabled' })
  })

  test("an unverified account someone else made: disabled and revoked first, then stripped, then enabled (0.7.0 review M1, re-review m1)", async () => {
    const made: User = {
      uid: 'u1',
      email: 'ada@example.test',
      emailVerified: false,
      phoneNumber: '+15555550100',
      providerData: [{ providerId: 'password' }, { providerId: 'google.com' }, { providerId: 'phone' }],
      multiFactor: { enrolledFactors: [{ uid: 'f1' }] },
    }
    const clean: User = { ...made, phoneNumber: undefined, providerData: [{ providerId: 'password' }], multiFactor: { enrolledFactors: [] } }
    const notes: string[] = []
    const { auth, calls } = stubAuth(made, [made, clean])
    expect((await signInByEmailWith(auth, 'ada@example.test', plain(), { note: (l) => notes.push(l) })).uid).toBe('u1')
    const order = calls.map(([op]) => op)
    expect(order.slice(0, 3)).toEqual(['getUserByEmail', 'updateUser', 'revokeRefreshTokens'])
    const [disable, strip, enable] = updates(calls)
    expect(disable).toEqual({ disabled: true, displayName: expect.stringMatching(/^takeover-[\w-]{24}$/) })
    expect(strip).toMatchObject({ providersToUnlink: ['google.com'], phoneNumber: null, multiFactor: { enrolledFactors: null } })
    expect(typeof strip.password).toBe('string')
    expect(enable).toEqual({ emailVerified: true, displayName: null, photoURL: null, disabled: false })
    expect(notes).toEqual(['signin: took over unverified account u1: unlinked google.com, phone removed, second factors removed, password replaced, profile cleared, sessions revoked'])
    expect(notes.join('')).not.toContain('@')
  })

  test('a provider linked while the first strip ran is stripped again, still disabled (#4910)', async () => {
    const made: User = { uid: 'u1', email: 'ada@example.test', emailVerified: false, providerData: [{ providerId: 'google.com' }] }
    const relinked: User = { ...made, providerData: [{ providerId: 'github.com' }] }
    const { auth, calls } = stubAuth(made, [made, relinked])
    await signInByEmailWith(auth, 'ada@example.test', plain(), { note: () => undefined })
    const all = updates(calls)
    expect(all.map((u) => u.providersToUnlink).filter(Boolean)).toEqual([['google.com'], ['github.com']])
    expect(all.at(-1)).toMatchObject({ disabled: false })
    // Enabled only after both strips.
    expect(all.findIndex((u) => u.disabled === false)).toBe(all.length - 1)
  })
})

describe('a takeover that fails partway is finished by the next code (#4992)', () => {
  type Account = User & { displayName?: string | null; photoURL?: string | null }
  /** An account that keeps what is done to it, and an Auth whose `failAt`th change fails: before it is made, or after. */
  function realAuth(start: Partial<Account> = {}) {
    const account: Account = {
      uid: 'u1', email: 'ada@example.test', emailVerified: false, disabled: false, displayName: 'Maker',
      providerData: [{ providerId: 'google.com' }, { providerId: 'password' }], ...start,
    }
    let n = 0
    const fail = { at: 0, applied: false }
    const change = (make: () => void) => {
      n++
      if (n !== fail.at) return make()
      if (fail.applied) make()
      throw Object.assign(new Error('unavailable'), { code: 'auth/internal-error' })
    }
    const auth = {
      getUserByEmail: async () => ({ ...account }),
      getUser: async () => ({ ...account }),
      updateUser: async (_uid: string, props: Record<string, unknown>) =>
        change(() => {
          // Sent and never kept: Auth shows no password, and lists providers itself.
          const { providersToUnlink, ...rest } = props as { providersToUnlink?: string[]; password?: string }
          delete rest.password
          Object.assign(account, rest)
          if (providersToUnlink) account.providerData = account.providerData.filter((p) => !providersToUnlink.includes(p.providerId))
        }),
      revokeRefreshTokens: async () => change(() => undefined),
      createCustomToken: async (uid: string) => {
        change(() => undefined)
        return `token-${uid}`
      },
    } as unknown as EmailSignInAuth
    const failAt = (at: number, applied = false) => {
      n = 0
      Object.assign(fail, { at, applied })
    }
    return { auth, account, failAt, changes: () => n }
  }
  const note = () => undefined

  test('wherever it stops, the next code signs its holder in, stripped, cleared and enabled', async () => {
    const whole = realAuth()
    await signInByEmailWith(whole.auth, 'ada@example.test', plain(), { note })
    const steps = whole.changes()
    expect(steps).toBe(5) // disable, revoke, strip, enable, mint
    for (const applied of [false, true]) {
      for (let at = 1; at <= steps; at++) {
        const store = new MemoryStore()
        const enabledWhenCleared: boolean[] = []
        const { auth, account, failAt } = realAuth()
        const takeover = takeovers(store, async () => void enabledWhenCleared.push(!account.disabled))
        failAt(at, applied)
        await expect(signInByEmailWith(auth, 'ada@example.test', takeover, { note })).rejects.toMatchObject({ code: 'auth/internal-error' })
        failAt(0)
        const where = `stopped at ${at}${applied ? ', after it was made' : ''}`
        expect([where, (await signInByEmailWith(auth, 'ada@example.test', takeover, { note })).customToken]).toEqual([where, 'token-u1'])
        expect([where, account]).toEqual([where, {
          uid: 'u1', email: 'ada@example.test', emailVerified: true, disabled: false, displayName: null, photoURL: null,
          providerData: [{ providerId: 'password' }],
        }])
        // Cleared at least once, and only while nobody could sign in.
        expect([where, enabledWhenCleared.length > 0, enabledWhenCleared.includes(true)]).toEqual([where, true, false])
      }
    }
  })

  test("the platform's own part failing leaves it to be finished too, and nothing is left behind", async () => {
    const store = new MemoryStore()
    const { auth, account } = realAuth()
    let down = true
    const takeover = takeovers(store, async () => {
      if (down) throw new Error('the store is down')
    })
    await expect(signInByEmailWith(auth, 'ada@example.test', takeover, { note })).rejects.toThrow('the store is down')
    expect([account.disabled, account.emailVerified]).toEqual([true, false])
    down = false
    const notes: string[] = []
    await signInByEmailWith(auth, 'ada@example.test', takeover, { note: (l) => notes.push(l) })
    expect([account.disabled, account.emailVerified]).toEqual([false, true])
    expect(notes[0]).toStartWith('signin: finished taking over unverified account u1')
    expect((await store.get(`${TAKEOVER_COLLECTION}/u1`)).exists).toBe(false)
  })

  test('an account an administrator disabled stays disabled, whatever it calls itself', async () => {
    const store = new MemoryStore()
    const takeover = takeovers(store, async () => undefined)
    const refused = async (start: Partial<Account>) => {
      const { auth, account } = realAuth({ disabled: true, ...start })
      await expect(signInByEmailWith(auth, 'ada@example.test', takeover, { note })).rejects.toMatchObject({ code: 'auth/user-disabled' })
      expect(account.disabled).toBe(true)
    }
    await refused({})
    await refused({ displayName: undefined })
    await refused({ displayName: 'takeover-guessed' })
    // Begun, but never disabled by the takeover: an administrator did it later.
    const mark = await takeover.begin('u1')
    await refused({ displayName: 'Maker' })
    await refused({ displayName: null, emailVerified: true })
    // Beginning again keeps the mark the account may already carry.
    expect(await takeover.begin('u1')).toBe(mark)
  })

  test('one whose address was proven just as it began is still finished, not signed in to while disabled', async () => {
    const takeover = plain()
    const { auth, account } = realAuth({ disabled: true, emailVerified: true, displayName: await takeover.begin('u1') })
    await signInByEmailWith(auth, 'ada@example.test', takeover, { note })
    expect([account.disabled, account.displayName, account.providerData]).toEqual([false, null, [{ providerId: 'password' }]])
  })
})

describe('every token the platform mints says when and how it was earned (0.8.0 re-review R2; #5030)', () => {
  const mintedClaims = (calls: Array<[string, ...unknown[]]>) =>
    calls.filter(([op]) => op === 'createCustomToken').map(([, , claims]) => (claims ?? {}) as Record<string, unknown>)
  const minted = (calls: Array<[string, ...unknown[]]>) => mintedClaims(calls).map((claims) => claims[MINTED_AT])

  test('an emailed code: each token says so, and the sign-in it starts is basic', async () => {
    for (const [user, reads] of [
      [null, []],
      [{ uid: 'u1', emailVerified: true, disabled: false, providerData: [] }, []],
      [{ uid: 'u2', emailVerified: false, disabled: false, providerData: [] }, [{ uid: 'u2', providerData: [] }]],
    ] as const) {
      const { auth, calls } = stubAuth(user as never, reads as never)
      await signInByEmailWith(auth, 'ada@example.test', plain(), { note: () => undefined })
      const [claims] = mintedClaims(calls)
      expect(claims[SIGNED_IN_BY]).toBe('email-code')
      // What Firebase's ID token for it carries: these claims, provider `custom`.
      expect(signInLevel({ ...claims, firebase: { sign_in_provider: 'custom' } }).level).toBe('basic')
    }
  })

  test('a new account, a verified one, and a takeover: each token is stamped with when it was minted', async () => {
    const before = Date.now()
    for (const [user, reads] of [
      [null, []],
      [{ uid: 'u1', emailVerified: true, disabled: false, providerData: [] }, []],
      [{ uid: 'u2', emailVerified: false, disabled: false, providerData: [] }, [{ uid: 'u2', providerData: [] }]],
    ] as const) {
      const { auth, calls } = stubAuth(user as never, reads as never)
      await signInByEmailWith(auth, 'ada@example.test', plain(), { note: () => undefined })
      const stamps = minted(calls)
      expect(stamps).toHaveLength(1)
      expect(typeof stamps[0]).toBe('number')
      expect(stamps[0] as number).toBeGreaterThanOrEqual(before)
    }
  })

  test('a paired device: an identity of its own, never the approver’s, and a token that says it was paired (D34, #5063)', async () => {
    const calls: Array<[string, ...unknown[]]> = []
    const auth = {
      getUser: async (uid: string) => ({ uid, disabled: uid === 'u-off' }),
      createUser: async (props: unknown) => {
        calls.push(['createUser', props])
        return { uid: 'u-new' }
      },
      createCustomToken: async (uid: string, claims: unknown) => {
        calls.push(['createCustomToken', uid, claims])
        return `token-for-${uid}`
      },
    } as never
    expect(await pairDeviceWith(auth, 'u-ada')).toEqual({ uid: 'u-new', customToken: 'token-for-u-new' })
    // No address, name or claim of the approver's goes with it.
    expect(calls[0]).toEqual(['createUser', {}])
    const [claims] = mintedClaims(calls)
    expect(Object.keys(claims).sort()).toEqual([MINTED_AT, SIGNED_IN_BY].sort())
    expect(signInLevel({ ...claims, firebase: { sign_in_provider: 'custom' } }).level).toBe('paired')

    calls.length = 0
    await expect(pairDeviceWith(auth, 'u-off')).rejects.toMatchObject({ code: 'auth/user-disabled' })
    expect(calls).toEqual([])
  })

  test('no call mints a token without them, anywhere in the source (a new mint site fails this)', async () => {
    const { readFileSync, readdirSync, statSync } = await import('fs')
    const { join } = await import('path')
    const root = join(import.meta.dir, '..', '..')
    const files: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name)
        if (statSync(path).isDirectory()) walk(path)
        else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) files.push(path)
      }
    }
    walk(root)
    const sites = files.flatMap((f) =>
      (readFileSync(f, 'utf8').match(/createCustomToken\([^)]*\)/g) ?? []).map((call) => [f.slice(root.length), call])
    )
    expect(sites.length).toBeGreaterThanOrEqual(3)
    // mintClaims stamps both MINTED_AT and SIGNED_IN_BY, with a method its type
    // names, so a site that builds its own claims can't drop either.
    for (const [file, call] of sites) expect([file, /mintClaims\('[a-z-]+'/.test(call)]).toEqual([file, true])
  })
})
