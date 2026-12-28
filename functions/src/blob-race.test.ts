/**
 * /blob when two requests meet (#2485), on the real commit over MemoryStore.
 * Each test holds one request at a chosen step while another runs to its end.
 * The rule every one of them checks: a metadata document's file exists, and
 * an object no document names is gone.
 */
import { describe, test, expect } from 'bun:test'
import { createHash } from 'crypto'
import { ALL, type CollectionMap } from './collections/access'
import { ROLES, type UserRoles } from './collections/roles'
import type { BlobMeta } from './collections/blob'
import { commitWrites } from './collections/commit'
import { MemoryStore } from './collections/store'
import { handleBlob, objectKey, type BlobDeps } from './blob-handler'

const author = { name: 'x', contacts: [], roles: [ROLES.author], principal: { uid: 'u1' } } as unknown as UserRoles
const areas: CollectionMap = {
  'blog:public': { blob: { maxBytes: 1000 }, access: { [ROLES.author]: { read: ALL, write: ALL } } },
}

/** A step some request reached, held until the test lets it go. */
function gate() {
  let open: () => void = () => undefined
  let arrived: () => void = () => undefined
  const opened = new Promise<void>((r) => (open = r))
  const reached = new Promise<void>((r) => (arrived = r))
  return { open: () => open(), reached, hold: async () => {
 arrived(); await opened
} }
}

function host() {
  const store = new MemoryStore({})
  const objects = new Map<string, Uint8Array>()
  let uploads = 0
  const base: BlobDeps = {
    collectionsFor: async () => areas,
    getMeta: async (p) => {
      const d = await store.get(p)
      return d.exists ? (d.data as BlobMeta & Record<string, unknown>) : null
    },
    commitMeta: (p, meta, collections, userRoles, { method, removing } = {}) =>
      commitWrites(store, [{ p, data: { ...meta }, ...(method ? { method } : {}) }], collections, userRoles, { accessDecided: true, removing }),
    deleteMeta: (p) =>
      store.transaction(async (tx) => {
        const d = await tx.get(p)
        if (!d.exists) return null
        tx.delete(p)
        return d.data as unknown as BlobMeta
      }),
    uploadId: () => String(++uploads).padStart(16, '0'),
    objects: {
      put: async (k, bytes) => void objects.set(k, bytes),
      delete: async (k) => void objects.delete(k),
      copy: async (from, to) => {
        const o = objects.get(from)
        if (!o) throw new Error(`no ${from}`)
        objects.set(to, o)
      },
      url: async () => null,
      head: async () => null,
      hash: async () => '',
    },
    sha256: (b) => createHash('sha256').update(b).digest('hex'),
    isTrusted: () => false,
  }
  /** The host as one request sees it: the same store, with steps replaced. */
  const seenBy = (over: Partial<BlobDeps> = {}, objs: Partial<BlobDeps['objects']> = {}): BlobDeps =>
    ({ ...base, ...over, objects: { ...base.objects, ...objs } })
  /** Every document's file is there, and nothing else is. */
  const consistent = async () => {
    const docs = await store.query('blog:public', { orderBy: '~' })
    const named = docs.map((d) => objectKey('blog:public', String(d.data.path), d.data as unknown as BlobMeta))
    expect([...objects.keys()].sort()).toEqual(named.sort())
    return docs.map((d) => String(d.data.path))
  }
  return { base, store, objects, seenBy, consistent }
}

const put = (deps: BlobDeps, path: string, body: string) =>
  handleBlob({ method: 'PUT', pathname: `/blob/blog:public/${path}`, body: new TextEncoder().encode(body), contentType: 'text/plain', userRoles: author }, deps)
const move = (deps: BlobDeps, from: string, to: string) =>
  handleBlob({ method: 'POST', pathname: '/blob', json: { op: 'move', from: { area: 'blog:public', path: from }, to: { area: 'blog:public', path: to } }, userRoles: author }, deps)

describe('two uploads to one path', () => {
  test('one refused while the other commits the same new bytes: the file survives', async () => {
    const h = host()
    const refusing = gate()
    const deleting = gate()
    // A's commit is refused, and A is held just before its rollback deletes.
    const a = put(
      h.seenBy(
        { commitMeta: async (p) => {
 await refusing.hold(); return { status: 'refused', refusal: { p, reason: 'schema', message: 'no' } }
} },
        { delete: async (k) => {
 await deleting.hold(); await h.base.objects.delete(k)
} }
      ), 'a.txt', 'same')
    await refusing.reached
    refusing.open()
    await deleting.reached
    expect(await put(h.base, 'a.txt', 'same')).toMatchObject({ status: 200 })
    deleting.open()
    expect(await a).toMatchObject({ status: 400 })
    expect(await h.consistent()).toEqual(['a.txt'])
  })

  test('changed, then changed back while the first is still tidying up: the file survives', async () => {
    const h = host()
    await put(h.base, 'a.txt', 'one')
    const tidying = gate()
    const committing = gate()
    const a = put(h.seenBy({}, { delete: async (k) => {
 await tidying.hold(); await h.base.objects.delete(k)
} }), 'a.txt', 'two')
    await tidying.reached
    const b = put(h.seenBy({ commitMeta: async (...args) => {
 await committing.hold(); return h.base.commitMeta(...args)
} }), 'a.txt', 'one')
    await committing.reached
    tidying.open()
    await a
    committing.open()
    expect(await b).toMatchObject({ status: 200 })
    expect(await h.consistent()).toEqual(['a.txt'])
  })

  test('two replaces of one file: the loser\'s object does not stay behind', async () => {
    const h = host()
    await put(h.base, 'a.txt', 'one')
    const committing = gate()
    const a = put(h.seenBy({ commitMeta: async (...args) => {
 await committing.hold(); return h.base.commitMeta(...args)
} }), 'a.txt', 'two')
    await committing.reached
    await put(h.base, 'a.txt', 'three')
    committing.open()
    await a
    expect(await h.consistent()).toEqual(['a.txt'])
  })
})

