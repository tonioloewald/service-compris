import { describe, expect, test } from 'bun:test'
import { GRANT_TTL_MS, liveGrant } from './live-grant'

const storeOf = (grants: Record<string, unknown>) => {
  const reads: string[] = []
  const get = async (path: string) => {
    reads.push(path)
    const data = grants[path.slice('grant/'.length)]
    return { path, exists: data !== undefined, data: data ?? {} }
  }
  return { store: { get } as never, reads, grants }
}

describe('a grant as an instance remembers it (#4886)', () => {
  test('active or pending: read once in thirty seconds, then again', async () => {
    const { store, reads } = storeOf({ rss: { name: 'rss', status: 'active' }, new: { name: 'new', status: 'pending' } })
    for (const at of [0, 1, GRANT_TTL_MS - 1]) expect((await liveGrant('rss', store, at))?.name).toBe('rss')
    expect(reads).toEqual(['grant/rss'])
    await liveGrant('rss', store, GRANT_TTL_MS)
    expect(reads).toHaveLength(2)
    expect((await liveGrant('new', store, 0))?.name).toBe('new')
  })

  test('revoking and installing both take effect within thirty seconds', async () => {
    const { store, grants } = storeOf({ rss: { name: 'rss', status: 'active' } })
    await liveGrant('rss', store, 0)
    grants.rss = { name: 'rss', status: 'revoked' }
    expect(await liveGrant('rss', store, GRANT_TTL_MS)).toBeNull()
    grants.rss = { name: 'rss', status: 'active' }
    expect(await liveGrant('rss', store, GRANT_TTL_MS + 1)).toBeNull()
    expect((await liveGrant('rss', store, GRANT_TTL_MS * 2))?.name).toBe('rss')
  })

  test('names nobody installed: each read once, and however many, a real grant stays', async () => {
    const { store, reads } = storeOf({ rss: { name: 'rss', status: 'active' } })
    await liveGrant('rss', store, 0)
    await liveGrant('no-such', store, 0)
    await liveGrant('no-such', store, 1)
    expect(reads).toEqual(['grant/rss', 'grant/no-such'])
    for (let i = 0; i < 5000; i++) await liveGrant(`made-up-${i}`, store, 1)
    await liveGrant('rss', store, 2)
    expect(reads.filter((r) => r === 'grant/rss')).toHaveLength(1)
  })

  test("one host's grants are never another's", async () => {
    await liveGrant('rss', storeOf({ rss: { name: 'rss', status: 'active' } }).store, 0)
    expect(await liveGrant('rss', storeOf({}).store, 0)).toBeNull()
  })
})
