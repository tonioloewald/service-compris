/**
 * The /blob request handler (board #1136, step 2) — every decision and every
 * ordering, with the store, the metadata and the clock INJECTED, so it is
 * tested against in-memory fakes. `blob-endpoint.ts` wires it to Firebase.
 *
 * ## Routes
 *
 *   GET    /blob/<area>/<path>   → 302 to the file (public: stable, cacheable;
 *                                  private: a short-lived signed link after the
 *                                  access check)
 *   PUT    /blob/<area>/<path>   → store the request body (Content-Type header)
 *   DELETE /blob/<area>/<path>   → delete the file and its metadata
 *   POST   /blob  {op: "move", from: {area, path}, to: {area, path}}
 *   POST   /blob  {op: "import", from: "<legacy object path>", to: {area, path}}
 *
 * ## Consistency: every upload is its own object
 *
 * The bytes of one upload live at a key no other upload has: the content hash
 * plus an id made for that upload, which the metadata records as `object`. A
 * replace writes the new object, commits the metadata, then deletes the object
 * that commit replaced; a commit that fails deletes only the object its own
 * request wrote. So no request ever deletes an object another one relies on,
 * and "a metadata document exists" always means "its file exists". The worst a
 * crash can leave is an orphaned object: cost, never corruption.
 *
 * Until 0.9.0 the key was the hash alone. Two uploads of the same bytes then
 * shared an object, and one request's clean-up could delete the file another
 * had just committed (#2485). Those files keep their keys: no `object` in the
 * metadata means the hash alone.
 */
import {
  blobDocId,
  canWriteArea,
  decideDelete,
  decideMove,
  decidePut,
  decideRead,
  isBlobStore,
  isSingleMediaType,
  validateBlobPath,
  type BlobMeta,
  type BlobRefusal,
} from './collections/blob'
import type { CollectionMap } from './collections/access'
import type { UserRoles } from './collections/roles'
import type { CommitDeps, CommitOutcome } from './collections/commit'
import { isLegacyObjectPath } from './legacy-storage'

/** Largest body the endpoint accepts at all, whatever an area allows. */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024

/**
 * Where the file a metadata document describes is stored. Never in a legacy
 * folder: the legacy readers serve those to anyone, whatever an area's rules
 * say. An area's name has a namespace, so this refuses only a mistake.
 */
export function objectKey(area: string, path: string, meta: Pick<BlobMeta, 'sha256' | 'object'>): string {
  const key = `${area}/${path}@${meta.sha256.slice(0, 16)}${meta.object ? `-${meta.object}` : ''}`
  if (isLegacyObjectPath(key)) throw new Error(`a storage area can't be a legacy folder: ${area}`)
  return key
}

export interface ObjectStore {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>
  delete(key: string): Promise<void>
  copy(from: string, to: string): Promise<void>
  /** Size and stored type of an object, without reading it; null when it does not exist. */
  head(key: string): Promise<{ bytes: number; contentType: string } | null>
  /** sha256 of an object's bytes, computed by streaming it (never buffered whole). */
  hash(key: string): Promise<string>
  /**
   * A URL for the object that serves it as `contentType`, or null when this
   * substrate cannot sign (emulator, or no signBlob permission).
   */
  url(key: string, ttlSeconds: number, contentType: string): Promise<string | null>
}

export interface BlobDeps {
  collectionsFor(area: string): Promise<CollectionMap>
  getMeta(docPath: string): Promise<(BlobMeta & Record<string, unknown>) | null>
  /** Commit a metadata document through the write pipeline (provenance, schema). */
  commitMeta(
    docPath: string,
    meta: BlobMeta,
    collections: CollectionMap,
    userRoles: UserRoles,
    options?: {
      /** 'POST' = must not exist yet (a move, an import); omitted = upsert (an upload). */
      method?: 'POST'
      /** Removed in the same commit: a move's source, if it is still the one that was copied. */
      removing?: CommitDeps['removing']
    }
  ): Promise<CommitOutcome>
  /** Remove a metadata document; returns the one that was there when it landed. */
  deleteMeta(docPath: string): Promise<BlobMeta | null>
  objects: ObjectStore
  /** A fresh id for one upload's object: 16 hex digits. */
  uploadId(): string
  sha256(bytes: Uint8Array): string
  /** D35's trusted caller (`isTrusted`): only it is told a refusal was a refusal. */
  isTrusted(userRoles: UserRoles): boolean
}

