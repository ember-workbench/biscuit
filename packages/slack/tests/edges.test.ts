// The small branches: a value that is missing, or that has another type than the docs say.
import type {
  AuthContext,
  Credentials,
  HttpRequest,
  MirrorRecord,
  OAuth2Spec,
  RecordRef,
  SyncContext,
} from '@biscuit-ts/core'
import type { BiscuitError } from '@biscuit-ts/core'
import { describe, expect, it } from 'vitest'
import {
  applyReaction,
  channelRecord,
  checkSlackResponse,
  eventChanges,
  messageRecord,
  serializeArguments,
  slackAuth,
  slackCall,
  slackClassify,
  slackSync,
  slackWebhooks,
  threadRecord,
  userRecord,
} from '../src/index.js'
import { uploadFile } from '../src/upload.js'
import { NOW } from './helpers.js'

const now = (): Date => NOW
const [install, person, bot] = slackAuth({ now }) as [OAuth2Spec, OAuth2Spec, OAuth2Spec]
const ref = (type: string, id: string): RecordRef => ({ connector: 'slack', type, id })

/** An auth context whose `fetch` gives one answer. A text that is not JSON goes as it is. */
function auth(answer: unknown, status = 200): AuthContext {
  return {
    secret: async (name: string) => `secret-${name}`,
    fetch: (async () => {
      if (answer instanceof Error) throw answer
      const body = typeof answer === 'string' ? answer : JSON.stringify(answer)
      return new Response(body, { status })
    }) as typeof fetch,
    redirectUri: '',
    settings: {},
  }
}

type Answer = Record<string, unknown> | string

/** A sync context with one answer for each method. A text is an error code of Slack. */
function sync(answers: Record<string, Answer>, record?: MirrorRecord): SyncContext {
  return {
    connection: { account: 'T1', meta: {} },
    settings: {},
    record: async () => record,
    http: {
      request: async (request: HttpRequest) => {
        const answer = answers[request.url.replace('/api/', '')] ?? {}
        const data = typeof answer === 'string' ? { ok: false, error: answer } : answer
        return { status: 200, headers: new Headers(), data }
      },
    },
  } as unknown as SyncContext
}

const resource = (name: string) => slackSync({ now }).find(item => item.name === name)!

describe('the identity of an OAuth grant', () => {
  const identify = (spec: OAuth2Spec, token: Record<string, unknown>, answer: unknown = {}) =>
    spec.identify(auth(answer), token as never)

  it('names the enterprise of an org-wide install, and no workspace URL without a token', async () => {
    const token = {
      ok: true,
      is_enterprise_install: true,
      team: null,
      enterprise: { id: 'E1', name: 'Big' },
    }
    expect(await identify(install, token)).toEqual({
      account: 'E1',
      accountLabel: 'Big',
      meta: { enterpriseId: 'E1', enterpriseInstall: true },
    })
  })

  it('keeps the connect when auth.test fails', async () => {
    const token = { access_token: 'x', team: { id: 'T1' }, authed_user: { access_token: 'y' } }
    const same = { account: 'T1', meta: { teamId: 'T1' } }
    expect(await identify(install, token, new Error('down'))).toEqual(same)
    expect(await identify(person, token, { ok: false, url: 'https://a.slack.com/' })).toEqual(same)
  })

  it('refuses an answer that is a failure or that names no team', async () => {
    await expect(identify(install, { ok: false, error: 'bad code!' })).rejects.toThrow(
      'Slack refused the code exchange (bad_code_).',
    )
    await expect(identify(install, { ok: false })).rejects.toThrow('(unknown_error)')
    await expect(identify(install, { team: { id: '' } })).rejects.toThrow('names no team')
  })
})

