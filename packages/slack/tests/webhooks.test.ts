import type { Change } from '@biscuit-ts/core'
import { isBiscuitError } from '@biscuit-ts/core'
import { harness, webhookRequest, type Harness } from '@biscuit-ts/test-support'
import { describe, expect, it } from 'vitest'
import {
  applyReaction,
  createSlack,
  EVENT_SUBSCRIPTIONS,
  slackSignature,
  slackWebhooks,
} from '../src/index.js'
import {
  connectionMeta,
  EVENT_NAMES,
  eventFixture,
  NOW,
  SIGNING_SECRET,
  slackRoutes,
  TEAM,
  THREAD_ROOT,
} from './helpers.js'

const now = (): Date => NOW
const connector = createSlack({ now })
const spec = slackWebhooks({ now })
const timestamp = String(Math.floor(NOW.getTime() / 1000))

const authContext = {
  secret: async (name: string): Promise<string> => {
    if (name !== 'signingSecret') throw new Error(`unexpected secret ${name}`)
    return SIGNING_SECRET
  },
  fetch: (() => {
    throw new Error('no network')
  }) as unknown as typeof fetch,
  redirectUri: '',
  settings: {},
}

function signed(body: unknown, options: { secret?: string; at?: string } = {}) {
  const rawBody = JSON.stringify(body)
  const at = options.at ?? timestamp
  return {
    rawBody,
    query: {},
    headers: {
      'x-slack-request-timestamp': at,
      'x-slack-signature': slackSignature(options.secret ?? SIGNING_SECRET, at, rawBody),
    },
  }
}

const make = (): Promise<Harness> =>
  harness(connector, {
    connection: { account: TEAM, meta: connectionMeta },
    secrets: { signingSecret: SIGNING_SECRET },
    routes: slackRoutes,
    now,
  })

async function deliver(h: Harness, name: string): Promise<{ status: number; body: string }> {
  return h.deliver(signed(eventFixture(name).body))
}

const stored = (h: Harness, type: string, id: string) =>
  h.biscuit.get({ connector: 'slack', type, id }, h.caller)

describe('verify', () => {
  it('computes the signature of the Slack docs: v0= and HMAC-SHA256 of v0:<ts>:<body>', () => {
    // The same scheme as the test kit, which was written apart from this package.
    const request = webhookRequest('slack', { secret: 's3cret', body: '{"a":1}', timestamp: NOW })
    expect(slackSignature('s3cret', request.headers['x-slack-request-timestamp']!, '{"a":1}')).toBe(
      request.headers['x-slack-signature'],
    )
    expect(slackSignature('k', '1', 'b')).toMatch(/^v0=[0-9a-f]{64}$/)
  })

  it('accepts a good signature, with header names in any case', async () => {
    const request = signed(eventFixture('message').body)
    await expect(spec.verify(request, authContext)).resolves.toBeUndefined()
    const upper = {
      ...request,
      headers: {
        'X-Slack-Request-Timestamp': timestamp,
        'X-Slack-Signature': request.headers['x-slack-signature'],
      },
    }
    await expect(spec.verify(upper, authContext)).resolves.toBeUndefined()
  })

  it.each([
    ['another secret', () => signed({ a: 1 }, { secret: 'wrong' })],
    ['a changed body', () => ({ ...signed({ a: 1 }), rawBody: '{"a":2}' })],
    ['no headers', () => ({ ...signed({ a: 1 }), headers: {} })],
    ['a timestamp of six minutes ago', () => signed({ a: 1 }, { at: String(+timestamp - 360) })],
    ['a timestamp six minutes ahead', () => signed({ a: 1 }, { at: String(+timestamp + 360) })],
    [
      'a timestamp that is not a number',
      () => ({
        ...signed({ a: 1 }),
        headers: { ...signed({ a: 1 }).headers, 'x-slack-request-timestamp': 'soon' },
      }),
    ],
    [
      'a signature of another length',
      () => ({
        ...signed({ a: 1 }),
        headers: { ...signed({ a: 1 }).headers, 'x-slack-signature': 'v0=abc' },
      }),
    ],
  ])('refuses %s', async (_name, request) => {
    const error = await spec.verify(request(), authContext).catch((caught: unknown) => caught)
    expect(isBiscuitError(error, 'WEBHOOK_SIGNATURE')).toBe(true)
  })

  it('accepts a timestamp inside the five-minute window', async () => {
    const request = signed({ a: 1 }, { at: String(+timestamp - 290) })
    await expect(spec.verify(request, authContext)).resolves.toBeUndefined()
  })

  it('answers the url_verification challenge, only with a good signature', async () => {
    // Hand-made from the Slack docs: { token, challenge, type }.
    const body = { token: 'legacy', challenge: 'c-123', type: 'url_verification' }
    expect(await spec.verify(signed(body), authContext)).toEqual({
      response: { status: 200, body: 'c-123', contentType: 'text/plain' },
    })
    const h = await make()
    expect(await h.deliver(signed(body))).toMatchObject({ status: 200, body: 'c-123' })
    expect(await h.deliver(signed(body, { secret: 'wrong' }))).toMatchObject({ status: 401 })
  })
})

