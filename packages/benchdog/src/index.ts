// The Benchdog connector of Biscuit: feature flags, segments, the audit log and approvals.
import { isString } from '@sindresorhus/is'
import { defineConnector, type Connector, type RateLimit } from '@biscuit-ts/core'
import { actions } from './actions.js'
import { authorize, baseUrlOf, SOURCE_HEADER, tokenAuth } from './auth.js'
import { types } from './records.js'
import { flagReferences } from './references.js'
import { skipped } from './skipped.js'
import { sync } from './sync.js'
import { webhooks } from './webhooks.js'

export interface BenchdogOptions {
  /**
   * The URLs where the host apps serve the Benchdog dashboard, for example
   * `https://app.example.com/benchdog`. With them, a flag URL in any text links to the flag.
   */
  readonly dashboardUrls?: readonly string[]
  /**
   * The environment that a flag URL links to. A dashboard URL does not name an environment.
   * Default `production`.
   */
  readonly linkEnvironment?: string
}

/**
 * Reads a rate limit. Benchdog sets no rate-limit header: the host app or its proxy can.
 * So only the standard `Retry-After` of a 429 or a 503 is read.
 */
export function rateLimit(response: { status: number; headers: Headers }): RateLimit | undefined {
  if (response.status !== 429 && response.status !== 503) return undefined
  const value = response.headers.get('retry-after')
  if (!isString(value) || value.trim() === '') return { remaining: 0 }
  const seconds = Number(value)
  const at = Number.isFinite(seconds) ? Date.now() + Math.max(0, seconds) * 1000 : Date.parse(value)
  const reset = new Date(at)
  // A time that no date can hold is no time.
  return Number.isNaN(reset.getTime())
    ? { remaining: 0 }
    : { remaining: 0, resetAt: reset.toISOString() }
}

/** Makes the connector. Use it when you want flag URLs of your dashboard to become links. */
export function createBenchdog(options: BenchdogOptions = {}): Connector {
  const references = flagReferences(
    options.dashboardUrls ?? [],
    options.linkEnvironment ?? 'production',
  )
  return defineConnector({
    id: 'benchdog',
    name: 'Benchdog',
    description:
      'Feature flags, segments, rollouts, the audit log and approvals of a Benchdog host app.',
    // The host app mounts the admin API. The URL is a fact of each connection.
    baseUrl: baseUrlOf,
    auth: [tokenAuth],
    authorize,
    headers: SOURCE_HEADER,
    actions,
    types,
    webhooks,
    sync,
    ...(references.length > 0 ? { references } : {}),
    rateLimit,
    skipped,
  })
}

/** The connector with no dashboard URL: it has no `references`. */
export const benchdog: Connector = createBenchdog()

export { actions, reviewed, withoutChannelSecrets } from './actions.js'
export type { BenchdogChangeResult } from './actions.js'
export { accountOf, authorize, baseUrlOf, normalizeBaseUrl, tokenAuth } from './auth.js'
export type { BenchdogSettings } from './auth.js'
export { OVERRIDES, review } from './overrides.js'
export {
  approvalToRecord,
  auditEntryToRecord,
  describeEntry,
  entryChanges,
  environmentToRecord,
  flagSetToRecords,
  flagToRecord,
  flagUrl,
  segmentToRecord,
  types,
} from './records.js'
export type { RecordOptions } from './records.js'
export { flagReferences } from './references.js'
export { skipped } from './skipped.js'
export { DEFAULT_AUDIT_PAGE_SIZE, DEFAULT_BACKFILL_DAYS, MAX_TAIL_PAGES, sync } from './sync.js'
export { undocumented } from './undocumented.js'
export { SIGNATURE_HEADER, verifySignature, WEBHOOK_SECRET, webhooks } from './webhooks.js'
export type { ActionMap } from './.generated/types.js'
