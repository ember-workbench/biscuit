import type { Connector, RateLimit } from '@biscuit-ts/core'
import { defineConnector } from '@biscuit-ts/core'
import { skippedMethods } from './.generated/skipped.js'
import { adminActions, standardActions } from './actions.js'
import { slackAuth, type SlackAuthOptions } from './auth.js'
import { slackClassify } from './call.js'
import { API_ORIGIN } from './endpoints.js'
import { references } from './references.js'
import { types } from './records.js'
import { slackSync } from './sync.js'
import { isoAt } from './time.js'
import { slackWebhooks } from './webhooks.js'

export interface SlackOptions extends SlackAuthOptions {
  /**
   * `true` adds the actions of the admin API (`slack.admin.*`). They need an Enterprise Grid
   * organization and the user token of an org admin or owner. Default `false`.
   */
  readonly admin?: boolean
}

const ADMIN_SKIP_REASON =
  'The admin API is not in the default connector. Use `slackAdmin`, or `createSlack({ admin: true })`.'

/** Slack has no rate-limit headers on a good answer. A 429 carries `Retry-After` in seconds. */
export function slackRateLimit(
  response: { status: number; headers: Headers },
  now: () => Date = () => new Date(),
): RateLimit | undefined {
  if (response.status !== 429) return undefined
  const seconds = Number(response.headers.get('retry-after') ?? NaN)
  const resetAt = seconds >= 0 ? isoAt(now().getTime() + seconds * 1000) : undefined
  return { remaining: 0, ...(resetAt ? { resetAt } : {}) }
}

function adminSkips(): Record<string, string> {
  const operations = adminActions.flatMap(action => action.operation ?? [])
  return Object.fromEntries(operations.map(operation => [operation, ADMIN_SKIP_REASON]))
}

/** Makes the Slack connector. `slack` and `slackAdmin` are the two ready-made ones. */
export function createSlack(options: SlackOptions = {}): Connector {
  const now = options.now ?? (() => new Date())
  return defineConnector({
    id: 'slack',
    name: 'Slack',
    description: 'Channels, messages, threads and people of a Slack workspace.',
    baseUrl: API_ORIGIN,
    auth: slackAuth(options),
    actions: options.admin ? [...standardActions, ...adminActions] : standardActions,
    types,
    webhooks: slackWebhooks({ now }),
    sync: slackSync({ now }),
    references,
    rateLimit: response => slackRateLimit(response, now),
    classify: slackClassify,
    skipped: { ...skippedMethods, ...(options.admin ? {} : adminSkips()) },
  })
}

/** The Slack connector. It has each Web API method but the admin API. */
export const slack: Connector = createSlack()

/**
 * The Slack connector with the admin API (`slack.admin.*`). It has the same id, `slack`:
 * give `createBiscuit` one of the two, not both.
 */
export const slackAdmin: Connector = createSlack({ admin: true })

export { slackAction } from './actions.js'
export { slackAuth } from './auth.js'
export type { SlackAuthOptions } from './auth.js'
export { checkSlackResponse, serializeArguments, slackCall, slackClassify } from './call.js'
export {
  DEFAULT_BOT_SCOPES,
  DEFAULT_USER_SCOPES,
  EVENT_SUBSCRIPTIONS,
  permalink,
} from './endpoints.js'
export { OVERRIDES } from './overrides.js'
export type { Override } from './overrides.js'
export {
  channelRecord,
  messageChanges,
  messageId,
  messageRecord,
  parseMessageId,
  threadRecord,
  tsToIso,
  userRecord,
  workspaceOf,
} from './records.js'
export type { Workspace } from './records.js'
export { references } from './references.js'
export { DEFAULT_BACKFILL_DAYS, DEFAULT_CHANNEL_TYPES, slackSync } from './sync.js'
export type { UploadFileInput } from './upload.js'
export { applyReaction, eventChanges, slackSignature, slackWebhooks } from './webhooks.js'
export type { ActionMap } from './.generated/types.js'