describe('delivery id and account', () => {
  it('uses event_id and team_id', () => {
    const request = signed(eventFixture('message').body)
    expect(spec.deliveryId?.(request)).toBe('Ev0MESSAGE')
    expect(spec.account(request)).toBe(TEAM)
  })

  it('uses the enterprise id for an org-wide install', () => {
    const body = {
      ...eventFixture('message').body,
      enterprise_id: 'E0ORG',
      authorizations: [{ enterprise_id: 'E0ORG', team_id: TEAM, is_enterprise_install: true }],
    }
    expect(spec.account(signed(body))).toBe('E0ORG')
  })

  it('gives nothing for a body that is not an event', () => {
    const request = { ...signed({}), rawBody: 'payload=%7B%7D' }
    expect(spec.deliveryId?.(request)).toBeUndefined()
    expect(spec.account(request)).toBeUndefined()
  })

  it('applies a resent event one time', async () => {
    const h = await make()
    expect(await deliver(h, 'message')).toMatchObject({ status: 200, body: 'OK' })
    expect(await deliver(h, 'message')).toMatchObject({ body: 'Duplicate delivery' })
  })

  it('ignores an event of a team with no connection', async () => {
    const h = await make()
    const body = { ...eventFixture('message').body, team_id: 'T0OTHER' }
    expect(await h.deliver(signed(body))).toMatchObject({ status: 200, body: 'No connection' })
  })
})

