import type { Handler } from './http'
import compression from 'compression'

import { optionsResponse, getUserRoles, timestamp } from './utilities'
import { noStore } from './errors'
import { MANIFEST_FORMATS, RELEASE, RELEASE_LINE } from '../shared/release'

const compressResponse = compression()

/**
 * A liveness check: the deploy check and the tests ask it whether a host
 * answers, and `signedIn` says whether it accepted the caller's credential.
 *
 * It used to return the caller's whole role record (with its co-holders'
 * persons and contacts) and echo the request's headers, which behind Cloud
 * Functions carry the platform's own (D35, #5069). The caller's own roles
 * come from `GET /user`.
 *
 * And which release the host runs (#4452), so a client can say "this host is
 * too old" instead of failing oddly. Anyone may know the line, `0.9`, which is
 * what a client's code depends on. The exact release says which fixes are
 * missing, so only a signed-in caller is told it (D35).
 */
export const handleHello: Handler = async (req, res) => {
  // A platform API response is about the caller who asked — never shared
  // by a CDN (#27). Set FIRST, so it also covers an uncaught throw and the
  // rate-limit / method refusals inside optionsResponse. A handler that is
  // genuinely public may override it.
  noStore(res)
  if (optionsResponse(req, res)) {
    return
  }
  const signedIn = Boolean((await getUserRoles(req)).principal)
  const name = typeof req.query.name === 'string' ? req.query.name : 'to you'

  compressResponse(req, res, () => {
    res.json({
      result: `hello ${name} too!`,
      timestamp: timestamp(),
      signedIn,
      // This endpoint's own version, from before `api`.
      version: 3,
      api: RELEASE_LINE,
      manifest: MANIFEST_FORMATS,
      ...(signedIn ? { release: RELEASE } : {}),
    })
  })
}
