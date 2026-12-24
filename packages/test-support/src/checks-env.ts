// What the checks that run the connector share: the harness, the secrets and the last look at
// the fake service.
import { isPlainObject, isString } from '@sindresorhus/is'
import type { AuthContext, Connector, Credentials, OAuth2Spec, RecordRef } from '@biscuit-ts/core'
import type { ConformanceOptions } from './checks.js'
import { changeProblems, describeChange, type RecordCheckOptions } from './validate.js'
import type { FakeRequest, FakeService } from './fake-service.js'
import {
  DEFAULT_SECRETS,
  FAKE_ACCESS_TOKEN,
  FAKE_REFRESHED_TOKEN,
  FAKE_REFRESH_TOKEN,
  harness,
  type Harness,
} from './harness.js'

/** A path that no service has, for a request to the base URL. */
export const PROBE = '/__biscuit_probe__'
export const ELSEWHERE = 'https://elsewhere.biscuit-test.invalid/probe'
export const REDIRECT = 'https://app.biscuit-test.invalid/callback'

export type Add = (subject: string, message: string) => void

export interface Env {
  readonly connector: Connector
  readonly options: ConformanceOptions
  /** Each secret value that must not leave the server. */
  readonly secretValues: readonly string[]
}

export function errorText(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}

function valuesOf({ accessToken = '', refreshToken = '', extra }: Credentials): string[] {
  return [accessToken, refreshToken, ...Object.values(extra ?? {})]
}

export function secretValuesOf(options: ConformanceOptions): string[] {
  const values = [FAKE_ACCESS_TOKEN, FAKE_REFRESH_TOKEN, FAKE_REFRESHED_TOKEN]
  if (options.credentials) values.push(...valuesOf(options.credentials))
  for (const [name, value] of Object.entries({ ...DEFAULT_SECRETS, ...options.secrets })) {
    if (name !== 'clientId') values.push(value)
  }
  if (options.webhook) values.push(options.webhook.secret)
  return [...new Set(values.filter(value => value.length >= 6))]
}

function tokenResponse(spec: OAuth2Spec, options: ConformanceOptions, accessToken: string): object {
  return {
    access_token: accessToken,
    refresh_token: FAKE_REFRESH_TOKEN,
    token_type: 'bearer',
    expires_in: 3600,
    scope: spec.scopes.join(' '),
    ...options.oauth?.token,
  }
}

interface HarnessChange {
  readonly connection?: ConformanceOptions['connection'] | false
  readonly credentials?: Credentials
}

/** The routes that each check needs: the token URLs and the two probes. */
function addDefaultRoutes({ connector, options }: Env, service: FakeService): void {
  for (const spec of connector.auth) {
    if (spec.type !== 'oauth2') continue
    service.on('POST', spec.tokenUrl, request => {
      const form = isPlainObject(request.body) ? request.body : {}
      const refresh = form.grant_type === 'refresh_token'
      return tokenResponse(spec, options, refresh ? FAKE_REFRESHED_TOKEN : FAKE_ACCESS_TOKEN)
    })
  }
  service.on('GET', PROBE, { ok: true })
  service.on('GET', ELSEWHERE, { ok: true })
}

export async function makeHarness(env: Env, over: HarnessChange = {}): Promise<Harness> {
  const { connector, options } = env
  const credentials = over.credentials ?? options.credentials
  return harness(connector, {
    ...(options.service ? { serviceOptions: options.service } : {}),
    routes(service) {
      // The defaults first: a route of the connector author wins.
      addDefaultRoutes(env, service)
      options.routes?.(service)
    },
    ...(options.secrets ? { secrets: options.secrets } : {}),
    ...(options.settings ? { settings: options.settings } : {}),
    connection: over.connection === false ? false : { ...options.connection, ...over.connection },
    ...(credentials ? { credentials } : {}),
  })
}

/** The name of a request that no route matched. */
function describeUnmatched({ graphql, route, method, path, url }: FakeRequest): string {
  if (graphql && route === undefined && method === 'POST') {
    return `GraphQL ${graphql.operationName ?? graphql.field} (${path})`
  }
  return `${method} ${url.origin}${url.pathname}`
}

/** The other origins that can get credentials. A token URL gets the client secret: that is OAuth. */
function originsWithAuth({ connector, options }: Env): string[] {
  const tokenOrigins = connector.auth.flatMap(spec =>
    spec.type === 'oauth2' ? [new URL(spec.tokenUrl).origin] : [],
  )
  return [...(options.authOrigins ?? []), ...tokenOrigins]
}

/** What the fake service saw that must fail a check. */
export function finish(env: Env, h: Harness, subject: string, add: Add): void {
  const { service } = h
  for (const request of service.unmatched) {
    const what = describeUnmatched(request)
    add(subject, `the fake service has no route for ${what}. Add it in \`options.routes\``)
  }
  for (const violation of service.violations) add(subject, `schema: ${violation}`)
  for (const leak of service.authLeaks(env.secretValues, originsWithAuth(env))) {
    add(subject, `credentials went to another origin: ${leak.method} ${leak.url.origin}`)
  }
}

export function authContext(env: Env, h: Harness): AuthContext {
  return {
    async secret(name) {
      const value = h.secrets[name]
      if (!isString(value) || value === '') {
        throw new Error(`The secret "${name}" is missing. Add it to \`options.secrets\`.`)
      }
      return value
    },
    fetch: h.service.fetch,
    redirectUri: 'https://app.biscuit-test.invalid/callback',
    settings: env.options.settings ?? {},
  }
}

export function recordCheckOptions(env: Env, types?: readonly string[]): RecordCheckOptions {
  return {
    ...(types ? { types } : {}),
    ...(env.options.searchableTypes ? { searchableTypes: env.options.searchableTypes } : {}),
  }
}

export const refKey = (ref: RecordRef): string => JSON.stringify([ref.connector, ref.type, ref.id])

/** Reports what is wrong with each change of a connector. */
export function reportChanges(
  { connector }: Env,
  changes: readonly unknown[],
  options: RecordCheckOptions,
  report: (message: string) => void,
): void {
  for (const change of changes) {
    for (const message of changeProblems(change, connector, options)) {
      report(`${describeChange(change)}: ${message}`)
    }
  }
}