describe('the credentials of an OAuth grant', () => {
  it('reads the token of the bot at the top, and of a person under authed_user', () => {
    const pair = { access_token: 'a', refresh_token: 'r', expires_in: '60' }
    const expiresAt = new Date(NOW.getTime() + 60_000).toISOString()
    const good = { accessToken: 'a', refreshToken: 'r', expiresAt }
    expect(install.credentials?.(pair)).toEqual({ ...good, tokenType: 'bot' })
    expect(person.credentials?.({ authed_user: pair })).toEqual({ ...good, tokenType: 'user' })
    expect(install.credentials?.({})).toEqual({ tokenType: 'bot' })
    expect(person.credentials?.({})).toEqual({ tokenType: 'user' })
    expect(() => person.credentials?.({ ok: false })).toThrow('code exchange')
  })
})

describe('the identity of a pasted token', () => {
  const identify = (answer: unknown, accessToken?: string, status?: number) =>
    bot.identify(auth(answer, status), { accessToken } as never)

  it('needs a token, a good answer and a team', async () => {
    await expect(identify({})).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(identify({}, '')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(identify(new Error('down'), 'x')).rejects.toThrow('gave no response to auth.test')
    await expect(identify('<html>', 'x')).rejects.toThrow('auth.test returned 200')
    await expect(identify({ ok: true }, 'x', 500)).rejects.toMatchObject({ status: 500 })
    await expect(identify({ ok: false, error: 'fatal_error' }, 'x')).rejects.toMatchObject({
      code: 'UPSTREAM',
    })
    await expect(identify({ ok: true }, 'x')).rejects.toThrow('names no team')
  })

  it('keeps only the texts and the flags that Slack gives', async () => {
    const answer = { ok: true, team_id: 'T1', enterprise_id: 'E1', is_enterprise_install: true }
    expect(await identify(answer, 'x')).toEqual({
      account: 'E1',
      meta: { teamId: 'T1', enterpriseId: 'E1', enterpriseInstall: true },
    })
  })
})

describe('the token refresh', () => {
  const old: Credentials = { accessToken: 'a', refreshToken: 'r', tokenType: 'bot' }
  const refresh = (answer: unknown, status = 200, credentials = old) =>
    person.refresh!(auth(answer, status), credentials)

  it('keeps the old values that the answer does not give', async () => {
    expect(await refresh({ access_token: 'b' })).toEqual({ ...old, accessToken: 'b' })
    const user = { access_token: 'c', refresh_token: 's', token_type: 'user', expires_in: 0 }
    expect(await refresh({ ok: true, authed_user: user })).toEqual({
      accessToken: 'c',
      refreshToken: 's',
      tokenType: 'user',
    })
  })

  it('needs a refresh token, an answer and an access token', async () => {
    await expect(refresh({}, 200, { accessToken: 'a' })).rejects.toMatchObject({
      code: 'NEEDS_REAUTH',
    })
    await expect(refresh(new Error('down'))).rejects.toMatchObject({ code: 'UPSTREAM' })
    await expect(refresh({ ok: true }, 429)).rejects.toMatchObject({ status: 429 })
    await expect(refresh({ ok: true })).rejects.toThrow('gave no access token')
    await expect(refresh('<html>', 400)).rejects.toThrow('(status_400)')
    await expect(refresh({ error: 'x' }, 400)).rejects.toMatchObject({ code: 'NEEDS_REAUTH' })
  })
})

describe('the answer of a call', () => {
  const check = (data: unknown, headers = {}): BiscuitError => {
    try {
      checkSlackResponse('slack.x', { status: 200, headers: new Headers(headers), data }, now)
    } catch (error) {
      return error as BiscuitError
    }
    throw new Error('no error')
  }

  it('gives the code, the scopes and at most ten short messages', () => {
    const messages = [1, 'a'.repeat(400), ...Array.from({ length: 12 }, () => 'b')]
    const error = check({
      ok: false,
      error: 'missing_scope',
      needed: 'chat:write',
      provided: '',
      response_metadata: { messages },
    })
    expect(error.message).toBe('slack.x: Slack answered "missing_scope". Needed: chat:write.')
    expect(error.details).toEqual({
      error: 'missing_scope',
      needed: 'chat:write',
      provided: 'unknown_error',
      messages: ['a'.repeat(300), ...Array.from({ length: 9 }, () => 'b')],
    })
    expect(check({ ok: false, response_metadata: { messages: [1] } }).details).toEqual({
      error: 'unknown_error',
    })
  })

  it('names a lost grant and a rate limit', () => {
    expect(check({ ok: false, error: 'token_revoked' }).code).toBe('NEEDS_REAUTH')
    const limited = { ok: false, error: 'rate_limited' }
    expect(check(limited).details).toEqual({ error: 'rate_limited', rateLimit: { remaining: 0 } })
    expect(check(limited, { 'retry-after': '2' }).details).toEqual({
      error: 'rate_limited',
      rateLimit: { remaining: 0, resetAt: new Date(NOW.getTime() + 2000).toISOString() },
      retryAfterSeconds: 2,
    })
  })

  it('makes a long or strange error code short and plain', () => {
    const error = check({ ok: false, error: 'a b'.repeat(40) })
    expect(error.details).toEqual({ error: 'a_b'.repeat(40).slice(0, 80) })
  })

  it('tells why Slack refused the token', () => {
    const revoked = { ok: false, error: 'token_revoked', needed: 'chat:write' }
    expect(check(revoked)).toMatchObject({
      status: 200,
      details: { error: 'token_revoked', needed: 'chat:write' },
    })
  })

  it('names the needed scope only for a missing scope that Slack names', () => {
    const shown = (data: object) => check({ ok: false, ...data }).message
    expect(shown({ error: 'missing_scope' })).not.toContain('Needed')
    expect(shown({ error: 'not_allowed', needed: 'chat:write' })).not.toContain('Needed')
  })

  it.each(['-5', 'soon', 'Infinity', '0'])('gives no wait for Retry-After: %s', wait => {
    const limited = { ok: false, error: 'ratelimited' }
    expect(check(limited, { 'retry-after': wait }).details).toEqual({
      error: 'ratelimited',
      rateLimit: { remaining: 0 },
    })
  })

  it.each([
    ['0', { kind: 'rate-limited', retryAfterSeconds: 0 }],
    ['-5', { kind: 'rate-limited' }],
    ['soon', { kind: 'rate-limited' }],
    ['Infinity', { kind: 'rate-limited' }],
  ])('tells the client the wait of Retry-After: %s', (wait, expected) => {
    const headers = new Headers({ 'retry-after': wait })
    const data = { ok: false, error: 'ratelimited' }
    expect(slackClassify({ status: 200, headers, data })).toEqual(expected)
  })

  it.each([
    ['a good answer that has an error text', { ok: true, error: 'ratelimited' }],
    ['an error that is not a text', { ok: false, error: ['ratelimited'] }],
    ['a failure with no error', { ok: false }],
    ['a list', [{ ok: false, error: 'ratelimited' }]],
    ['no body', null],
  ])('does not classify %s', (_name, data) => {
    expect(slackClassify({ status: 200, headers: new Headers(), data })).toBeUndefined()
  })

  it('names the method of a call that fails', async () => {
    const call = slackCall(sync({ 'users.info': 'fatal_error' }) as never, 'users.info')
    await expect(call).rejects.toThrow(/^slack\.users\.info: .*fatal_error/)
  })

  it('makes no form of an input that is not an object', () => {
    expect(serializeArguments('x')).toEqual({})
    expect(serializeArguments({ a: null, b: 0, c: false, d: [1] })).toEqual({
      b: 0,
      c: false,
      d: '[1]',
    })
  })
})

describe('the records of small answers', () => {
  it('maps a message with only a ts that is not a time', () => {
    expect(messageRecord({ ts: 'x', thread_ts: 'x' }, 'C1')).toEqual({
      connector: 'slack',
      type: 'message',
      id: 'C1:x',
      data: { ts: 'x', thread_ts: 'x', channel: 'C1' },
      text: '',
      scope: 'C1',
      shared: { type: 'message', body: '', thread: ref('thread', 'C1:x') },
    })
    expect(
      threadRecord({ ts: 'x', thread_ts: 'x', user: '', reply_users: ['U1', 2] }, 'C1'),
    ).toEqual({
      connector: 'slack',
      type: 'thread',
      id: 'C1:x',
      data: { channel: 'C1', thread_ts: 'x', user: '', reply_users: ['U1'] },
      text: '',
      scope: 'C1',
      shared: { type: 'thread', container: 'C1' },
    })
    expect(messageRecord({ ts: '1' }, '')).toBeUndefined()
    expect(threadRecord({ ts: '1', thread_ts: '1' }, '')).toBeUndefined()
    expect(messageRecord({ ts: '1', text: ` ${'a'.repeat(81)}` }, 'C1')?.title).toBe(
      `${'a'.repeat(79)}…`,
    )
  })

  it('maps a user and a channel with only an id', () => {
    expect(userRecord({ id: 'U1', updated: 0 })).toEqual({
      connector: 'slack',
      type: 'user',
      id: 'U1',
      data: { id: 'U1', updated: 0 },
      title: 'U1',
      text: 'U1',
      shared: { type: 'person', name: 'U1', bot: false },
    })
    expect(channelRecord({ id: 'C1', name: '', topic: 'x' })).toEqual({
      connector: 'slack',
      type: 'channel',
      id: 'C1',
      data: { id: 'C1', name: '', topic: 'x' },
      title: 'C1',
      text: 'C1',
      scope: 'C1',
    })
    expect(channelRecord({ id: '' })).toBeUndefined()
  })
})

describe('the sync', () => {
  const messages = resource('messages')
  const state = { v: 1, oldest: '5', started: 1000, listed: true, queue: ['C1', 'C2'] }
  const pull = async (value: object, answers: Record<string, Answer>) => {
    const page = await messages.pull(sync(answers), JSON.stringify(value))
    return page.done ? page : { ...page, cursor: JSON.parse(page.cursor!) as unknown }
  }
  const threads = { ...state, threads: ['1', '2'], historyDone: true }

  it('goes on after a thread or a channel that is gone', async () => {
    expect(await pull(threads, { 'conversations.replies': 'thread_not_found' })).toEqual({
      changes: [],
      done: false,
      cursor: { ...threads, threads: ['2'] },
    })
    const rest = { ...state, queue: ['C2'] }
    expect(await pull(threads, { 'conversations.replies': 'channel_not_found' })).toMatchObject({
      cursor: rest,
    })
    expect(await pull(state, { 'conversations.history': 'not_in_channel' })).toMatchObject({
      cursor: rest,
    })
  })

  it('stops at each other error', async () => {
    const error = { code: 'UPSTREAM' }
    await expect(pull(threads, { 'conversations.replies': 'fatal' })).rejects.toMatchObject(error)
    await expect(pull(state, { 'conversations.history': 'fatal' })).rejects.toMatchObject(error)
    await expect(
      resource('users').fetch!(sync({ 'users.info': 'fatal' }), ref('user', 'U1')),
    ).rejects.toMatchObject(error)
    await expect(
      messages.fetch!(sync({ 'conversations.history': 'fatal' }), ref('message', 'C1:1')),
    ).rejects.toMatchObject(error)
  })

  it('reads the replies only of a root that has some', async () => {
    const list = [
      { ts: '1', thread_ts: '1' },
      { ts: '2', thread_ts: '2', reply_count: 0 },
      { ts: '3', thread_ts: '1' },
      'x',
    ]
    const page = await pull(state, { 'conversations.history': { messages: list } })
    expect(page.cursor).toEqual({ ...state, threads: ['1'], historyDone: true })
    expect(await pull(state, {})).toMatchObject({ changes: [], cursor: { queue: ['C2'] } })
  })

  it('finds no record in an answer without it', async () => {
    const context = sync({})
    expect(await resource('users').fetch!(context, ref('user', 'U1'))).toBeUndefined()
    expect(await resource('channels').fetch!(context, ref('channel', 'C1'))).toBeUndefined()
    expect(await messages.fetch!(context, ref('message', 'C1:1'))).toBeUndefined()
    expect(slackSync()).toHaveLength(3)
  })
})

describe('the events', () => {
  const changes = (event: Record<string, unknown>, record?: Partial<MirrorRecord>) =>
    eventChanges(event, sync({}, record as MirrorRecord | undefined))

  it('gives no change for a message event with a missing part', async () => {
    expect(await changes({ type: 'message', channel: '' })).toEqual([])
    const deleted = { type: 'message', channel: 'C1', subtype: 'message_deleted' }
    expect(await changes({ ...deleted, deleted_ts: '' })).toEqual([])
    const both = [
      { op: 'delete', ref: ref('message', 'C1:1') },
      { op: 'delete', ref: ref('thread', 'C1:1') },
    ]
    expect(await changes({ ...deleted, deleted_ts: '1' })).toEqual(both)
    const previous_message = { thread_ts: '1' }
    expect(await changes({ ...deleted, deleted_ts: '1', previous_message })).toEqual(both)
    expect(await changes({ type: 'message', channel: 'C1', subtype: 'message_changed' })).toEqual(
      [],
    )
  })

  it('reads the message again when the mirror cannot apply a reaction', async () => {
    const item = { type: 'message', channel: 'C1', ts: '1' }
    const event = { type: 'reaction_added', reaction: 'tada', user: 'U1', item }
    const again = [{ op: 'refetch', ref: ref('message', 'C1:1') }]
    expect(await changes(event)).toEqual(again)
    expect(await changes(event, { data: { text: 'no ts' } })).toEqual(again)
    expect(await changes({ ...event, item: { ...item, type: 'file' } })).toEqual([])
    expect(await changes({ ...event, item: 'x' })).toEqual([])
    expect(await changes({ ...event, user: undefined })).toEqual([])
    expect(await changes({ ...event, item: { ...item, ts: '' } })).toEqual([])
  })

  it('counts a reaction one time for each user', () => {
    const tada = { name: 'tada', users: ['U1'], count: 1 }
    expect(applyReaction([tada], { name: 'tada', user: 'U1', added: true })).toEqual([tada])
    expect(
      applyReaction([{ name: 'tada', users: 'x', count: 'y' }, 'z'], {
        name: 'tada',
        user: 'U1',
        added: true,
      }),
    ).toEqual([tada])
    expect(applyReaction([tada], { name: 'tada', user: 'U2', added: false })).toEqual([tada])
  })

  it('gives no change for a channel or a user with no id', async () => {
    expect(await changes({ type: 'channel_archive', channel: {} })).toEqual([])
    expect(await changes({ type: 'member_joined_channel' })).toEqual([])
    const known = { data: { id: 'C1' } }
    expect(await changes({ type: 'channel_created', channel: 'C1' }, known)).toEqual([
      { op: 'refetch', ref: ref('channel', 'C1') },
    ])
    expect(await changes({ type: 'user_change', user: 'U1' })).toEqual([])
    expect(await changes({ type: 'team_join', user: {} })).toEqual([])
    expect(await changes({ type: 'channel_rename', channel: { id: 'C1' } })).toEqual([
      { op: 'refetch', ref: ref('channel', 'C1') },
    ])
  })

  it('finds no account in an envelope without a team', () => {
    const { account } = slackWebhooks()
    const of = (body: unknown) =>
      account!({ headers: {}, rawBody: JSON.stringify(body), query: {} } as never)
    expect(of([])).toBeUndefined()
    expect(of({ team_id: '' })).toBeUndefined()
    expect(of({ team_id: 'T1', authorizations: [{ is_enterprise_install: true }] })).toBe('T1')
  })
})

describe('slack.files.uploadV2', () => {
  const slot = { upload_url: 'https://files.slack.com/u', file_id: 'F1' }
  const run = (input: object, answer: Answer = slot) =>
    uploadFile.run(sync({ 'files.getUploadURLExternal': answer }) as never, input as never)

  it('needs bytes and an upload URL', async () => {
    await expect(run({ filename: 'a', content: '' })).rejects.toThrow('the file is empty')
    await expect(run({ filename: 'a', content: 'x' }, { ok: true })).rejects.toThrow(
      'gave no upload URL',
    )
    expect(await run({ filename: 'a', content_base64: 'aGVs\nbG8' })).toEqual({})
  })
})
