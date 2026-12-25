// Auth. Benchdog has no API keys of its own: the host app that mounts the admin API
// authenticates each request with its `authenticate(request)` function. So the connector takes
// a token that the host app accepts, and the base URL where the host app mounts the API.
import { isPlainObject, isString } from '@sindresorhus/is'
import {
  BiscuitError,
  type AuthContext,
  type Authorize,
  type Connection,
  type Credentials,
  type Identity,
  type Json,
  type TokenSpec,
} from '@biscuit-ts/core'

/** The header that tells Benchdog where a request comes from. */
export const SOURCE_HEADER = { 'x-benchdog-source': 'external' } as const

export interface BenchdogSettings {
  /** Where the host app mounts the admin API, for example `https://app.example.com/benchdog/api`. */
  readonly baseUrl?: string
  /** Where the host app serves the dashboard, for example `https://app.example.com/benchdog`. */
  readonly dashboardUrl?: string
  /** The header that takes the token. Default `authorization`. */
  readonly authHeader?: string
  /** The word before the token. Default `Bearer`. An empty string sends the token alone. */
  readonly authScheme?: string
}

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/

function text(value: unknown): string | undefined {
  return isString(value) && value.trim() !== '' ? value.trim() : undefined
}

function parseUrl(value: string, what: string): URL {
  try {
    return new URL(value)
  } catch {
    throw new BiscuitError('CONFIG', `Benchdog: the setting \`${what}\` is not a URL.`)
  }
}

