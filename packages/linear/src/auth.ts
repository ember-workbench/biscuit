import {
  BiscuitError,
  type AuthContext,
  type AuthSpec,
  type Authorize,
  type Credentials,
  type Identity,
} from '@biscuit-ts/core'
import is from '@sindresorhus/is'
import { UNVERIFIED } from './unverified.js'

/** The GraphQL endpoint. This one is sure: the SDK and each doc page use it. */
export const BASE_URL = 'https://api.linear.app'
export const GRAPHQL_URL = `${BASE_URL}/graphql`

/** The index of each auth spec in `linear.auth`. `connection.meta.authIndex` holds it. */
export const AUTH_INDEX = { userOAuth: 0, appOAuth: 1, installKey: 2, userKey: 3 } as const

/** One root field: the workspace is read through the viewer. */
const IDENTITY = 'query Identity { viewer { id name app organization { id name urlKey } } }'

/**
 * The value of the `Authorization` header for a token.
 * A personal API key goes as it is. An OAuth token gets the `Bearer` word.
 * `pasted` says that a person pasted the token (a `token` auth spec made the connection).
 */
export function authorizationValue(
  token: string,
  options: { tokenType?: string; pasted?: boolean } = {},
): string {
  if (token.startsWith(UNVERIFIED.apiKeyPrefix)) return token
  if (token.startsWith(UNVERIFIED.oauthTokenPrefix)) return `Bearer ${token}`
  if (options.tokenType?.toLowerCase() === 'bearer') return `Bearer ${token}`
  return options.pasted ? token : `Bearer ${token}`
}

/** Puts the token on a request: a pasted API key with no `Bearer`, an OAuth token with it. */
export const authorize: Authorize = (request, credentials, connection) => {
  const token = credentials.accessToken
  if (!token) return
  const authIndex = connection.meta['authIndex']
  const pasted = authIndex === AUTH_INDEX.installKey || authIndex === AUTH_INDEX.userKey
  request.headers.set(
    'authorization',
    authorizationValue(token, { tokenType: credentials.tokenType, pasted }),
  )
}

/** Sends the identity query. Throws when Linear gives no answer or refuses the token. */
async function askIdentity(context: AuthContext, authorization: string): Promise<Response> {
  let response: Response
  try {
    response = await context.fetch(GRAPHQL_URL, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        authorization,
      },
      body: JSON.stringify({ query: IDENTITY }),
    })
  } catch {
    // The cause is not attached: it can hold the request with the token.
    throw new BiscuitError('UPSTREAM', 'Linear did not answer the identity query.')
  }
  if (response.status === 401 || response.status === 403) {
    throw new BiscuitError('NEEDS_REAUTH', 'Linear refused the token.', {
      status: response.status,
    })
  }
  return response
}

type Fields = Readonly<Record<string, unknown>>

/** The object in a field, or an empty one. */
function objectIn(parent: unknown, key: string): Fields {
  const value = is.plainObject(parent) ? parent[key] : undefined
  return is.plainObject(value) ? value : {}
}

/** What the connection keeps about the workspace and the person. */
function metaOf(viewer: Fields, organization: Fields): Record<string, string | boolean> {
  const meta: Record<string, string | boolean> = {}
  if (is.nonEmptyString(organization['urlKey'])) meta['urlKey'] = organization['urlKey']
  if (is.nonEmptyString(viewer['id'])) meta['viewerId'] = viewer['id']
  if (is.nonEmptyString(viewer['name'])) meta['viewerName'] = viewer['name']
  if (is.boolean(viewer['app'])) meta['appActor'] = viewer['app']
  return meta
}

/** Asks Linear who the token is. The account is the id of the workspace (the organization). */
async function whoAmI(context: AuthContext, authorization: string): Promise<Identity> {
  const response = await askIdentity(context, authorization)
  const payload: unknown = await response.json().catch(() => undefined)
  const viewer = objectIn(objectIn(payload, 'data'), 'viewer')
  const organization = objectIn(viewer, 'organization')
  const account = organization['id']
  if (!response.ok || !is.nonEmptyString(account)) {
    throw new BiscuitError('UPSTREAM', 'Linear did not return the workspace of the token.', {
      status: response.status,
    })
  }
  const accountLabel = organization['name']
  return {
    account,
    ...(is.nonEmptyString(accountLabel) ? { accountLabel } : {}),
    meta: metaOf(viewer, organization),
  }
}

/** The scopes of a token response: a list, or text with spaces or commas. */
function grantedScopes(scope: unknown): string[] | undefined {
  const parts = is.string(scope)
    ? scope.split(/[\s,]+/)
    : is.array(scope)
      ? scope.filter(item => is.string(item))
      : []
  const scopes = parts.filter(part => part !== '')
  return scopes.length > 0 ? scopes : undefined
}

async function identifyOAuth(
  context: AuthContext,
  token: Readonly<Record<string, unknown>>,
): Promise<Identity> {
  const accessToken = token['access_token']
  if (!is.nonEmptyString(accessToken)) {
    throw new BiscuitError('UPSTREAM', 'The Linear token response has no access token.')
  }
  const identity = await whoAmI(context, `Bearer ${accessToken}`)
  return { ...identity, scopes: grantedScopes(token['scope']) ?? [...UNVERIFIED.defaultScopes] }
}

async function identifyKey(context: AuthContext, credentials: Credentials): Promise<Identity> {
  const key = credentials.accessToken
  if (!is.nonEmptyString(key)) {
    throw new BiscuitError('INVALID_INPUT', 'Paste the API key as `accessToken`.')
  }
  return whoAmI(
    context,
    authorizationValue(key, { tokenType: credentials.tokenType, pasted: true }),
  )
}

const oauth = {
  type: 'oauth2',
  authorizeUrl: UNVERIFIED.authorizeUrl,
  tokenUrl: UNVERIFIED.tokenUrl,
  scopes: UNVERIFIED.defaultScopes,
  // Linear wants commas between the scopes: see `UNVERIFIED.scopeSeparator`.
  scopeSeparator: UNVERIFIED.scopeSeparator,
  secrets: ['clientId', 'clientSecret'],
  clientAuth: 'body',
  identify: identifyOAuth,
} as const

/**
 * The ways to connect. Keep the order: `AUTH_INDEX` and stored connections point at it.
 * 0. A person approves the app. The token acts as that person.
 * 1. An admin installs the app with `actor=app`. The token acts as the app.
 * 2. A pasted API key that serves the workspace (`kind: 'install'`).
 * 3. A pasted API key of one person (`kind: 'user'`).
 */
export const auth: readonly AuthSpec[] = [
  { ...oauth, kind: 'user' },
  { ...oauth, kind: 'install', extraAuthorizeParams: UNVERIFIED.appActorParam },
  { type: 'token', kind: 'install', label: 'API key', secrets: [], identify: identifyKey },
  { type: 'token', kind: 'user', label: 'Personal API key', secrets: [], identify: identifyKey },
]
