// The token URL of an OAuth service: the request, the answer and the credentials in it.
import { isPlainObject, isString } from '@sindresorhus/is'
import { BiscuitError } from './errors.js'
import type { AuthContext, Connector, Credentials, OAuth2Spec } from './types.js'
import { isoTime } from './util.js'

type Token = Readonly<Record<string, unknown>>

/** The fields that a token response has by RFC 6749. */
function standardCredentials(token: Token, now: Date): Credentials {
  const life = Number(token.expires_in)
  const expiresAt = life > 0 ? isoTime(now.getTime() + life * 1000) : undefined
  return {
    ...(isString(token.access_token) ? { accessToken: token.access_token } : {}),
    ...(isString(token.refresh_token) ? { refreshToken: token.refresh_token } : {}),
    ...(isString(token.token_type) ? { tokenType: token.token_type } : {}),
    ...(expiresAt === undefined ? {} : { expiresAt }),
  }
}

/** What the new credentials keep. A service that does not rotate the refresh token sends none. */
function keptFields(base: Credentials, { refreshToken, extra }: Credentials): Credentials {
  return {
    ...(base.refreshToken === undefined && refreshToken !== undefined ? { refreshToken } : {}),
    ...(base.extra === undefined && extra !== undefined ? { extra } : {}),
  }
}

export function tokenCredentials(
  spec: OAuth2Spec,
  token: Token,
  now: Date,
  previous: Credentials = {},
): Credentials {
  const base = spec.credentials?.(token) ?? standardCredentials(token, now)
  if (!base.accessToken) {
    throw new BiscuitError('UPSTREAM', 'The token response has no access token.')
  }
  return { ...base, ...keptFields(base, previous) }
}

function basicAuth(clientId: string, clientSecret = ''): string {
  const pair = `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`
  return `Basic ${Buffer.from(pair).toString('base64')}`
}

/** The headers and the body of a token request. The client secret goes where the auth says. */
async function clientRequest(
  spec: OAuth2Spec,
  context: AuthContext,
  params: Record<string, string>,
): Promise<{ headers: Record<string, string>; body: string }> {
  const clientId = await context.secret('clientId')
  const clientSecret = spec.secrets.includes('clientSecret')
    ? await context.secret('clientSecret')
    : undefined
  const json = spec.tokenRequest === 'json'
  const fields: Record<string, string> = { ...params }
  const headers: Record<string, string> = {
    accept: 'application/json',
    'content-type': json ? 'application/json' : 'application/x-www-form-urlencoded',
  }
  if (spec.clientAuth === 'basic') {
    headers.authorization = basicAuth(clientId, clientSecret)
  } else {
    fields.client_id = clientId
    if (clientSecret !== undefined) fields.client_secret = clientSecret
  }
  return { headers, body: json ? JSON.stringify(fields) : new URLSearchParams(fields).toString() }
}

/** Reads the answer. Some services answer with a form body. */
function parseToken(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text)
    return isPlainObject(parsed) ? parsed : {}
  } catch {
    return Object.fromEntries(new URLSearchParams(text))
  }
}

export interface TokenAnswer {
  readonly ok: boolean
  readonly status: number
  readonly token: Record<string, unknown>
}

export async function tokenRequest(
  connector: Connector,
  spec: OAuth2Spec,
  context: AuthContext,
  params: Record<string, string>,
): Promise<TokenAnswer> {
  const request = await clientRequest(spec, context, params)
  let response: Response
  let text: string
  try {
    response = await context.fetch(spec.tokenUrl, {
      method: 'POST',
      ...request,
    })
    text = await response.text()
  } catch {
    throw new BiscuitError(
      'UPSTREAM',
      `The token URL of connector "${connector.id}" gave no response.`,
    )
  }
  const token = parseToken(text)
  const failed = !response.ok || isString(token.error) || token.ok === false
  return { ok: !failed, status: response.status, token }
}

export function tokenError(token: Record<string, unknown>): string {
  // Only the short error code of the service. The description can echo a value.
  return isString(token.error)
    ? token.error.slice(0, 80).replace(/[^\w.:-]/g, '_')
    : 'unknown_error'
}
