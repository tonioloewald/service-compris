/**
 * Which release this code is, for a client to ask (`GET /hello`) and a deploy
 * to check (#4452).
 *
 * On main between releases it is the next one with `-dev`: the CHANGELOG's
 * "Unreleased" heading names it, and scripts/version-stamps.test.ts holds the
 * two, and package.json, together.
 */
export const RELEASE = '0.9.0-dev'

/** `0.9`: what a client's code can rely on. A patch release never changes that. */
export const RELEASE_LINE = RELEASE.split('.').slice(0, 2).join('.')

/** The values of a manifest's `manifest` field that this code installs. */
export const MANIFEST_FORMATS: readonly number[] = [1]