/** Checks a base URL and removes the `/` at its end. */
export function normalizeBaseUrl(value: string, what = 'baseUrl'): string {
  const url = parseUrl(value, what)
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new BiscuitError(
      'CONFIG',
      `Benchdog: the setting \`${what}\` must be an http or https URL.`,
    )
  }
  if ([url.username, url.password, url.search, url.hash].some(part => part !== '')) {
    throw new BiscuitError(
      'CONFIG',
      `Benchdog: the setting \`${what}\` must have no user, password, query or fragment.`,
    )
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

/** The account of a base URL: the host and the path, for example `app.example.com/benchdog/api`. */
export function accountOf(baseUrl: string): string {
  const url = new URL(baseUrl)
  return `${url.host}${url.pathname.replace(/\/+$/, '')}`
}

/** The base URL of a connection, from `connection.meta.baseUrl`. */
export function baseUrlOf(connection: Connection): string {
  const value = connection.meta.baseUrl
  if (!isString(value) || value === '') {
    throw new BiscuitError(
      'CONFIG',
      'Benchdog: the connection has no `meta.baseUrl`. Set the connector setting `baseUrl` and connect again.',
    )
  }
  return value
}

function authHeaderOf(meta: Readonly<Record<string, Json | undefined>>): [string, string] {
  const header = text(meta.authHeader) ?? 'authorization'
  const scheme = isString(meta.authScheme) ? meta.authScheme.trim() : 'Bearer'
  return [header, scheme]
}

function setToken(headers: Headers, header: string, scheme: string, token: string): void {
  headers.set(header, scheme === '' ? token : `${scheme} ${token}`)
}

/** Puts the token in the header that the host app reads. */
export const authorize: Authorize = (request, credentials, connection) => {
  if (!credentials.accessToken) return
  const [header, scheme] = authHeaderOf(connection.meta)
  setToken(request.headers, header, scheme, credentials.accessToken)
}

/** The settings of a connection, checked. */
interface Place {
  readonly baseUrl: string
  readonly dashboardUrl: string | undefined
  readonly header: string
  readonly scheme: string
}

function placeOf(context: AuthContext, credentials: Credentials): Place {
  const settings = context.settings as BenchdogSettings & Readonly<Record<string, Json>>
  // A base URL next to the pasted token wins over the setting of the connector.
  const rawBase = text(credentials.extra?.baseUrl) ?? text(settings.baseUrl)
  if (!rawBase) {
    throw new BiscuitError(
      'CONFIG',
      'Benchdog: set `baseUrl` to the URL where the host app mounts the admin API. Use the connector settings, or the `settings` of the connection.',
    )
  }
  const baseUrl = normalizeBaseUrl(rawBase)
  const dashboardRaw = text(settings.dashboardUrl)
  const dashboardUrl = dashboardRaw ? normalizeBaseUrl(dashboardRaw, 'dashboardUrl') : undefined
  const [header, scheme] = authHeaderOf(settings)
  if (!HEADER_NAME.test(header)) {
    throw new BiscuitError('CONFIG', 'Benchdog: the setting `authHeader` is not a header name.')
  }
  return { baseUrl, dashboardUrl, header, scheme }
}

/** The headers of `GET /me`, with the token. */
function headersOf({ header, scheme }: Place, credentials: Credentials): Headers {
  if (!credentials.accessToken) {
    throw new BiscuitError('INVALID_INPUT', 'Benchdog: the token is missing.')
  }
  const headers = new Headers({ accept: 'application/json', ...SOURCE_HEADER })
  try {
    setToken(headers, header, scheme, credentials.accessToken)
  } catch {
    // The error of `Headers` shows the value.
    throw new BiscuitError(
      'INVALID_INPUT',
      'Benchdog: the token has a character that a header cannot hold.',
    )
  }

  return headers
}

/** Reads `GET /me`. Throws when the host app refuses the token or gives a fault. */
async function readMe(context: AuthContext, baseUrl: string, headers: Headers): Promise<unknown> {
  let response: Response
  try {
    response = await context.fetch(`${baseUrl}/me`, { headers })
  } catch {
    throw new BiscuitError('UPSTREAM', 'Benchdog: GET /me got no response.')
  }
  if (response.status === 401 || response.status === 403) {
    throw new BiscuitError(
      'NEEDS_REAUTH',
      'Benchdog: the host app refused the token. The host app must accept it in its `authenticate` function.',
      { status: response.status },
    )
  }
  if (!response.ok) {
    throw new BiscuitError('UPSTREAM', `Benchdog: GET /me answered ${response.status}.`, {
      status: response.status,
    })
  }
  return response.json().catch(() => undefined) as Promise<unknown>
}

type Fields = Readonly<Record<string, unknown>>

/** The user in the answer of `GET /me`. */
function userOf(me: Fields): Fields & { id: string } {
  const { user } = me
  if (!isPlainObject(user) || !isString(user.id) || user.id === '') {
    throw new BiscuitError('UPSTREAM', 'Benchdog: GET /me returned no user id.')
  }
  return { ...user, id: user.id }
}

/** The role in each environment. */
function rolesOf(me: Fields): Record<string, string> {
  const roles: Record<string, string> = {}
  if (!isPlainObject(me.roles)) return roles
  for (const [environment, role] of Object.entries(me.roles)) {
    if (isString(role)) roles[environment] = role
  }
  return roles
}

async function identify(context: AuthContext, credentials: Credentials): Promise<Identity> {
  const place = placeOf(context, credentials)
  const { baseUrl, dashboardUrl } = place
  const answer = await readMe(context, baseUrl, headersOf(place, credentials))
  const me = isPlainObject(answer) ? answer : {}
  const user = userOf(me)
  const roles = rolesOf(me)
  const account = accountOf(baseUrl)
  const name = isString(user.name) && user.name !== '' ? user.name : user.id
  return {
    // The account is the Benchdog host, not the user: a webhook names the host in its URL.
    account,
    accountLabel: `${name} at ${account}`,
    // The role in each environment, as `<environment>:<role>`.
    scopes: Object.entries(roles).map(([environment, role]) => `${environment}:${role}`),
    meta: {
      baseUrl,
      ...(dashboardUrl ? { dashboardUrl } : {}),
      authHeader: place.header,
      authScheme: place.scheme,
      userId: user.id,
      ...(isString(user.name) ? { userName: user.name } : {}),
      roles,
    },
  }
}

export const tokenAuth: TokenSpec = {
  type: 'token',
  kind: 'install',
  label: 'A token that the host app of Benchdog accepts',
  // The token is the credential of the connection. The spec reads no secret of the connector.
  secrets: [],
  identify,
}
