import { isBiscuitError } from '@biscuit-ts/core'
import { FAKE_ACCESS_TOKEN, FAKE_REFRESH_TOKEN, harness, reply } from '@biscuit-ts/test-support'
import { describe, expect, it } from 'vitest'
import {
  channelRecord,
  checkSlackResponse,
  createSlack,
  references,
  slack,
  slackRateLimit,
  userRecord,
} from '../src/index.js'
import { connectionMeta, NOW, slackRoutes, TEAM } from './helpers.js'

const now = (): Date => NOW
const connector = createSlack({ now })
const connection = { account: TEAM, meta: connectionMeta }
/** A count of seconds that no JavaScript date can hold. */
const HUGE = 1e30

const caught = async (run: () => unknown): Promise<unknown> => {
  try {
    await run()
  } catch (error) {
    return error
  }
  return undefined
}

describe('a time that no date can hold', () => {
  const headers = new Headers({ 'retry-after': String(HUGE) })

  it('is still a rate limit', async () => {
    const error = await caught(() =>
      checkSlackResponse('slack.x', {
        status: 200,
        headers,
        data: { ok: false, error: 'ratelimited' },
      }),
    )
    expect(isBiscuitError(error, 'RATE_LIMITED')).toBe(true)
    expect(error).toMatchObject({ details: { rateLimit: { remaining: 0 } } })
    expect(slackRateLimit({ status: 429, headers }, now)).toEqual({ remaining: 0 })
  })

  it('gives a token with no expiry', () => {
    const spec = slack.auth[0]
    const token = { ok: true, access_token: 'xoxb-fake', expires_in: HUGE }
    expect(spec?.type === 'oauth2' && spec.credentials?.(token)).toEqual({
      accessToken: 'xoxb-fake',
      tokenType: 'bot',
    })
  })

  it('gives a record with no update time', () => {
    expect(userRecord({ id: 'U1', updated: HUGE })?.updatedAt).toBeUndefined()
    expect(channelRecord({ id: 'C1', updated: HUGE })?.updatedAt).toBeUndefined()
  })

  it('reads the whole history when the backfill starts before 1970', async () => {
    const h = await harness(connector, {
      connection,
      routes: slackRoutes,
      settings: { backfillDays: 1e12 },
      now,
    })
    await h.sync('messages')
    const read = h.service.requests.find(request => request.path === '/api/conversations.history')
    expect(read?.body).toMatchObject({ oldest: '0' })
  })
})

describe('a token refresh that fails for a time', () => {
  it.each([
    ['ratelimited', { ok: false, error: 'ratelimited' }],
    ['internal_error', { ok: false, error: 'internal_error' }],
    ['service_unavailable', { ok: false, error: 'service_unavailable' }],
    ['an answer that is not JSON', reply('<html>Down</html>', { status: 200 })],
  ])('keeps the connection: %s', async (_name, answer) => {
    const h = await harness(connector, {
      connection: { account: TEAM, kind: 'install', meta: { authIndex: 0 } },
      credentials: {
        accessToken: FAKE_ACCESS_TOKEN,
        refreshToken: FAKE_REFRESH_TOKEN,
        expiresAt: new Date(NOW.getTime() - 1000).toISOString(),
      },
      routes: service => service.on('POST', '/api/oauth.v2.access', () => answer),
      now,
    })
    const error = await caught(() => h.run('slack.auth.test', {}))
    expect(isBiscuitError(error, 'UPSTREAM')).toBe(true)
    const { status } = await h.biscuit.connections.get(h.caller, h.connection.id)
    expect(status).not.toBe('needs-reauth')
  })
})

describe('a token refresh with no time that a date can hold', () => {
  it.each([undefined, HUGE])('does not keep the time of the old token: %s', async expires_in => {
    const spec = connector.auth[0]
    const token = { ok: true, access_token: 'xoxb-new', refresh_token: 'xoxe-new', expires_in }
    const context = {
      secret: async (name: string) => name,
      fetch: async () => Response.json(token),
      redirectUri: '',
      settings: {},
    }
    const old = { accessToken: 'xoxb-old', refreshToken: 'xoxe-old', expiresAt: '2020-01-01' }
    expect(await (spec?.type === 'oauth2' && spec.refresh?.(context, old))).toEqual({
      accessToken: 'xoxb-new',
      refreshToken: 'xoxe-new',
    })
  })
})

describe('slack.files.uploadV2', () => {
  it.each(['data:text/plain;base64,aGVsbG8=', 'hello, world', 'aGVsbG8=aGVsbG8=', 'hello'])(
    'refuses a text that is not base64: %s',
    async text => {
      const h = await harness(slack, { connection })
      const input = { filename: 'a.txt', content_base64: text }
      const error = await caught(() => h.run('slack.files.uploadV2', input))
      expect(isBiscuitError(error, 'INVALID_INPUT')).toBe(true)
      expect(h.service.requests).toHaveLength(0)
    },
  )
})

describe('the references', () => {
  it.each(['<#CAA|', '<@UAA|'])('read a long text of %s in a short time', part => {
    const text = part.repeat(60_000)
    const started = performance.now()
    for (const { pattern } of references) for (const match of text.matchAll(pattern)) void match
    expect(performance.now() - started).toBeLessThan(1000)
  })
})
