import { inspect } from 'node:util'
import { isBiscuitError, type AuthContext, type OAuth2Spec, type TokenSpec } from '@biscuit-ts/core'
import { harness, reply } from '@biscuit-ts/test-support'
import { describe, expect, it } from 'vitest'
import { AUTH_INDEX, githubClassify, githubConnector, githubRateLimit } from '../src/base.js'
import { installConnection, smallGithub } from './helpers.js'

const now = () => new Date('2026-12-11T00:00:00Z')
const connector = githubConnector({ actions: [], now })
/** A count of seconds that no JavaScript date can hold. */
const HUGE = '1e30'

describe('a time that no date can hold', () => {
  it('is a rate limit with no time', () => {
    const wait = new Headers({ 'retry-after': HUGE })
    expect(githubRateLimit({ status: 429, headers: wait }, now())).toEqual({ remaining: 0 })
    const reset = new Headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': HUGE })
    expect(githubRateLimit({ status: 200, headers: reset }, now())).toEqual({ remaining: 0 })
    expect(githubClassify({ status: 403, headers: reset })).toEqual({ kind: 'rate-limited' })
  })

  it('is a token with no expiry', () => {
    const spec = connector.auth[AUTH_INDEX.oauth] as OAuth2Spec
    const token = { access_token: 'x', expires_in: HUGE, refresh_token_expires_in: HUGE }
    expect(spec.credentials?.(token)).toEqual({ accessToken: 'x', tokenType: 'bearer' })
  })

  // 1e6 days is a start before the year 0, and 30,000 days a start before 1970.
  it.each([1e12, 1e6, 30_000])('is a backfill of the whole history: %d days', async days => {
    const h = await harness(connector, {
      connection: installConnection,
      settings: { backfillDays: days },
      routes: smallGithub,
      now,
    })
    const run = await h.sync('issues')
    expect(run.done).toBe(true)
    const [first] = h.service.requestsTo('GET', '/repos/{owner}/{repo}/issues')
    expect(first?.query.has('since')).toBe(false)
  })
})

it('keeps a pasted token out of the error when it is not a header value', async () => {
  const spec = connector.auth[AUTH_INDEX.token] as TokenSpec
  const context: AuthContext = {
    secret: async () => '',
    // The real `fetch` stops at the header, before any request.
    fetch,
    redirectUri: '',
    settings: {},
  }
  const error: unknown = await Promise.resolve(
    spec.identify(context, { accessToken: 'ghp_fake\ntoken' }),
  ).catch((caught: unknown) => caught)
  expect(isBiscuitError(error, 'UPSTREAM')).toBe(true)
  expect(inspect(error, { depth: 10 })).not.toContain('ghp_fake')
})

it('reads the pull requests of a repository with issues turned off', async () => {
  const h = await harness(connector, {
    connection: installConnection,
    settings: { backfillDays: 0 },
    routes(service) {
      smallGithub(service)
      service.on('GET', '/repos/{owner}/{repo}/issues', () =>
        reply({ message: 'Issues has been disabled in this repository.' }, { status: 410 }),
      )
    },
    now,
  })
  const run = await h.sync('issues')
  const types = run.changes.map(change => change.op === 'upsert' && change.record.type)
  expect(types).toEqual(['pull_request'])
})

it('names a GraphQL answer about the rate limit RATE_LIMITED', async () => {
  const h = await harness(connector, {
    connection: installConnection,
    routes: service =>
      service.on('POST', '/graphql', () =>
        reply(
          { errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] },
          { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1796950800' } },
        ),
      ),
    now,
  })
  const error = await h
    .run('github.graphql.query', { query: '{ viewer { login } }' })
    .catch((caught: unknown) => caught)
  expect(isBiscuitError(error, 'RATE_LIMITED')).toBe(true)
  expect(error).toMatchObject({
    details: { rateLimit: { remaining: 0, resetAt: '2026-12-11T01:00:00.000Z' } },
  })
})

it.each([
  ['repo', '../user'],
  ['repo', 'octocat/..'],
  ['issue', '../user#1'],
  ['pull_request', 'octocat/.#1'],
  ['user', '..'],
  ['user', '.'],
])('sends no request for the %s %s', async (type, id) => {
  const h = await harness(connector, { connection: installConnection, routes: smallGithub, now })
  await h.biscuit.apply(h.connection, [{ op: 'refetch', ref: { connector: 'github', type, id } }])
  expect(h.service.requests).toEqual([])
})
