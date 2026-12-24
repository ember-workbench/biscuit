import { createPrivateKey, createSign } from 'node:crypto'
import { isArray, isNonEmptyString, isNumber, isPlainObject, isString } from '@sindresorhus/is'
import {
  BiscuitError,
  type AuthContext,
  type AuthSpec,
  type Connection,
  type Credentials,
  type CustomAuthSpec,
  type Identity,
  type Json,
  type OAuth2Spec,
  type TokenSpec,
} from '@biscuit-ts/core'
import { githubHosts, hostsFor, type GithubHosts } from './hosts.js'
import { isoAt } from './time.js'

export interface GithubAuthOptions {
  /** The address of a GitHub Enterprise Server. Default: github.com. */
  readonly baseUrl?: string
  /**
   * The scopes of the user grant. An OAuth app needs them. A GitHub App ignores them: its
   * permissions come from the app settings.
   */
  readonly scopes?: readonly string[]
  /** For tests. Default: the system clock. */
  readonly now?: () => Date
}

export const DEFAULT_SCOPES: readonly string[] = ['repo', 'read:org', 'read:user', 'user:email']

/** The indexes of `github.auth`, for `connections.start(…, { authIndex })`. */
export const AUTH_INDEX = { oauth: 0, install: 1, token: 2 } as const

type Dict = Readonly<Record<string, unknown>>

const USER_AGENT = 'biscuit-github'

