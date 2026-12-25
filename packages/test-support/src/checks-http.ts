// The checks of the HTTP client: where the credentials go, a 401, and a token in an output.
import { isFunction, isPlainObject, isString } from '@sindresorhus/is'
import { isBiscuitError, type AuthSpec, type Connector } from '@biscuit-ts/core'
import {
  ELSEWHERE,
  errorText,
  finish,
  makeHarness,
  PROBE,
  type Add,
  type Env,
} from './checks-env.js'
import {
  FAKE_ACCESS_TOKEN,
  FAKE_REFRESHED_TOKEN,
  FAKE_REFRESH_TOKEN,
  type Harness,
} from './harness.js'
import type { FakeRequest } from './fake-service.js'
import { holdsSecret } from './validate.js'

function carriesSecret(
  request: { url: URL; headers: Headers; text: string | undefined } | undefined,
  secrets: readonly string[],
): boolean {
  if (!request) return false
  return holdsSecret([request.url.href, request.headers, request.text ?? ''], secrets)
}

async function runSamples(
  env: Env,
  h: Harness,
  each: (name: string, outcome: { output?: unknown; error?: unknown }) => void,
): Promise<void> {
  for (const [name, input] of Object.entries(env.options.actionSamples ?? {})) {
    try {
      each(name, { output: await h.run(name, input) })
    } catch (error) {
      each(name, { error })
    }
  }
}

export async function checkOrigin(env: Env, add: Add): Promise<void> {
  const h = await makeHarness(env)
  const subject = `${env.connector.id} HTTP client`
  const http = h.biscuit.http(h.connection)
  try {
    await http.request({ url: PROBE })
    await http.request({ url: ELSEWHERE })
  } catch (error) {
    add(subject, `the probe request failed: ${errorText(error)}`)
  }
  const [home] = h.service.requestsTo('GET', PROBE)
  if (!carriesSecret(home, env.secretValues)) {
    add(subject, '`authorize` put no credentials on a request to the base URL')
  }
  if (home && holdsSecret(home.url.href, env.secretValues)) {
    add(subject, '`authorize` put a credential in the URL. Use a header')
  }
  await runSamples(env, h, (name, outcome) => {
    if (outcome.error) add(name, `the sample input failed: ${errorText(outcome.error)}`)
  })
  finish(env, h, subject, add)
}

/** The spec that a refresh uses. `standard`: core sends the refresh grant to the token URL. */
interface Refreshable {
  readonly index: number
  readonly spec: AuthSpec
  readonly standard: boolean
}

function refreshable(connector: Connector): Refreshable | undefined {
  for (const [index, spec] of connector.auth.entries()) {
    if (spec.type === 'oauth2') return { index, spec, standard: !isFunction(spec.refresh) }
  }
  for (const [index, spec] of connector.auth.entries()) {
    if (spec.type === 'custom' && isFunction(spec.refresh)) return { index, spec, standard: false }
  }
  return undefined
}

/** A connection with a token that can be refreshed, when the connector has a refresh. */
function refreshHarness(env: Env, way: Refreshable | undefined): Promise<Harness> {
  if (!way) return makeHarness(env)
  return makeHarness(env, {
    connection: { kind: way.spec.kind, meta: { authIndex: way.index } },
    credentials: {
      accessToken: FAKE_ACCESS_TOKEN,
      refreshToken: FAKE_REFRESH_TOKEN,
      ...env.options.credentials,
    },
  })
}

/** How many times the token URL got the refresh grant. */
function refreshGrants(h: Harness, tokenUrl: string): number {
  return h.service
    .requestsTo('POST', tokenUrl)
    .filter(({ body }) => isPlainObject(body) && body.grant_type === 'refresh_token').length
}

/** One refresh grant, and then a request with the new token. */
function checkGrant(
  h: Harness,
  tokenUrl: string,
  probes: readonly FakeRequest[],
  report: (message: string) => void,
): void {
  const grants = refreshGrants(h, tokenUrl)
  if (grants !== 1) report(`a 401 led to ${grants} refresh attempts, expected 1`)
  if (probes.length === 2 && !carriesSecret(probes[1], [FAKE_REFRESHED_TOKEN])) {
    report('the request after the refresh did not use the new token')
  }
}

