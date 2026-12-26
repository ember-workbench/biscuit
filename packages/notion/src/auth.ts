// The auth of the Notion connector.
//
// UNVERIFIED against the live service. No vendor documentation was reachable when this was
// written, and there is no Notion app to test with. Each fact below says where it comes from:
// - [sdk]  read in `@notionhq/client` 5.35.0 (`api-endpoints/oauth.ts`, `Client.ts`).
// - [docs] from memory of the Notion developer documentation. Not checked here.
//
// Facts:
// - [docs] The authorize URL is https://api.notion.com/v1/oauth/authorize, with `owner=user`.
// - [sdk]  The token URL is POST /v1/oauth/token. The client id and secret go in a Basic header.
// - [sdk]  The SDK sends the token request as JSON: `{ grant_type, code, redirect_uri }` for
//          the exchange and `{ grant_type, refresh_token }` for the refresh. The specs set
//          `tokenRequest: 'json'`, so the core runtime sends both that way. Core sends no
//          `Notion-Version` header to the token URL. Whether Notion needs it there is NOT
//          verified.
// - [sdk]  The token response has `access_token`, `refresh_token` (can be null), `bot_id`,
//          `workspace_id`, `workspace_name`, `workspace_icon` and `owner`.
// - [sdk]  `owner` is `{ type: 'user', user }` for a public integration that a person
//          authorized, or `{ type: 'workspace' }` for an internal integration.
// - [sdk]  `GET /v1/users/me` returns the bot user. `bot.workspace_id` and `bot.workspace_name`
//          are in the type `BotInfoResponse`.
// - [docs] Notion has no OAuth scopes. The integration has capabilities (read content, update
//          content, insert content, read comments, insert comments, read user information),
//          and it sees only the pages that a person shared with it.
//
// The mapping of the two identities:
// Notion gives one bot token for each authorization of a public integration. The bot acts as
// the integration, never as the person, and it sees the pages that the person picked.
// So Notion does not have a real "act as this user" grant. The connector offers the same
// OAuth flow two times:
// - `kind: 'install'`: an admin connects a workspace for the organization. The mirror uses it.
// - `kind: 'user'`: one person connects the pages that they picked. Their agent uses it.
// Both have the workspace id as the account. `meta.botId` tells two grants of one workspace
// apart. A pasted internal integration token is an `install`.

import {
  BiscuitError,
  type AuthContext,
  type AuthSpec,
  type Credentials,
  type Identity,
  type Json,
  type OAuth2Spec,
} from '@biscuit-ts/core'
import { isNonEmptyString, isNumber, isPlainObject, isString } from '@sindresorhus/is'
import { BASE_URL, DEFAULT_NOTION_VERSION } from './constants.js'
import { versionOverride } from './http.js'
import { dashed } from './ids.js'
import { isoAt } from './time.js'

export const AUTHORIZE_URL = `${BASE_URL}/oauth/authorize`
export const TOKEN_URL = `${BASE_URL}/oauth/token`

function version(context: AuthContext): string {
  return versionOverride(context.settings) ?? DEFAULT_NOTION_VERSION
}

/** What the connection keeps about the owner of the bot. */
function ownerMeta(owner: unknown): Record<string, Json> {
  if (!isPlainObject(owner) || !isString(owner['type'])) return {}
  const user = owner['user']
  const id = isPlainObject(user) ? user['id'] : undefined
  return { ownerType: owner['type'], ...(isNonEmptyString(id) ? { ownerUserId: dashed(id) } : {}) }
}

/** The identity in a token response of `POST /oauth/token`. */
export function identityOfToken(token: Readonly<Record<string, unknown>>): Identity {
  const workspaceId = token['workspace_id']
  if (!isNonEmptyString(workspaceId)) {
    throw new BiscuitError('UPSTREAM', 'The Notion token response has no workspace_id.')
  }
  const botId = token['bot_id']
  const meta: Record<string, Json> = {
    workspaceId: dashed(workspaceId),
    ...(isNonEmptyString(botId) ? { botId: dashed(botId) } : {}),
    ...ownerMeta(token['owner']),
  }
  const name = token['workspace_name']
  return {
    account: dashed(workspaceId),
    ...(isNonEmptyString(name) ? { accountLabel: name } : {}),
    // Notion has no OAuth scopes.
    scopes: [],
    meta,
  }
}