/** Calls GitHub outside a connection. The error never holds the token or the response body. */
async function call(
  context: AuthContext,
  url: string,
  options: { method?: string; token?: string; json?: unknown } = {},
): Promise<{ data: Dict; headers: Headers }> {
  let response: Response
  try {
    response = await context.fetch(url, {
      method: options.method ?? 'GET',
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': USER_AGENT,
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...(options.json === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(options.json === undefined ? {} : { body: JSON.stringify(options.json) }),
    })
  } catch {
    // No `cause`: `fetch` puts a header value that it refuses, so the token, in its message.
    throw new BiscuitError('UPSTREAM', 'GitHub did not answer.')
  }
  const path = new URL(url).pathname
  if (!response.ok) {
    throw new BiscuitError('UPSTREAM', `GitHub answered ${response.status} for ${path}.`, {
      status: response.status,
    })
  }
  const data: unknown = await response.json().catch(() => undefined)
  if (!isPlainObject(data)) {
    throw new BiscuitError('UPSTREAM', `GitHub sent no JSON object for ${path}.`)
  }
  return { data, headers: response.headers }
}

function splitScopes(value: unknown): string[] {
  return isString(value) ? value.split(/[\s,]+/).filter(scope => scope !== '') : []
}

function baseMeta(hosts: GithubHosts): Record<string, Json> {
  return hosts.web === githubHosts().web ? {} : { baseUrl: hosts.web }
}

/** Reads the user of a token: the account is the login. */
async function identifyUser(
  context: AuthContext,
  hosts: GithubHosts,
  token: string | undefined,
  grantedScopes?: readonly string[],
): Promise<Identity> {
  if (!isNonEmptyString(token)) throw new BiscuitError('INVALID_INPUT', 'The token is missing.')
  const { data, headers } = await call(context, `${hosts.api}/user`, { token })
  const login = data['login']
  if (!isNonEmptyString(login)) throw new BiscuitError('UPSTREAM', 'GitHub sent no login.')
  const scopes = grantedScopes?.length ? grantedScopes : splitScopes(headers.get('x-oauth-scopes'))
  return {
    account: login,
    accountLabel: isNonEmptyString(data['name']) ? `${data['name']} (${login})` : login,
    ...(scopes.length > 0 ? { scopes } : {}),
    meta: { ...baseMeta(hosts), ...(isNumber(data['id']) ? { userId: data['id'] } : {}) },
  }
}

// ───────────────────────────── (a) The grant of a person ─────────────────────────────

/**
 * Reads a token response of GitHub. GitHub answers 200 with `error` for a bad code or a bad
 * refresh token, so the status is not enough.
 */
function userCredentials(token: Dict, now: Date, previous?: Credentials): Credentials {
  if (isNonEmptyString(token['error']) || !isNonEmptyString(token['access_token'])) {
    // 400: the runtime then asks the person to connect again.
    const code = isNonEmptyString(token['error']) ? token['error'] : 'no_access_token'
    throw new BiscuitError('UPSTREAM', `GitHub refused the token request: ${code}.`, {
      status: 400,
    })
  }
  const expiresAt = endOf(token['expires_in'], now)
  const refreshTokenExpiresAt = endOf(token['refresh_token_expires_in'], now)
  const refreshToken = isNonEmptyString(token['refresh_token'])
    ? token['refresh_token']
    : previous?.refreshToken
  const extra = {
    ...previous?.extra,
    ...(refreshTokenExpiresAt ? { refreshTokenExpiresAt } : {}),
  }
  return {
    accessToken: token['access_token'],
    ...(refreshToken ? { refreshToken } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    tokenType: isNonEmptyString(token['token_type']) ? token['token_type'] : 'bearer',
    ...(Object.keys(extra).length > 0 ? { extra } : {}),
  }
}

/** The end of a life in seconds. `undefined`: GitHub gave no life, or no date can hold it. */
function endOf(seconds: unknown, now: Date): string | undefined {
  const life = Number(seconds)
  return life > 0 ? isoAt(now.getTime() + life * 1000) : undefined
}

function oauthSpec(options: GithubAuthOptions): OAuth2Spec {
  const fixed = githubHosts(options.baseUrl)
  const now = options.now ?? (() => new Date())
  return {
    type: 'oauth2',
    kind: 'user',
    authorizeUrl: `${fixed.web}/login/oauth/authorize`,
    tokenUrl: `${fixed.web}/login/oauth/access_token`,
    scopes: options.scopes ?? DEFAULT_SCOPES,
    secrets: ['clientId', 'clientSecret'],
    clientAuth: 'body',
    credentials: token => userCredentials(token, now()),
    identify: (context, token) =>
      identifyUser(
        context,
        fixed,
        isString(token['access_token']) ? token['access_token'] : undefined,
        splitScopes(token['scope']),
      ),
    // A GitHub App user token lasts 8 hours and has a refresh token that changes at each use.
    async refresh(context, credentials) {
      if (!credentials.refreshToken) {
        throw new BiscuitError('NEEDS_REAUTH', 'The GitHub grant has no refresh token.')
      }
      const { data } = await call(context, `${fixed.web}/login/oauth/access_token`, {
        method: 'POST',
        json: {
          client_id: await context.secret('clientId'),
          client_secret: await context.secret('clientSecret'),
          grant_type: 'refresh_token',
          refresh_token: credentials.refreshToken,
        },
      })
      return userCredentials(data, now(), credentials)
    },
  }
}

// ───────────────────────────── (b) A GitHub App install ─────────────────────────────

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url')
}

/**
 * Signs the JWT of a GitHub App (RS256). It lasts 9 minutes. `iat` is one minute in the past,
 * because the clocks of two machines differ.
 */
export function appJwt(appId: string, privateKey: string, now: Date = new Date()): string {
  const seconds = Math.floor(now.getTime() / 1000)
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const payload = base64url(JSON.stringify({ iat: seconds - 60, exp: seconds + 540, iss: appId }))
  let key
  try {
    // A key from an environment variable often has `\n` as two characters.
    key = createPrivateKey(privateKey.replaceAll('\\n', '\n'))
  } catch {
    throw new BiscuitError('CONFIG', 'The GitHub secret "privateKey" is not a PEM private key.')
  }
  const signature = createSign('RSA-SHA256').update(`${header}.${payload}`).sign(key)
  return `${header}.${payload}.${base64url(signature)}`
}

async function jwtFor(context: AuthContext, now: Date): Promise<string> {
  return appJwt(await context.secret('appId'), await context.secret('privateKey'), now)
}

/** Exchanges the app JWT for a token of one installation. It lasts one hour. */
async function installationToken(
  context: AuthContext,
  hosts: GithubHosts,
  jwt: string,
  installationId: string,
): Promise<Credentials> {
  const { data } = await call(
    context,
    `${hosts.api}/app/installations/${installationId}/access_tokens`,
    { method: 'POST', token: jwt },
  )
  if (!isNonEmptyString(data['token'])) {
    throw new BiscuitError('UPSTREAM', 'GitHub sent no installation token.')
  }
  return {
    accessToken: data['token'],
    ...(isNonEmptyString(data['expires_at']) ? { expiresAt: data['expires_at'] } : {}),
    tokenType: 'bearer',
  }
}

/**
 * Checks that the person in the browser can reach the installation. The `installation_id` of
 * the callback is a plain number that anyone can change. Without this check, a person could
 * connect the installation of another organization.
 */
async function verifyInstaller(
  context: AuthContext,
  hosts: GithubHosts,
  code: string,
  installationId: string,
): Promise<void> {
  const { data } = await call(context, `${hosts.web}/login/oauth/access_token`, {
    method: 'POST',
    json: {
      client_id: await context.secret('clientId'),
      client_secret: await context.secret('clientSecret'),
      code,
    },
  })
  const token = data['access_token']
  if (!isNonEmptyString(token)) {
    throw new BiscuitError('REFUSED', 'GitHub did not accept the code of the install callback.')
  }
  for (let page = 1; page <= 20; page++) {
    const list = await call(context, `${hosts.api}/user/installations?per_page=100&page=${page}`, {
      token,
    })
    const installations = list.data['installations']
    const items: unknown[] = isArray(installations) ? installations : []
    if (items.some(item => isPlainObject(item) && String(item['id']) === installationId)) return
    if (items.length < 100) break
  }
  throw new BiscuitError('REFUSED', 'This person cannot reach that GitHub App installation.')
}

function installSpec(options: GithubAuthOptions): CustomAuthSpec {
  const now = options.now ?? (() => new Date())
  return {
    type: 'custom',
    kind: 'install',
    label: 'GitHub App installation',
    secrets: ['appId', 'privateKey', 'clientId', 'clientSecret'],
    startUrl(context, state) {
      const slug = context.settings['appSlug']
      if (!isNonEmptyString(slug)) {
        throw new BiscuitError('CONFIG', 'Set the GitHub setting "appSlug" to the slug of the app.')
      }
      const { web } = hostsFor(options.baseUrl, context.settings)
      const query = new URLSearchParams({ state })
      return `${web}/apps/${encodeURIComponent(slug)}/installations/new?${query.toString()}`
    },
    async complete(context, params) {
      const installationId = params['installation_id']
      if (!isNonEmptyString(installationId) || !/^\d{1,20}$/.test(installationId)) {
        throw new BiscuitError(
          'INVALID_INPUT',
          params['setup_action'] === 'request'
            ? 'The install waits for an owner of the organization to approve it.'
            : 'The install callback has no installation_id.',
        )
      }
      const hosts = hostsFor(options.baseUrl, context.settings)
      if (isNonEmptyString(params['code'])) {
        await verifyInstaller(context, hosts, params['code'], installationId)
      } else if (context.settings['allowUnverifiedInstall'] !== true) {
        throw new BiscuitError(
          'REFUSED',
          'The install callback has no code. Turn on "Request user authorization (OAuth) ' +
            'during installation" in the GitHub App settings.',
        )
      }
      const jwt = await jwtFor(context, now())
      const { data } = await call(context, `${hosts.api}/app/installations/${installationId}`, {
        token: jwt,
      })
      const account = isPlainObject(data['account']) ? data['account'] : {}
      const login = isNonEmptyString(account['login']) ? account['login'] : undefined
      const permissions = isPlainObject(data['permissions']) ? data['permissions'] : {}
      const credentials = await installationToken(context, hosts, jwt, installationId)
      return {
        credentials,
        identity: {
          account: installationId,
          ...(login ? { accountLabel: login } : {}),
          scopes: Object.entries(permissions).map(([name, level]) => `${name}:${String(level)}`),
          meta: {
            ...baseMeta(hosts),
            installationId: Number(installationId),
            ...(login ? { login } : {}),
            ...(isString(data['target_type']) ? { targetType: data['target_type'] } : {}),
            ...(isString(data['repository_selection'])
              ? { repositorySelection: data['repository_selection'] }
              : {}),
          },
        },
      }
    },
    // The runtime calls this less than one minute before `expiresAt`.
    async refresh(context, connection: Connection) {
      const hosts = hostsFor(options.baseUrl, context.settings, connection)
      if (!/^\d{1,20}$/.test(connection.account)) {
        throw new BiscuitError('NEEDS_REAUTH', 'The connection has no installation id.')
      }
      // A 404 here means that the app was removed. The runtime then asks to connect again.
      return installationToken(context, hosts, await jwtFor(context, now()), connection.account)
    },
  }
}

// ───────────────────────────── (c) A pasted token ─────────────────────────────

function tokenSpec(options: GithubAuthOptions): TokenSpec {
  return {
    type: 'token',
    kind: 'user',
    label: 'Personal access token',
    secrets: [],
    identify: (context, credentials) =>
      identifyUser(context, hostsFor(options.baseUrl, context.settings), credentials.accessToken),
  }
}

/** The three ways to connect GitHub. The order is `AUTH_INDEX`. */
export function githubAuth(options: GithubAuthOptions = {}): readonly AuthSpec[] {
  return [oauthSpec(options), installSpec(options), tokenSpec(options)]
}