export type BlobResponse =
  | { kind: 'json'; status: number; body: Record<string, unknown> }
  | { kind: 'error'; status: number; error: string; message: string; extra?: Record<string, unknown> }
  | { kind: 'redirect'; url: string; cacheControl: string }
  | { kind: 'stream'; key: string; contentType: string; cacheControl: string; headers: Record<string, string> }

/**
 * Headers for bytes served FROM THIS ORIGIN (the stream fallback, and /blob is
 * rewritten onto the site's own domain). A redirect lands on the storage host,
 * a different origin; a stream does not — so an uploaded SVG or anything a
 * browser might read as HTML would run script as the site.
 *
 * Never sniff, and SANDBOX BY DEFAULT: only an allowlist of inert media (one
 * exact type each — see isSingleMediaType) is served without the sandbox CSP.
 * A denylist of scriptable types was bypassed by a comma-joined type, and
 * misses `+xml` and whatever comes next (0.3.0 review B1).
 */
/**
 * THE sandbox policy for files served from the site's origin. firebase.json's
 * Hosting header rule for /blob and /stored must use this exact string (a
 * test checks): Hosting replaces a function's CSP, so on the real domain the
 * Hosting rule is what browsers receive — for EVERY streamed file, inert or
 * not. This function's type-aware choice below applies only when the function
 * is called directly. Chrome still opens a sandboxed PDF (checked 2026-09-30).
 */
export const SANDBOX_CSP = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'"

const INERT = /^(image\/(png|jpeg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)|video\/[a-z0-9.+-]+|audio\/[a-z0-9.+-]+|application\/pdf|text\/plain|application\/json)$/
export function deliveryHeaders(contentType: string): Record<string, string> {
  const headers: Record<string, string> = { 'X-Content-Type-Options': 'nosniff' }
  const type = contentType.split(';')[0].trim().toLowerCase()
  if (!isSingleMediaType(contentType) || !INERT.test(type) || /\+xml$/.test(type)) {
    headers['Content-Security-Policy'] = SANDBOX_CSP
  }
  return headers
}

/**
 * Public files. A REDIRECT names a hash-specific object that a replace or move
 * deletes as soon as it commits, so it must not be cached: a cached 302 would
 * point readers at a deleted object for its whole max-age (0.3.0 review M2).
 * STREAMED bytes are the file itself, so they may be cached briefly — a reader
 * sees the old file for at most this long after a replace, never a broken one.
 */
const PUBLIC_REDIRECT_CACHE = 'no-cache'
const PUBLIC_STREAM_CACHE = 'public, max-age=300'
const PUBLIC_SIGN_TTL = 3600
/** Private files: never cached by anyone but the requester, and briefly. */
const PRIVATE_CACHE = 'private, no-store'

/** Stands in for the hash while an upload is decided; replaced before anything is stored. */
const UNMEASURED = '0'.repeat(64)

const metaPath = (area: string, path: string) => `${area}/${blobDocId(path)}`

/** A refusal from blob.ts, as a response — `forbidden` stays OPAQUE for non-privileged callers. */
function refused(r: BlobRefusal, deps: BlobDeps, userRoles: UserRoles): BlobResponse {
  switch (r.reason) {
    case 'forbidden':
      return deps.isTrusted(userRoles)
        ? { kind: 'error', status: 403, error: 'forbidden', message: 'forbidden' }
        : { kind: 'error', status: 404, error: 'not-found', message: 'not found' }
    case 'too-large':
      return { kind: 'error', status: 413, error: 'too-large', message: r.message }
    case 'type':
      return { kind: 'error', status: 415, error: 'unsupported-type', message: r.message }
    default:
      return { kind: 'error', status: 400, error: 'bad-request', message: r.message }
  }
}

/**
 * Commit the metadata for an object this request has just written at `key`, or
 * remove that object if the commit doesn't land. Answers with what the commit
 * replaced (null: nothing), or with the refusal to send.
 */
async function commitOrRollback(
  deps: BlobDeps,
  key: string,
  ...commit: Parameters<BlobDeps['commitMeta']>
): Promise<{ replaced: BlobMeta | null } | { refusal: BlobResponse }> {
  const [docPath, meta] = commit
  const rollBack = () => deps.objects.delete(key).catch(() => undefined)
  let outcome: CommitOutcome
  try {
    outcome = await deps.commitMeta(...commit)
  } catch (e) {
    // A commit that threw may still have landed: keep the object if the
    // document names it, or if we can't tell.
    const current = await deps.getMeta(docPath).catch(() => undefined)
    if (current !== undefined && current?.object !== meta.object) await rollBack()
    throw e
  }
  if (outcome.status === 'refused') {
    await rollBack()
    const { reason, message } = outcome.refusal
    // Only a move removes anything, and its caller could read the source.
    if (reason === 'missing') return { refusal: notFound }
    return { refusal: { kind: 'error', status: commitStatus(reason), error: reason, message } }
  }
  const before = outcome.replaced?.find((r) => r.p === docPath)
  return { replaced: before ? (before.data as unknown as BlobMeta) : null }
}

