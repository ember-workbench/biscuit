// ─────────────────────────────────────────────────────────────────────────────────────────
// UNVERIFIED FACTS ABOUT SLACK. Each value in this file comes from the Slack docs as the
// author remembers them, or from the official SDKs. None of them was checked against the
// live service: this package was built with no Slack app and no network access to Slack.
// When Slack behaves in a different way, this is the one file to change.
// ─────────────────────────────────────────────────────────────────────────────────────────

/**
 * The Web API. A method is `POST https://slack.com/api/<method>`. Source: 2020 OpenAPI file.
 * The base URL of the connector is the origin, and each action path starts with `/api`.
 */
export const API_ORIGIN = 'https://slack.com'
export const API_PATH = '/api'
const API_BASE = `${API_ORIGIN}${API_PATH}`

/** OAuth v2. Source: docs. */
export const AUTHORIZE_URL = 'https://slack.com/oauth/v2/authorize'
export const TOKEN_URL = `${API_BASE}/oauth.v2.access`
export const AUTH_TEST_URL = `${API_BASE}/auth.test`

/** The Events API signature. Source: docs. */
export const SIGNATURE_VERSION = 'v0'
export const SIGNATURE_HEADER = 'x-slack-signature'
export const TIMESTAMP_HEADER = 'x-slack-request-timestamp'
/** Slack asks a receiver to refuse a request that is older than five minutes. */
export const TIMESTAMP_TOLERANCE_SECONDS = 300

/** Error codes of `{ ok: false, error }` that mean the grant is gone. Source: task brief, docs. */
export const REAUTH_ERRORS: ReadonlySet<string> = new Set([
  'invalid_auth',
  'token_revoked',
  'token_expired',
  'account_inactive',
])

/** Error codes that mean a rate limit. Slack also answers these with HTTP 429. Source: docs. */
export const RATE_LIMIT_ERRORS: ReadonlySet<string> = new Set(['ratelimited', 'rate_limited'])

/** Error codes that say nothing about the grant: the same call can work later. Source: docs. */
export const TEMPORARY_ERRORS: ReadonlySet<string> = new Set([
  ...RATE_LIMIT_ERRORS,
  'fatal_error',
  'internal_error',
  'request_timeout',
  'service_unavailable',
])

/**
 * Bot scopes that the mirror and the main actions need. A host app can ask for other scopes:
 * see `createSlack({ botScopes })`. Source: docs and the scopes of the 2020 OpenAPI file.
 */
export const DEFAULT_BOT_SCOPES: readonly string[] = [
  'channels:read',
  'channels:history',
  'groups:read',
  'groups:history',
  'im:read',
  'im:history',
  'mpim:read',
  'mpim:history',
  'users:read',
  'users:read.email',
  'team:read',
  'chat:write',
  'reactions:read',
  'reactions:write',
  'pins:read',
  'pins:write',
  'files:read',
]

/** User scopes of a personal grant. `search:read` works only with a user token. Source: docs. */
export const DEFAULT_USER_SCOPES: readonly string[] = [
  'channels:read',
  'channels:history',
  'groups:read',
  'groups:history',
  'im:read',
  'im:history',
  'mpim:read',
  'mpim:history',
  'users:read',
  'users:read.email',
  'chat:write',
  'reactions:read',
  'reactions:write',
  'search:read',
]

/**
 * The Events API event types that `webhooks.changes` reads. The host app must subscribe its
 * Slack app to them. Source: docs; the payload shapes come from the java-slack-sdk samples.
 */
export const EVENT_SUBSCRIPTIONS: readonly string[] = [
  'message.channels',
  'message.groups',
  'message.im',
  'message.mpim',
  'reaction_added',
  'reaction_removed',
  'channel_created',
  'channel_rename',
  'channel_archive',
  'channel_unarchive',
  'member_joined_channel',
  'user_change',
  'team_join',
]

/**
 * The permalink of a message: `https://<workspace>.slack.com/archives/<channel>/p<ts>`, where
 * `<ts>` is the timestamp with no dot. A reply adds `?thread_ts=<root>&cid=<channel>`.
 * Source: the shape of `chat.getPermalink` answers, as documented.
 */
export function permalink(
  workspaceUrl: string,
  channel: string,
  ts: string,
  threadTs?: string,
): string {
  const base = `${workspaceUrl.replace(/\/+$/, '')}/archives/${channel}/p${ts.replace('.', '')}`
  return threadTs && threadTs !== ts ? `${base}?thread_ts=${threadTs}&cid=${channel}` : base
}

/** Page sizes. Slack suggests 200 at most for these methods. Source: docs. */
export const PAGE_SIZE = { channels: 200, users: 200, history: 200, replies: 200 } as const
