import type { AuthContext, AuthSpec, Credentials, Identity, Json } from '@biscuit-ts/core'
import { BiscuitError } from '@biscuit-ts/core'
import { isBoolean, isPlainObject, isString } from '@sindresorhus/is'
import {
  AUTH_TEST_URL,
  AUTHORIZE_URL,
  DEFAULT_BOT_SCOPES,
  DEFAULT_USER_SCOPES,
  REAUTH_ERRORS,
  TEMPORARY_ERRORS,
  TOKEN_URL,
} from './endpoints.js'
import { isoAt } from './time.js'

type Token = Readonly<Record<string, unknown>>

function part(token: Token, key: string): Token {
  const value = token[key]
  return isPlainObject(value) ? value : {}
}

function code(value: unknown): string {
  return isString(value) ? value.slice(0, 80).replace(/[^\w.:-]/g, '_') : 'unknown_error'
}

function scopeList(value: unknown): string[] | undefined {
  return isString(value) ? value.split(/[\s,]+/).filter(Boolean) : undefined
}

function expiry(seconds: unknown, now: Date): { expiresAt?: string } {
  const value = Number(seconds)
  const expiresAt = value > 0 ? isoAt(now.getTime() + value * 1000) : undefined
  return expiresAt ? { expiresAt } : {}
}

function assertOk(token: Token, what: string): void {
  if (token['ok'] === false) {
    throw new BiscuitError('UPSTREAM', `Slack refused the ${what} (${code(token['error'])}).`)
  }
}

interface AuthTest {
  readonly ok?: boolean
  readonly error?: string
  readonly url?: string
  readonly team?: string
  readonly team_id?: string
  readonly user?: string
  readonly user_id?: string
  readonly bot_id?: string
  readonly enterprise_id?: string
  readonly is_enterprise_install?: boolean
}

/** Calls `auth.test` with a token. The token goes only in the `Authorization` header. */
async function authTest(context: AuthContext, accessToken: string): Promise<AuthTest> {
  let response: Response
  try {
    response = await context.fetch(AUTH_TEST_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
    })
  } catch {
    throw new BiscuitError('UPSTREAM', 'Slack gave no response to auth.test.')
  }
  const body: unknown = await response.json().catch(() => undefined)
  if (!response.ok || !isPlainObject(body)) {
    throw new BiscuitError('UPSTREAM', `auth.test returned ${response.status}.`, {
      status: response.status,
    })
  }
  return body as AuthTest
}

function metaOf(values: Record<string, unknown>): Record<string, Json> {
  const out: Record<string, Json> = {}
  for (const [key, value] of Object.entries(values)) {
    if ((isString(value) && value !== '') || isBoolean(value)) out[key] = value
  }
  return out
}

/** The account of a grant: the team id, or the enterprise id of an org-wide install. */
function accountOf(teamId: unknown, enterpriseId: unknown, orgInstall: unknown): string {
  const account = orgInstall === true && isString(enterpriseId) ? enterpriseId : teamId
  if (!isString(account) || account === '') {
    throw new BiscuitError('UPSTREAM', 'The Slack answer names no team.')
  }
  return account
}

/** The identity from an `oauth.v2.access` answer. `auth.test` adds the workspace URL. */
async function identifyOAuth(
  context: AuthContext,
  token: Token,
  kind: 'install' | 'user',
): Promise<Identity> {
  assertOk(token, 'code exchange')
  const team = part(token, 'team')
  const enterprise = part(token, 'enterprise')
  const user = part(token, 'authed_user')
  const accessToken = kind === 'user' ? user['access_token'] : token['access_token']
  let test: AuthTest = {}
  if (isString(accessToken)) {
    // The workspace URL makes the permalinks. A failure here does not fail the connect.
    test = await authTest(context, accessToken).catch(() => ({}))
  }
  const scopes = scopeList(kind === 'user' ? user['scope'] : token['scope'])
  const label = isString(team['name']) ? team['name'] : enterprise['name']
  return {
    account: accountOf(team['id'], enterprise['id'], token['is_enterprise_install']),
    ...(isString(label) ? { accountLabel: label } : {}),
    ...(scopes ? { scopes } : {}),
    meta: metaOf({
      teamId: team['id'],
      enterpriseId: enterprise['id'],
      enterpriseInstall: token['is_enterprise_install'] === true ? true : undefined,
      appId: token['app_id'],
      botUserId: kind === 'install' ? token['bot_user_id'] : undefined,
      userId: kind === 'user' ? user['id'] : undefined,
      workspaceUrl: test.ok === false ? undefined : test.url,
    }),
  }
}

/** The identity of a pasted token, from `auth.test`. */
async function identifyToken(context: AuthContext, credentials: Credentials): Promise<Identity> {
  if (!isString(credentials.accessToken) || credentials.accessToken === '') {
    throw new BiscuitError('INVALID_INPUT', 'A Slack token is missing.')
  }
  const test = await authTest(context, credentials.accessToken)
  if (test.ok !== true) {
    const error = code(test.error)
    throw new BiscuitError(
      REAUTH_ERRORS.has(error) ? 'NEEDS_REAUTH' : 'UPSTREAM',
      `Slack refused the token (${error}).`,
    )
  }
  return {
    account: accountOf(test.team_id, test.enterprise_id, test.is_enterprise_install),
    ...(isString(test.team) ? { accountLabel: test.team } : {}),
    meta: metaOf({
      teamId: test.team_id,
      enterpriseId: test.enterprise_id,
      enterpriseInstall: test.is_enterprise_install === true ? true : undefined,
      userId: test.user_id,
      botId: test.bot_id,
      workspaceUrl: test.url,
    }),
  }
}