/** Is the object at `key` the one that was checked? Its size and type first: they are cheap. */
async function isCopyOf(deps: BlobDeps, key: string, checked: { bytes: number; contentType: string; sha256: string }): Promise<boolean> {
  const copy = await deps.objects.head(key)
  if (copy?.bytes !== checked.bytes || copy.contentType !== checked.contentType) return false
  return (await deps.objects.hash(key)) === checked.sha256
}

const commitStatus = (reason: string): number =>
  reason === 'immutable' || reason === 'conflict' ? 409 : reason === 'schema' ? 400 : 403

const notFound: BlobResponse = { kind: 'error', status: 404, error: 'not-found', message: 'not found' }

/**
 * Split `/<area>/<path…>` (the part after `/blob`). The area is the first
 * segment and must be namespaced (`blog:public`); the rest is the path.
 */
export function parseBlobRoute(pathname: string): { area: string; path: string } | null {
  const trimmed = pathname.replace(/^\/+/, '').replace(/^blob\//, '')
  const slash = trimmed.indexOf('/')
  if (slash <= 0) return null
  let area: string
  let path: string
  try {
    area = decodeURIComponent(trimmed.slice(0, slash))
    path = decodeURIComponent(trimmed.slice(slash + 1))
  } catch {
    return null // a malformed %-escape is a bad route, not a 500
  }
  if (!area.includes(':')) return null
  return { area, path }
}

export interface BlobRequest {
  method: string
  pathname: string
  contentType?: string
  body?: Uint8Array
  json?: Record<string, unknown>
  userRoles: UserRoles
}

export async function handleBlob(req: BlobRequest, deps: BlobDeps): Promise<BlobResponse> {
  if (req.method === 'POST') return req.json?.op === 'import' ? importLegacy(req, deps) : move(req, deps)

  const route = parseBlobRoute(req.pathname)
  if (!route) {
    return { kind: 'error', status: 400, error: 'bad-request', message: 'expected /blob/<area>/<path>' }
  }
  const { area, path } = route
  const collections = await deps.collectionsFor(area)
  const config = collections[area]
  // Not an area (or not visible to the caller at all) — opaque.
  if (!isBlobStore(config)) return notFound

  switch (req.method) {
    case 'GET': {
      if (validateBlobPath(path)) return notFound
      const meta = await deps.getMeta(metaPath(area, path))
      if (!meta) return notFound
      const d = await decideRead(collections, area, meta, req.userRoles)
      if (d.status === 'refused') return refused(d, deps, req.userRoles)
      const key = objectKey(area, path, meta)
      const ttl = d.status === 'public' ? PUBLIC_SIGN_TTL : d.ttlSeconds
      const isPublic = d.status === 'public'
      // The signed URL forces the METADATA's (validated, single) type: the
      // object's own type can lag behind a type-only change.
      const url = await deps.objects.url(key, ttl, meta.contentType)
      return url
        ? { kind: 'redirect', url, cacheControl: isPublic ? PUBLIC_REDIRECT_CACHE : PRIVATE_CACHE }
        : {
            kind: 'stream',
            key,
            contentType: meta.contentType,
            cacheControl: isPublic ? PUBLIC_STREAM_CACHE : PRIVATE_CACHE,
            headers: deliveryHeaders(meta.contentType),
          }
    }

    case 'PUT': {
      const body = req.body ?? new Uint8Array()
      if (body.byteLength > MAX_UPLOAD_BYTES) {
        return { kind: 'error', status: 413, error: 'too-large', message: `uploads are limited to ${MAX_UPLOAD_BYTES} bytes` }
      }
      // Decided before the body is hashed, so a refused upload costs nothing.
      const d = decidePut(
        collections,
        area,
        { path, contentType: req.contentType, bytes: body.byteLength, sha256: UNMEASURED },
        req.userRoles
      )
      if (d.status === 'refused') return refused(d, deps, req.userRoles)
      // Size and hash are MEASURED here, never taken from the client.
      const sha256 = deps.sha256(body)
      const meta: BlobMeta = { ...d.meta, sha256, object: deps.uploadId() }

      const docPath = metaPath(area, path)
      const previous = await deps.getMeta(docPath)

      // THE RULE for everything below (0.3.0 re-review G1): a caller who may
      // not READ the file gets a response that does not depend on what is
      // stored — otherwise the answer to a PUT confirms a guessed body. So a
      // non-reader never sees "unchanged", and in an immutable area gets the
      // same 409 whether its bytes match or not. Existence is not hidden from
      // a writer (it may write there), contents are.
      const canRead = previous
        ? (await decideRead(collections, area, previous, req.userRoles)).status !== 'refused'
        : true
      const identical =
        previous !== null && previous.sha256 === sha256 && previous.contentType === meta.contentType

      if (previous && config?.immutable && !(canRead && identical)) {
        return { kind: 'error', status: 409, error: 'immutable', message: 'this area is immutable: a stored file cannot be replaced' }
      }
      if (canRead && identical) {
        return { kind: 'json', status: 200, body: { status: 'unchanged', path, bytes: meta.bytes, sha256 } }
      }

      const key = objectKey(area, path, meta)
      await deps.objects.put(key, body, meta.contentType)
      const done = await commitOrRollback(deps, key, docPath, meta, collections, req.userRoles)
      if ('refusal' in done) return done.refusal
      // What the COMMIT replaced, not what was read above: another upload may
      // have landed in between. A non-reader's upload does the same work
      // whether its bytes match or not, so neither its answer nor its time
      // says which.
      if (done.replaced) await deps.objects.delete(objectKey(area, path, done.replaced)).catch(() => undefined)
      return {
        kind: 'json',
        status: 200,
        body: { status: done.replaced ? 'replaced' : 'stored', path, bytes: meta.bytes, sha256 },
      }
    }

    case 'DELETE': {
      const d = decideDelete(collections, area, path, req.userRoles)
      if (d.status === 'refused') return refused(d, deps, req.userRoles)
      if (config?.immutable) {
        return { kind: 'error', status: 409, error: 'immutable', message: 'this area is immutable: a stored file cannot be deleted' }
      }
      // Metadata FIRST: once it is gone the file is unreachable; a crash
      // between the two leaves an orphaned object, never a dangling document.
      const meta = await deps.deleteMeta(metaPath(area, path))
      if (!meta) return deps.isTrusted(req.userRoles) ? { kind: 'error', status: 403, error: 'missing', message: 'no such file' } : notFound
      await deps.objects.delete(objectKey(area, path, meta)).catch(() => undefined)
      return { kind: 'json', status: 200, body: { status: 'deleted', path } }
    }

    default:
      return { kind: 'error', status: 400, error: 'bad-request', message: `unsupported method ${req.method}` }
  }
}

async function move(req: BlobRequest, deps: BlobDeps): Promise<BlobResponse> {
  const body = req.json ?? {}
  const from = body.from as { area?: unknown; path?: unknown } | undefined
  const to = body.to as { area?: unknown; path?: unknown } | undefined
  if (body.op !== 'move' || typeof from?.area !== 'string' || typeof to?.area !== 'string') {
    return { kind: 'error', status: 400, error: 'bad-request', message: 'expected {op: "move", from: {area, path}, to: {area, path}}' }
  }
  const collections = {
    ...(await deps.collectionsFor(from.area)),
    ...(await deps.collectionsFor(to.area)),
  }
  if (!isBlobStore(collections[from.area]) || !isBlobStore(collections[to.area])) return notFound
  if (validateBlobPath(from.path) || validateBlobPath(to.path)) {
    return { kind: 'error', status: 400, error: 'bad-request', message: 'invalid path' }
  }
  const src = await deps.getMeta(metaPath(from.area, from.path as string))
  if (!src) return notFound

  const d = await decideMove(
    collections,
    { area: from.area, path: from.path },
    { area: to.area, path: to.path },
    src,
    req.userRoles
  )
  if (d.status === 'refused') return refused(d, deps, req.userRoles)
  if (collections[from.area]?.immutable) {
    return { kind: 'error', status: 409, error: 'immutable', message: 'this area is immutable: a stored file cannot be moved out' }
  }
  // Never clobber: a move to an occupied path is refused, not a replace.
  if (await deps.getMeta(metaPath(to.area, to.path as string))) {
    return { kind: 'error', status: 403, error: 'exists', message: 'the destination already exists' }
  }

  const srcPath = metaPath(from.area, from.path as string)
  const srcKey = objectKey(from.area, from.path as string, src)
  // The version read above, and no other: replaced or gone, the move is refused.
  const isSource = (now: Record<string, unknown> | null) => now?.sha256 === src.sha256 && now?.object === src.object
  const meta: BlobMeta = { ...d.meta, object: deps.uploadId() }
  const dstKey = objectKey(to.area, to.path as string, meta)
  try {
    await deps.objects.copy(srcKey, dstKey)
  } catch (e) {
    // Another request took the source's object while we looked.
    const now = await deps.getMeta(srcPath)
    if (isSource(now)) throw e
    if (!now) return notFound
    return { kind: 'error', status: 409, error: 'conflict', message: 'the file changed while it was being moved; try again' }
  }
  // One commit makes the destination and removes the source, so two moves of
  // one file can't both land. POST: the destination must not exist AT COMMIT;
  // the check above is a courtesy.
  const done = await commitOrRollback(deps, dstKey, metaPath(to.area, to.path as string), meta, collections, req.userRoles, {
    method: 'POST',
    removing: { p: srcPath, is: isSource },
  })
  if ('refusal' in done) return done.refusal
  await deps.objects.delete(srcKey).catch(() => undefined)
  return { kind: 'json', status: 200, body: { status: 'moved', from: from.path, to: to.path } }
}

/**
 * Import a LEGACY file (blog/…, public/…, users/…) into a storage area, on the
 * server: the object is hashed by streaming and copied inside the store, so
 * nothing is downloaded or re-uploaded and the endpoint's upload ceiling does
 * not apply — only the area's own limits do (board #2486).
 *
 * - The source is only ever a legacy folder, which is public already, so there
 *   is no read decision to make; the caller needs WRITE on the destination.
 * - It COPIES. The original stays, so links to it keep working.
 * - It never clobbers, and it is idempotent: importing the same bytes to the
 *   same path again answers `unchanged`, so a migration can be re-run.
 * - Access, limits and type are decided from the object's metadata BEFORE it
 *   is hashed: a file the area would refuse is refused cheaply.
 */
async function importLegacy(req: BlobRequest, deps: BlobDeps): Promise<BlobResponse> {
  const body = req.json ?? {}
  const to = body.to as { area?: unknown; path?: unknown } | undefined
  if (!isLegacyObjectPath(body.from) || typeof to?.area !== 'string') {
    return { kind: 'error', status: 400, error: 'bad-request', message: 'expected {op: "import", from: "<legacy folder>/<name>", to: {area, path}}' }
  }
  const from = body.from
  const collections = await deps.collectionsFor(to.area)
  if (!isBlobStore(collections[to.area])) return notFound

  // May the caller write there at all? First, and opaque when not: only someone
  // who may write learns whether the source exists.
  if (!canWriteArea(collections, to.area, req.userRoles)) {
    return refused({ status: 'refused', reason: 'forbidden', message: 'not found' }, deps, req.userRoles)
  }
  const pathProblem = validateBlobPath(to.path)
  if (pathProblem) return { kind: 'error', status: 400, error: 'bad-request', message: pathProblem }
  const source = await deps.objects.head(from)
  if (!source) return { kind: 'error', status: 404, error: 'not-found', message: 'no such legacy file' }
  // Then size and type, from the object's metadata.
  const d = decidePut(
    collections,
    to.area,
    { path: to.path, contentType: source.contentType, bytes: source.bytes, sha256: UNMEASURED },
    req.userRoles
  )
  if (d.status === 'refused') return refused(d, deps, req.userRoles)

  const sha256 = await deps.objects.hash(from)
  const meta: BlobMeta = { ...d.meta, sha256, object: deps.uploadId() }
  const path = to.path as string
  const dstPath = metaPath(to.area, path)
  const existing = await deps.getMeta(dstPath)
  if (existing) {
    return existing.sha256 === sha256
      ? { kind: 'json', status: 200, body: { status: 'unchanged', from, path, bytes: source.bytes, sha256 } }
      : { kind: 'error', status: 403, error: 'exists', message: 'the destination already exists with different content' }
  }

  const dstKey = objectKey(to.area, path, meta)
  await deps.objects.copy(from, dstKey)
  // Some legacy folders are written by their owners, who could put another file
  // there after the checks above. Nobody but us writes the copy, so the copy is
  // what has to match (0.4.0 review T1).
  if (!(await isCopyOf(deps, dstKey, { ...source, sha256 }))) {
    await deps.objects.delete(dstKey).catch(() => undefined)
    return { kind: 'error', status: 409, error: 'conflict', message: 'the file changed while it was being imported; try again' }
  }
  const done = await commitOrRollback(deps, dstKey, dstPath, meta, collections, req.userRoles, { method: 'POST' })
  if ('refusal' in done) return done.refusal
  return { kind: 'json', status: 200, body: { status: 'imported', from, path, bytes: source.bytes, sha256 } }
}