describe('events (fixtures from the java-slack-sdk samples)', () => {
  it('labels each fixture as a vendor sample', () => {
    for (const name of EVENT_NAMES) {
      const fixture = eventFixture(name)
      expect(fixture.source.kind, name).toBe('vendor-sdk')
      expect(fixture.source.from, name).toContain('java-slack-sdk')
    }
  })

  it('covers each subscribed event type', () => {
    const types = new Set(EVENT_NAMES.map(name => String(eventFixture(name).body.event['type'])))
    for (const subscription of EVENT_SUBSCRIPTIONS) {
      expect(types.has(subscription.split('.')[0]!), subscription).toBe(true)
    }
  })

  it('message: writes the message, and finds the permalink in its text', async () => {
    const h = await make()
    await deliver(h, 'message')
    const record = await stored(h, 'message', 'C0GENERAL:1765411200.000100')
    expect(record).toMatchObject({
      scope: 'C0GENERAL',
      url: 'https://acme.slack.com/archives/C0GENERAL/p1765411200000100',
      shared: { type: 'message', author: { id: 'U0ADA' } },
    })
    const links = await h.biscuit.links(
      { connector: 'slack', type: 'message', id: 'C0GENERAL:1765411200.000100' },
      h.caller,
    )
    expect(links).toEqual([])
    const all = await h.store.links(h.caller.tenant, {
      connector: 'slack',
      type: 'message',
      id: 'C0GENERAL:1765411200.000100',
    })
    expect(all.map(link => link.to.id)).toContain('C0DEV:1765400000.000100')
  })

  it('thread reply: writes the reply and reads the root and the thread again', async () => {
    const h = await make()
    await deliver(h, 'message-thread-reply')
    expect(await stored(h, 'message', 'C0GENERAL:1765411260.000200')).toMatchObject({
      text: 'Thanks!',
      shared: { thread: { type: 'thread', id: `C0GENERAL:${THREAD_ROOT}` } },
    })
    // The refetch changes read the root from the fake API.
    expect(await stored(h, 'thread', `C0GENERAL:${THREAD_ROOT}`)).toMatchObject({
      data: { reply_count: 2 },
    })
    expect(await stored(h, 'message', `C0GENERAL:${THREAD_ROOT}`)).toBeDefined()
  })

  it('message_changed: writes the new text, and the thread of a root', async () => {
    const h = await make()
    await deliver(h, 'message')
    await deliver(h, 'message-changed')
    expect(await stored(h, 'message', 'C0GENERAL:1765411200.000100')).toMatchObject({
      text: 'The deploy is done and checked.',
      updatedAt: '2025-12-11T00:01:40.000Z',
    })
    expect(await stored(h, 'thread', 'C0GENERAL:1765411200.000100')).toMatchObject({
      data: { reply_count: 1 },
    })
  })

  it('message_deleted: removes the message', async () => {
    const h = await make()
    await deliver(h, 'message-thread-reply')
    expect(await stored(h, 'message', 'C0GENERAL:1765411260.000200')).toBeDefined()
    await deliver(h, 'message-deleted')
    expect(await stored(h, 'message', 'C0GENERAL:1765411260.000200')).toBeUndefined()
  })

  it('reaction_added and reaction_removed: change the reactions of the stored message', async () => {
    const h = await make()
    await deliver(h, 'message')
    await deliver(h, 'reaction-added')
    const id = 'C0GENERAL:1765411200.000100'
    expect(await stored(h, 'message', id)).toMatchObject({
      data: { reactions: [{ name: 'tada', users: ['U0GRACE'], count: 1 }] },
    })
    await deliver(h, 'reaction-removed')
    expect((await stored(h, 'message', id))?.data).toMatchObject({ reactions: [] })
    expect(h.service.requests).toHaveLength(0)
  })

  it('reaction_added on a message that is not in the mirror: reads the message', async () => {
    const h = await make()
    await deliver(h, 'reaction-added')
    expect(await stored(h, 'message', 'C0GENERAL:1765411200.000100')).toBeDefined()
    expect(h.service.requests.map(request => request.path)).toEqual(['/api/conversations.history'])
  })

  it('channel_created: writes the channel of the event', async () => {
    const h = await make()
    await deliver(h, 'channel-created')
    expect(await stored(h, 'channel', 'C0NEW')).toMatchObject({ title: '#launch', scope: 'C0NEW' })
    expect(h.service.requests).toHaveLength(0)
  })

  it('channel_rename, channel_archive, channel_unarchive: change the stored channel', async () => {
    const h = await make()
    await h.sync('channels')
    h.service.reset()
    await deliver(h, 'channel-rename')
    expect(await stored(h, 'channel', 'C0GENERAL')).toMatchObject({
      title: '#announcements',
      data: { topic: { value: 'Company news' } },
    })
    await deliver(h, 'channel-archive')
    expect((await stored(h, 'channel', 'C0GENERAL'))?.data).toMatchObject({ is_archived: true })
    await deliver(h, 'channel-unarchive')
    expect((await stored(h, 'channel', 'C0GENERAL'))?.data).toMatchObject({
      is_archived: false,
      name: 'announcements',
    })
    expect(h.service.requests).toHaveLength(0)
  })

  it('a channel event for a channel that is not in the mirror: reads the channel', async () => {
    const h = await make()
    await deliver(h, 'channel-archive')
    expect(await stored(h, 'channel', 'C0GENERAL')).toMatchObject({ title: '#general' })
    expect(h.service.requests.map(request => request.path)).toEqual(['/api/conversations.info'])
  })

  it('member_joined_channel: reads the channel again', async () => {
    const h = await make()
    await h.sync('channels')
    expect(await stored(h, 'channel', 'C0GENERAL')).toMatchObject({ title: '#general' })
    h.service.reset()
    await deliver(h, 'member-joined-channel')
    expect(h.service.requests.map(request => request.path)).toEqual(['/api/conversations.info'])
    expect(await stored(h, 'channel', 'C0GENERAL')).toMatchObject({ title: '#general' })
  })

  it('user_change and team_join: write the person', async () => {
    const h = await make()
    await deliver(h, 'user-change')
    await deliver(h, 'team-join')
    expect(await stored(h, 'user', 'U0ADA')).toMatchObject({
      shared: { type: 'person', name: 'Ada Lovelace', email: 'ada@acme.test' },
    })
    expect(await stored(h, 'user', 'U0GRACE')).toMatchObject({ title: 'Grace Hopper' })
  })

  it('gives no change for an event type with no rule', async () => {
    const h = await make()
    const changes: readonly Change[] = await spec.changes(
      signed({ type: 'event_callback', team_id: TEAM, event: { type: 'app_home_opened' } }),
      h.biscuit.context(h.connection),
    )
    expect(changes).toEqual([])
    const other = await spec.changes(
      { ...signed({}), rawBody: 'payload=x' },
      h.biscuit.context(h.connection),
    )
    expect(other).toEqual([])
  })
})

describe('applyReaction', () => {
  const tada = { name: 'tada', users: ['U1'], count: 1 }
  it('adds, counts and removes', () => {
    expect(applyReaction(undefined, { name: 'tada', user: 'U1', added: true })).toEqual([tada])
    expect(applyReaction([tada], { name: 'tada', user: 'U2', added: true })).toEqual([
      { name: 'tada', users: ['U1', 'U2'], count: 2 },
    ])
    expect(applyReaction([tada], { name: 'tada', user: 'U1', added: true })).toEqual([tada])
    expect(applyReaction([tada], { name: 'tada', user: 'U1', added: false })).toEqual([])
    expect(applyReaction([tada], { name: 'eyes', user: 'U1', added: false })).toEqual([tada])
  })
})