/** One 401: one refresh, then the request again. */
async function checkOne401(env: Env, way: Refreshable, subject: string, add: Add): Promise<void> {
  const h = await refreshHarness(env, way)
  h.service.unauthorized({ path: PROBE, times: 1 })
  try {
    await h.biscuit.http(h.connection).request({ url: PROBE })
  } catch (error) {
    add(subject, `a 401 was not repaired by a refresh: ${errorText(error)}`)
  }
  const probes = h.service.requestsTo('GET', PROBE)
  if (probes.length !== 2) {
    add(subject, `after one 401 the request was sent ${probes.length} times, expected 2`)
  }
  if (way.standard && way.spec.type === 'oauth2') {
    checkGrant(h, way.spec.tokenUrl, probes, message => add(subject, message))
  }
  finish(env, h, subject, add)
}

/** A 401 that stays: NEEDS_REAUTH, and no loop. */
async function checkLasting401(
  env: Env,
  way: Refreshable | undefined,
  subject: string,
  add: Add,
): Promise<void> {
  const h = await refreshHarness(env, way)
  h.service.unauthorized({ path: PROBE, times: 50 })
  try {
    await h.biscuit.http(h.connection).request({ url: PROBE })
    add(subject, 'a 401 that stays did not fail')
  } catch (error) {
    if (!isBiscuitError(error, 'NEEDS_REAUTH')) {
      add(subject, `a 401 that stays must give NEEDS_REAUTH, got ${errorText(error)}`)
    }
    if (holdsSecret(error, env.secretValues)) add(subject, 'the NEEDS_REAUTH error holds a token')
  }
  const probes = h.service.requestsTo('GET', PROBE).length
  const most = way ? 2 : 1
  if (probes > most) add(subject, `a 401 that stays was tried ${probes} times, expected ${most}`)
  finish(env, h, subject, add)
}

export async function checkRefresh(env: Env, add: Add): Promise<void> {
  const subject = `${env.connector.id} HTTP client`
  const way = refreshable(env.connector)
  if (way) await checkOne401(env, way, subject, add)
  await checkLasting401(env, way, subject, add)
}

/** Runs the samples. A token in an output or an error is a problem, with this text. */
async function scanSamples(env: Env, h: Harness, errorProblem: string, add: Add): Promise<void> {
  await runSamples(env, h, (name, { output, error }) => {
    if (holdsSecret(output, env.secretValues)) add(name, 'the output holds a token')
    if (holdsSecret(error, env.secretValues)) add(name, errorProblem)
  })
}

export async function checkLeaks(env: Env, add: Add): Promise<void> {
  // 1. The outputs of the sample inputs.
  const ok = await makeHarness(env)
  await scanSamples(env, ok, 'the error holds a token', add)
  finish(env, ok, env.connector.id, add)

  // 2. The errors, when the service echoes the credentials in a failure.
  const failing = await makeHarness(env)
  // The service echoes the credentials that it got. Core removes them from its errors.
  const used = env.options.credentials ?? { accessToken: FAKE_ACCESS_TOKEN }
  const tokens = [used.accessToken, used.refreshToken, ...Object.values(used.extra ?? {})]
    .filter(value => isString(value) && value.length >= 6)
    .join(' ')
  failing.service.fail({
    status: 400,
    times: Number.POSITIVE_INFINITY,
    body: { message: `Bad request. Credentials: ${tokens}` },
    headers: { 'x-echo-authorization': tokens },
  })
  const echoed = 'the error holds a token, after the service echoed it in a 400 response'
  await scanSamples(env, failing, echoed, add)
  try {
    await failing.biscuit.http(failing.connection).request({ url: PROBE })
  } catch (error) {
    if (holdsSecret(error, env.secretValues)) {
      add(`${env.connector.id} HTTP client`, 'an UPSTREAM error holds a token')
    }
  }
}