/**
 * Token rotation. Slack takes `grant_type=refresh_token` at `oauth.v2.access` and answers
 * with a new access token and a new refresh token. A refused refresh means a lost grant.
 */
async function refresh(
  context: AuthContext,
  credentials: Credentials,
  now: () => Date,
): Promise<Credentials> {
  if (!credentials.refreshToken) {
    throw new BiscuitError('NEEDS_REAUTH', 'The Slack token expired and has no refresh token.')
  }
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: credentials.refreshToken,
    client_id: await context.secret('clientId'),
    client_secret: await context.secret('clientSecret'),
  })
  let response: Response
  try {
    response = await context.fetch(TOKEN_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
      },
      body: body.toString(),
    })
  } catch {
    throw new BiscuitError('UPSTREAM', 'Slack gave no response to the token refresh.')
  }
  if (response.status >= 500 || response.status === 429) {
    throw new BiscuitError('UPSTREAM', `The Slack token refresh returned ${response.status}.`, {
      status: response.status,
    })
  }
  const token: unknown = await response.json().catch(() => undefined)
  if (response.ok && !isPlainObject(token)) {
    throw new BiscuitError('UPSTREAM', 'The Slack token refresh gave no JSON object.')
  }
  if (!response.ok || !isPlainObject(token) || token['ok'] === false) {
    const error = isPlainObject(token) ? code(token['error']) : `status_${response.status}`
    if (TEMPORARY_ERRORS.has(error)) {
      throw new BiscuitError('UPSTREAM', `The Slack token refresh failed for now (${error}).`)
    }
    throw new BiscuitError('NEEDS_REAUTH', `Slack refused the token refresh (${error}).`)
  }
  // A user token can come back under `authed_user`, as in the first exchange.
  const user = part(token, 'authed_user')
  const source = isString(token['access_token']) ? token : user
  if (!isString(source['access_token'])) {
    throw new BiscuitError('UPSTREAM', 'The Slack token refresh gave no access token.')
  }
  return {
    ...credentials,
    accessToken: source['access_token'],
    refreshToken: isString(source['refresh_token'])
      ? source['refresh_token']
      : credentials.refreshToken,
    ...(isString(source['token_type']) ? { tokenType: source['token_type'] } : {}),
    ...expiry(source['expires_in'], now()),
  }
}

export interface SlackAuthOptions {
  /** Bot scopes of the install flow. Default: `DEFAULT_BOT_SCOPES`. */
  readonly botScopes?: readonly string[]
  /** User scopes of the personal grant. Default: `DEFAULT_USER_SCOPES`. */
  readonly userScopes?: readonly string[]
  readonly now?: () => Date
}

/**
 * The auth specs of Slack, in this order:
 * 0. the bot install (OAuth v2, `xoxb-` token), `kind: 'install'`
 * 1. the grant of one person (OAuth v2 with `user_scope`, `xoxp-` token), `kind: 'user'`
 * 2. a pasted bot token, `kind: 'install'`
 * 3. a pasted user token, `kind: 'user'`
 */
export function slackAuth(options: SlackAuthOptions = {}): AuthSpec[] {
  const now = options.now ?? (() => new Date())
  const botScopes = options.botScopes ?? DEFAULT_BOT_SCOPES
  const userScopes = options.userScopes ?? DEFAULT_USER_SCOPES
  const secrets = ['clientId', 'clientSecret'] as const
  return [
    {
      type: 'oauth2',
      kind: 'install',
      authorizeUrl: AUTHORIZE_URL,
      tokenUrl: TOKEN_URL,
      scopes: botScopes,
      secrets,
      identify: (context, token) => identifyOAuth(context, token, 'install'),
      credentials(token) {
        assertOk(token, 'code exchange')
        return {
          ...(isString(token['access_token']) ? { accessToken: token['access_token'] } : {}),
          ...(isString(token['refresh_token']) ? { refreshToken: token['refresh_token'] } : {}),
          tokenType: 'bot',
          ...expiry(token['expires_in'], now()),
        }
      },
      refresh: (context, credentials) => refresh(context, credentials, now),
    },
    {
      type: 'oauth2',
      kind: 'user',
      authorizeUrl: AUTHORIZE_URL,
      tokenUrl: TOKEN_URL,
      // Slack takes the scopes of a person in `user_scope`. `scope` is for the bot, so it is empty.
      scopes: [],
      extraAuthorizeParams: { user_scope: userScopes.join(',') },
      secrets,
      identify: (context, token) => identifyOAuth(context, token, 'user'),
      credentials(token) {
        assertOk(token, 'code exchange')
        // The token of the person is under `authed_user`, not at the top.
        const user = part(token, 'authed_user')
        return {
          ...(isString(user['access_token']) ? { accessToken: user['access_token'] } : {}),
          ...(isString(user['refresh_token']) ? { refreshToken: user['refresh_token'] } : {}),
          tokenType: 'user',
          ...expiry(user['expires_in'], now()),
        }
      },
      refresh: (context, credentials) => refresh(context, credentials, now),
    },
    {
      type: 'token',
      kind: 'install',
      label: 'Bot token (xoxb-…)',
      secrets: [],
      identify: identifyToken,
    },
    {
      type: 'token',
      kind: 'user',
      label: 'User token (xoxp-…)',
      secrets: [],
      identify: identifyToken,
    },
  ]
}
