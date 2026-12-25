// The checks of the auth specs in use: the OAuth round trip and a pasted token.
import { isFunction, isString } from '@sindresorhus/is'
import type { AuthSpec, Connection } from '@biscuit-ts/core'
import { errorText, finish, makeHarness, REDIRECT, type Add, type Env } from './checks-env.js'
import { FAKE_ACCESS_TOKEN, type Harness } from './harness.js'
import { holdsSecret } from './validate.js'

/** One auth spec of the connector in a check. */
interface Trial {
  readonly env: Env
  readonly h: Harness
  readonly index: number
  readonly subject: string
  readonly add: Add
}

type Flow = Exclude<AuthSpec, { type: 'token' }>

/** The page that the browser goes to must be the one of the spec, with no secret in it. */
function checkStartUrl({ env, h, subject, add }: Trial, authorizeUrl: string, start: string): void {
  const url = new URL(start)
  const authorize = new URL(authorizeUrl)
  if (url.origin !== authorize.origin || url.pathname !== authorize.pathname) {
    add(subject, 'the start URL is not the `authorizeUrl`')
  }
  if (url.searchParams.get('client_id') !== h.secrets.clientId) {
    add(subject, 'the start URL has no `client_id`')
  }
  if (holdsSecret(start, env.secretValues)) add(subject, 'the start URL holds a secret')
}

/** Starts the flow. Returns its state, or `undefined` for a flow with no start. */
async function startFlow(trial: Trial, spec: Flow): Promise<string | undefined> {
  if (spec.type === 'custom' && !isFunction(spec.startUrl)) return undefined
  const { env, h, index } = trial
  const started = await h.biscuit.connections.start(env.connector.id, {
    caller: h.caller,
    redirectUri: REDIRECT,
    authIndex: index,
  })
  if (spec.type === 'oauth2') checkStartUrl(trial, spec.authorizeUrl, started.url)
  return started.state || undefined
}

function checkConnection({ env, subject, add }: Trial, connection: Connection): void {
  if (!isString(connection.account) || connection.account.trim() === '') {
    add(subject, '`identify` returned no account')
  }
  if (holdsSecret(connection, env.secretValues)) {
    add(subject, 'the connection holds a token: `identify` must not copy it into `meta`')
  }
}

/** The token URL gets one request, with the secret in its body or its headers. */
function checkExchange({ env, h, subject, add }: Trial, tokenUrl: string): void {
  const exchange = h.service.requestsTo('POST', tokenUrl)
  if (exchange.length !== 1) {
    add(subject, `the token URL got ${exchange.length} requests, expected 1`)
  } else if (holdsSecret(exchange[0]?.url.href, env.secretValues)) {
    add(subject, 'the token request has a secret in its URL')
  }
}

async function roundTrip(trial: Trial, spec: Flow): Promise<void> {
  const { env, h, index, subject, add } = trial
  const state = await startFlow(trial, spec)
  const connection = await h.biscuit.connections.complete(
    env.connector.id,
    {
      code: 'fake-code',
      ...env.options.customAuth?.[index],
      ...(state === undefined ? {} : { state }),
    },
    { redirectUri: REDIRECT },
  )
  checkConnection(trial, connection)
  const credentials = await h.store.getCredentials(connection.id)
  if (!credentials || (credentials.accessToken ?? '') === '') {
    add(subject, 'no access token was stored after the round trip')
  }
  if (spec.type === 'oauth2') checkExchange(trial, spec.tokenUrl)
}

export async function checkOAuth(env: Env, add: Add): Promise<void> {
  for (const [index, spec] of env.connector.auth.entries()) {
    if (spec.type !== 'oauth2' && spec.type !== 'custom') continue
    if (spec.type === 'custom' && !env.options.customAuth?.[index]) continue
    const subject = `auth[${index}] (${spec.type})`
    const h = await makeHarness(env, { connection: false })
    try {
      await roundTrip({ env, h, index, subject, add }, spec)
    } catch (error) {
      add(subject, `the round trip failed: ${errorText(error)}`)
    }
    finish(env, h, subject, add)
  }
}

export async function checkTokenAuth(env: Env, add: Add): Promise<void> {
  const { connector } = env
  const seen = new Set<string>()
  for (const [index, spec] of connector.auth.entries()) {
    // `createWithToken` picks the first token spec of a kind.
    if (spec.type !== 'token' || seen.has(spec.kind)) continue
    seen.add(spec.kind)
    const subject = `auth[${index}] (token)`
    const h = await makeHarness(env, { connection: false })
    try {
      const connection = await h.biscuit.connections.createWithToken(connector.id, {
        caller: h.caller,
        kind: spec.kind,
        credentials: env.options.credentials ?? { accessToken: FAKE_ACCESS_TOKEN },
      })
      checkConnection({ env, h, index, subject, add }, connection)
    } catch (error) {
      add(subject, `\`identify\` failed: ${errorText(error)}`)
    }
    finish(env, h, subject, add)
  }
}
