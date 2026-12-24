// The Lumberyard connector of Biscuit: the comment threads and the notes of a live knowledge
// base. Read-only: Lumberyard gives a server-side client no write today.
import { isString } from '@sindresorhus/is'
import { defineConnector, type Connector, type RateLimit } from '@biscuit-ts/core'
import { actions } from './actions.js'
import { baseUrlOf, tokenAuth } from './auth.js'
import { types } from './records.js'
import { appReferences } from './references.js'
import { skipped } from './skipped.js'
import { DEFAULT_POLL_SECONDS, syncResources } from './sync.js'

/** Where the contract says Lumberyard runs (CONTRACT.md: "planned"). */
export const DEFAULT_APP_URL = 'https://lumberyard.ember-workbench.dev'

export interface LumberyardOptions {
  /** The origins of the Lumberyard apps whose URLs become links. Default: `DEFAULT_APP_URL`. */
  readonly appUrls?: readonly string[]
  /** Seconds between two polls. Each poll reads each thread and each note. Default 300. */
  readonly pollSeconds?: number
}

/** Lumberyard sets no rate-limit header. Only `Retry-After` of a 429 or a 503 is read. */
export function rateLimit(response: { status: number; headers: Headers }): RateLimit | undefined {
  if (response.status !== 429 && response.status !== 503) return undefined
  const value = response.headers.get('retry-after')
  if (!isString(value) || value.trim() === '') return { remaining: 0 }
  const seconds = Number(value)
  const at = Number.isFinite(seconds) ? Date.now() + Math.max(0, seconds) * 1000 : Date.parse(value)
  // A number that is too large gives no valid date, and `toISOString` then throws.
  const reset = new Date(at)
  return Number.isNaN(reset.getTime())
    ? { remaining: 0 }
    : { remaining: 0, resetAt: reset.toISOString() }
}

export function createLumberyard(options: LumberyardOptions = {}): Connector {
  return defineConnector({
    id: 'lumberyard',
    name: 'Lumberyard',
    description: 'The comment threads and the notes of a Lumberyard knowledge base. Read-only.',
    baseUrl: baseUrlOf,
    auth: [tokenAuth],
    headers: { accept: 'application/vnd.api+json, application/json' },
    actions,
    types,
    sync: syncResources(options.pollSeconds ?? DEFAULT_POLL_SECONDS),
    references: appReferences(options.appUrls ?? [DEFAULT_APP_URL]),
    rateLimit,
    skipped,
  })
}

export const lumberyard: Connector = createLumberyard()

export { actions, handWritten, OVERRIDES, reviewed } from './actions.js'
export { baseUrlOf, normalizeBaseUrl, tokenAuth } from './auth.js'
export type { LumberyardSettings } from './auth.js'
export {
  commentToRecord,
  documentsToRecords,
  documentToRecord,
  NOTE_STATES,
  noteUrl,
  resource,
  resources,
  threadsToRecords,
  threadToRecord,
  threadUrl,
  types,
  userToRecord,
} from './records.js'
export type { RecordOptions, Resource } from './records.js'
export { appReferences } from './references.js'
export { skipped } from './skipped.js'
export { DEFAULT_POLL_SECONDS, syncResources } from './sync.js'
export type { ActionMap } from './.generated/types.js'