/** The credentials in a token response. `refresh_token` can be `null`. */
export function credentialsOfToken(token: Readonly<Record<string, unknown>>): Credentials {
  const accessToken = token['access_token']
  if (!isNonEmptyString(accessToken)) {
    throw new BiscuitError('UPSTREAM', 'The Notion token response has no access_token.')
  }
  const refreshToken = token['refresh_token']
  const expiresIn = token['expires_in']
  const expiresAt =
    isNumber(expiresIn) && expiresIn > 0 ? isoAt(Date.now() + expiresIn * 1000) : undefined
  return {
    accessToken,
    tokenType: 'bearer',
    ...(isNonEmptyString(refreshToken) ? { refreshToken } : {}),
    ...(expiresAt ? { expiresAt } : {}),
  }
}

function oauth(kind: OAuth2Spec['kind']): OAuth2Spec {
  return {
    type: 'oauth2',
    kind,
    authorizeUrl: AUTHORIZE_URL,
    tokenUrl: TOKEN_URL,
    scopes: [],
    secrets: ['clientId', 'clientSecret'],
    clientAuth: 'basic',
    // The SDK sends the code exchange and the refresh as JSON, so core does the same.
    tokenRequest: 'json',
    extraAuthorizeParams: { owner: 'user' },
    identify: async (_context, token) => identityOfToken(token),
    credentials: credentialsOfToken,
  }
}

/** Asks Notion who the token is. Throws when it gives no answer or refuses the token. */
async function askMe(context: AuthContext, accessToken: string): Promise<Response> {
  let response: Response
  try {
    response = await context.fetch(`${BASE_URL}/users/me`, {
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${accessToken}`,
        'Notion-Version': version(context),
      },
    })
  } catch {
    throw new BiscuitError('UPSTREAM', 'Notion gave no response to the token check.')
  }
  if (response.status === 401) {
    throw new BiscuitError('NEEDS_REAUTH', 'Notion refused the integration token.', { status: 401 })
  }
  if (!response.ok) {
    throw new BiscuitError('UPSTREAM', `The Notion token check failed (${response.status}).`, {
      status: response.status,
    })
  }
  return response
}

/** Reads the bot user of a pasted token with `GET /users/me`. */
async function identifyToken(context: AuthContext, credentials: Credentials): Promise<Identity> {
  const { accessToken } = credentials
  if (!isNonEmptyString(accessToken)) {
    throw new BiscuitError('INVALID_INPUT', 'Give the Notion integration token as accessToken.')
  }
  const response = await askMe(context, accessToken)
  const user: unknown = await response.json().catch(() => undefined)
  const bot = isPlainObject(user) ? user['bot'] : undefined
  if (!isPlainObject(user) || !isPlainObject(bot) || !isNonEmptyString(bot['workspace_id'])) {
    throw new BiscuitError('UPSTREAM', 'The Notion bot user has no workspace id.')
  }
  return identityOfToken({
    workspace_id: bot['workspace_id'],
    workspace_name: bot['workspace_name'],
    bot_id: user['id'],
    owner: bot['owner'],
  })
}

/**
 * The auth specs, in this order:
 * 0. OAuth of a public integration, as an install of a workspace.
 * 1. The same OAuth flow, as the grant of one person.
 * 2. A pasted internal integration token (an install).
 */
export const auth: readonly AuthSpec[] = [
  oauth('install'),
  oauth('user'),
  {
    type: 'token',
    kind: 'install',
    label: 'Internal integration token',
    secrets: [],
    identify: identifyToken,
  },
]