describe('a move meets another request', () => {
  const heldCopy = (h: ReturnType<typeof host>, g: ReturnType<typeof gate>) =>
    h.seenBy({}, { copy: async (from, to) => {
 await h.base.objects.copy(from, to); await g.hold()
} })

  test('two moves of one file: one wins, and there is one file', async () => {
    const h = host()
    await put(h.base, 'a.txt', 'one')
    const copied = gate()
    const first = move(heldCopy(h, copied), 'a.txt', 'b.txt')
    await copied.reached
    expect(await move(h.base, 'a.txt', 'c.txt')).toMatchObject({ status: 200 })
    copied.open()
    expect(await first).toMatchObject({ kind: 'error' })
    expect(await h.consistent()).toEqual(['c.txt'])
  })

  test('the source is replaced under the move: the new version is not deleted', async () => {
    const h = host()
    await put(h.base, 'a.txt', 'one')
    const copied = gate()
    const moving = move(heldCopy(h, copied), 'a.txt', 'b.txt')
    await copied.reached
    await put(h.base, 'a.txt', 'two')
    copied.open()
    expect(await moving).toMatchObject({ kind: 'error' })
    expect(await h.consistent()).toEqual(['a.txt'])
  })

  test('the source is moved away before the copy: not found, and nothing is left behind', async () => {
    const h = host()
    await put(h.base, 'a.txt', 'one')
    const copying = gate()
    const late = move(h.seenBy({}, { copy: async (from, to) => {
 await copying.hold(); await h.base.objects.copy(from, to)
} }), 'a.txt', 'b.txt')
    await copying.reached
    await move(h.base, 'a.txt', 'c.txt')
    copying.open()
    expect(await late).toMatchObject({ status: 404 })
    expect(await h.consistent()).toEqual(['c.txt'])
  })

  test('a delete under a replace removes the file that was there when it landed', async () => {
    const h = host()
    await put(h.base, 'a.txt', 'one')
    const landing = gate()
    const deleting = handleBlob(
      { method: 'DELETE', pathname: '/blob/blog:public/a.txt', userRoles: author },
      h.seenBy({ deleteMeta: async (p) => {
 await landing.hold(); return h.base.deleteMeta(p)
} })
    )
    await landing.reached
    await put(h.base, 'a.txt', 'two')
    landing.open()
    expect(await deleting).toMatchObject({ status: 200 })
    expect(await h.consistent()).toEqual([])
  })
})

describe('a commit that throws', () => {
  test('after it landed: the file is kept, since the document names it', async () => {
    const h = host()
    const run = put(h.seenBy({ commitMeta: async (...args) => {
 await h.base.commitMeta(...args); throw new Error('timed out')
} }), 'a.txt', 'one')
    await expect(run).rejects.toThrow('timed out')
    expect(await h.consistent()).toEqual(['a.txt'])
  })

  test('and the document can\'t be read: the file is kept, since nothing says it is unused', async () => {
    const h = host()
    let down = false
    const run = put(h.seenBy({
      commitMeta: async () => {
 down = true; throw new Error('store down')
},
      getMeta: async (p) => {
 if (down) throw new Error('store down'); return h.base.getMeta(p)
},
    }), 'a.txt', 'one')
    await expect(run).rejects.toThrow('store down')
    expect(h.objects.size).toBe(1)
  })

  test('a move whose commit throws or is refused leaves the source as it was, and no copy', async () => {
    for (const commitMeta of [
      async () => {
 throw new Error('store down')
},
      async (p: string) => ({ status: 'refused' as const, refusal: { p, reason: 'schema', message: 'no' } }),
    ]) {
      const h = host()
      await put(h.base, 'a.txt', 'one')
      const r = await move(h.seenBy({ commitMeta }), 'a.txt', 'b.txt').catch((e) => e)
      expect(r instanceof Error || r.status === 400).toBe(true)
      expect(await h.consistent()).toEqual(['a.txt'])
    }
  })
})

describe('files stored before uploads had an id', () => {
  const legacy = async () => {
    const h = host()
    const bytes = new TextEncoder().encode('old')
    const meta = { path: 'a.txt', contentType: 'text/plain', bytes: 3, sha256: h.base.sha256(bytes) }
    await h.store.set('blog:public/a.txt', meta)
    h.objects.set(`blog:public/a.txt@${meta.sha256.slice(0, 16)}`, bytes)
    await h.consistent()
    return h
  }
  test('are read, replaced, moved and deleted at the key they have', async () => {
    const read = await legacy()
    const got = await handleBlob({ method: 'GET', pathname: '/blob/blog:public/a.txt', userRoles: author }, read.base)
    expect(read.objects.has((got as { key: string }).key)).toBe(true)

    const replaced = await legacy()
    expect(await put(replaced.base, 'a.txt', 'new')).toMatchObject({ body: { status: 'replaced' } })
    expect(await replaced.consistent()).toEqual(['a.txt'])

    const moved = await legacy()
    expect(await move(moved.base, 'a.txt', 'b.txt')).toMatchObject({ body: { status: 'moved' } })
    expect(await moved.consistent()).toEqual(['b.txt'])

    const deleted = await legacy()
    expect(await handleBlob({ method: 'DELETE', pathname: '/blob/blog:public/a.txt', userRoles: author }, deleted.base)).toMatchObject({ status: 200 })
    expect(await deleted.consistent()).toEqual([])
  })
})
