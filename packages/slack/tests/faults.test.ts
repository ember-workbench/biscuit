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
