// The small branches: a value that is missing, or that has another type than the schema says.
import type {
  ActionContext,
  AuthContext,
  Connection,
  CustomAuthSpec,
  HttpRequest,
  Json,
  OAuth2Spec,
  RecordRef,
  SyncContext,
  TokenSpec,
} from '@biscuit-ts/core'
import { BiscuitError } from '@biscuit-ts/core'
import { describe, expect, it } from 'vitest'
import {
  commentRef,
  githubAuth,
  githubHosts,
  githubRateLimit,
  githubReferences,
  githubSync,
  githubWebhooks,
  graphqlActions,
  issueCommentRecord,
  issueRecord,
  pullRecord,
  repoRecord,
  reviewCommentRecord,
  reviewRecord,
  userRecord,
} from '../src/base.js'
import { testKeyPair } from './helpers.js'

const now = (): Date => new Date('2026-12-11T00:00:00Z')
const { privateKey } = testKeyPair()
const [oauth, install, pasted] = githubAuth({ now }) as [OAuth2Spec, CustomAuthSpec, TokenSpec]
const ref = (type: string, id: string): RecordRef => ({ connector: 'github', type, id })

type Answers = Record<string, unknown>

/** An auth context with one answer for each path. A number is a status. */
function auth(answers: Answers, settings: Record<string, Json> = {}): AuthContext {
  return {
    secret: async (name: string) => (name === 'privateKey' ? privateKey : name),
    fetch: (async (url: string) => {
      const answer = answers[new URL(url).pathname] ?? {}
      if (typeof answer === 'number') return new Response('', { status: answer })
      return new Response(typeof answer === 'string' ? answer : JSON.stringify(answer))
    }) as unknown as typeof fetch,
    redirectUri: '',
    settings,
  }
}

describe('the grant of a person', () => {
  it('needs an object, a login and a token', async () => {
    const identify = (user: unknown, accessToken = 'x') =>
      pasted.identify(auth({ '/user': user }), { accessToken })
    await expect(identify('<html>')).rejects.toThrow('GitHub sent no JSON object for /user.')
    await expect(identify({ id: 1 })).rejects.toThrow('GitHub sent no login.')
    await expect(identify({}, '')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    expect(await identify({ login: 'ada', name: '' })).toEqual({
      account: 'ada',
      accountLabel: 'ada',
      meta: {},
    })
    await expect(oauth.identify(auth({}), {} as never)).rejects.toThrow('The token is missing.')
  })

  it('reads a token answer with the least it can have', async () => {
    expect(oauth.credentials?.({ access_token: 'x', expires_in: 0 })).toEqual({
      accessToken: 'x',
      tokenType: 'bearer',
    })
    expect(() => oauth.credentials?.({})).toThrow('no_access_token')
    const old = { accessToken: 'x', refreshToken: 'r', extra: { a: '1' } }
    const url = '/login/oauth/access_token'
    expect(
      await oauth.refresh?.(auth({ [url]: { access_token: 'y', token_type: 'z' } }), old),
    ).toEqual({ accessToken: 'y', refreshToken: 'r', extra: { a: '1' }, tokenType: 'z' })
    await expect(oauth.refresh?.(auth({}), { accessToken: 'x' })).rejects.toMatchObject({
      code: 'NEEDS_REAUTH',
    })
  })
})

describe('the install of an app', () => {
  const token = '/login/oauth/access_token'
  const app = '/app/installations/7'
  const complete = (answers: Answers, params: Record<string, string> = {}, open = true) =>
    install.complete(auth(answers, { allowUnverifiedInstall: open }), {
      installation_id: '7',
      ...params,
    })

  it('keeps an installation with no account and no permissions', async () => {
    const answers = { [app]: {}, [`${app}/access_tokens`]: { token: 't' } }
    expect(await complete(answers)).toEqual({
      credentials: { accessToken: 't', tokenType: 'bearer' },
      identity: { account: '7', scopes: [], meta: { installationId: 7 } },
    })
    await expect(complete({ [app]: {} })).rejects.toThrow('GitHub sent no installation token.')
  })

  it('refuses a code that GitHub does not accept, and a list with no installation', async () => {
    const list = '/user/installations'
    await expect(complete({}, { code: 'c' })).rejects.toThrow('did not accept the code')
    const none = 'This person cannot reach'
    await expect(complete({ [token]: { access_token: 'x' } }, { code: 'c' })).rejects.toThrow(none)
    const full = { installations: Array.from({ length: 100 }, (_, id) => ({ id: id + 100 })) }
    await expect(
      complete({ [token]: { access_token: 'x' }, [list]: full }, { code: 'c' }),
    ).rejects.toThrow(none)
  })

  it('says why a callback is not good', async () => {
    const answers = {}
    await expect(complete(answers, { installation_id: 'x' })).rejects.toThrow('no installation_id')
    await expect(
      complete(answers, { installation_id: '', setup_action: 'request' }),
    ).rejects.toThrow('waits for an owner')
    await expect(complete(answers, {}, false)).rejects.toThrow('has no code')
    const connection = { account: 'ada', meta: {} } as unknown as Connection
    await expect(
      install.refresh?.(auth({}), connection, { accessToken: 'x' }),
    ).rejects.toMatchObject({
      code: 'NEEDS_REAUTH',
    })
  })
})

describe('a GraphQL action', () => {
  const [query] = graphqlActions()
  const run = (value: unknown, data?: unknown) => {
    const requests: HttpRequest[] = []
    const context = {
      settings: {},
      signal: new AbortController().signal,
      http: {
        request: async (request: HttpRequest) => {
          requests.push(request)
          return { status: 200, headers: new Headers(), data }
        },
      },
    } as unknown as ActionContext
    return { requests, answer: Promise.resolve(query!.run(context, value)) }
  }

  it('needs a document', async () => {
    await expect(run(undefined).answer).rejects.toThrow('must be a GraphQL document')
    await expect(run({ query: ' ' }).answer).rejects.toThrow('must be a GraphQL document')
    await expect(run({ query: 'fragment A on B { c }' }).answer).rejects.toThrow('has no operation')
    await expect(run({ query: 'subscription { a }' }).answer).rejects.toThrow('over HTTP')
  })

  it('sends the name of the operation and the signal, and accepts an empty answer', async () => {
    const { requests, answer } = run({ query: 'query A { b }', operationName: 'A' })
    expect(await answer).toBeUndefined()
    expect(requests).toMatchObject([
      {
        json: { query: 'query A { b }', operationName: 'A' },
        signal: expect.anything() as unknown,
      },
    ])
  })

  it('gives the type and the path of each error', async () => {
    const errors = ['x', { message: 'no', type: 'NOT_FOUND', path: ['a', 0] }]
    await expect(run({ query: '{ a }' }, { errors }).answer).rejects.toMatchObject({
      code: 'UPSTREAM',
      details: {
        errors: [{ message: 'Unknown error' }, { message: 'no', type: 'NOT_FOUND', path: 'a.0' }],
      },
    })
    const limited = { errors: [{ type: 'RATE_LIMITED' }] }
    await expect(run({ query: '{ a }' }, limited).answer).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      details: { errors: [{ message: 'Unknown error', type: 'RATE_LIMITED' }] },
    })
  })
})

describe('the records of small answers', () => {
  const base = { connector: 'github', data: expect.anything() as unknown }

  it('maps a repository and a user with only their names', () => {
    expect(repoRecord({ name: 'R', full_name: 'O/R', pushed_at: 'p', private: true })).toEqual({
      ...base,
      type: 'repo',
      id: 'o/r',
      title: 'O/R',
      text: 'O/R',
      updatedAt: 'p',
      scope: 'O/R',
      shared: { type: 'repo', name: 'R', fullName: 'O/R', private: true },
    })
    expect(repoRecord({ name: 'R', full_name: 'O/R' })).not.toHaveProperty('updatedAt')
    expect(userRecord({ login: 'Ada', type: 'Bot' })).toEqual({
      ...base,
      type: 'user',
      id: 'ada',
      title: 'Ada',
      text: 'Ada',
      shared: { type: 'person', name: 'Ada', handle: 'Ada', bot: true },
    })
  })

  it('maps an issue with only a number, a title and a state', () => {
    const issue = { number: 1, title: 'T', state: 'closed' }
    const labels = ['a', '', {}, { name: 'b' }]
    expect(issueRecord(issue, 'O/R')).toEqual({
      ...base,
      type: 'issue',
      id: 'o/r#1',
      title: 'T',
      text: 'T',
      scope: 'O/R',
      shared: {
        type: 'work-item',
        title: 'T',
        key: '#1',
        state: 'done',
        stateLabel: 'closed',
        kind: 'issue',
        repo: ref('repo', 'o/r'),
      },
    })
    const user = { login: '' }
    const more = { ...issue, labels, assignees: [user], user, state_reason: 'duplicate' }
    expect(issueRecord(more, 'O/R').shared).toMatchObject({
      labels: ['a', 'b'],
      state: 'cancelled',
      stateLabel: 'closed (duplicate)',
    })
    expect(issueRecord({ ...issue, labels: 'x' as never }, 'O/R').shared).not.toHaveProperty(
      'labels',
    )
  })

  it.each([
    [{ state: 'open' }, 'open', 'open'],
    [{ state: 'open', draft: true, merged: true }, 'open', 'draft'],
    [{ state: 'closed', merged: true }, 'done', 'merged'],
    [{ state: 'closed', merged_at: 'm' }, 'done', 'merged'],
    [{ state: 'closed', pull_request: { merged_at: 'm' } }, 'done', 'merged'],
    [{ state: 'closed', merged: false }, 'cancelled', 'closed'],
  ])('gives the state of the pull request %j', (over, state, stateLabel) => {
    const pull = { number: 1, title: 'T', ...over }
    expect(pullRecord(pull, 'O/R').shared).toMatchObject({ state, stateLabel })
  })

  it('finds the parent of a comment in the API URL, then in the web URL', () => {
    const web = 'https://github.com/O/R/pull/3#x'
    const api = 'https://api.github.com/repos/A/B'
    expect(issueCommentRecord({ id: 1, html_url: web })).toEqual({
      ...base,
      type: 'issue_comment',
      id: 'o/r#issuecomment-1',
      title: 'Comment on O/R#3',
      text: '',
      url: web,
      scope: 'O/R',
      shared: { type: 'message', body: '', thread: ref('pull_request', 'o/r#3') },
    })
    expect(issueCommentRecord({ id: 1, issue_url: `${api}/issues/4` }).shared).toMatchObject({
      thread: ref('issue', 'a/b#4'),
    })
    expect(reviewCommentRecord({ id: 1, html_url: web }).title).toBe('Review comment on O/R#3')
    const review = { id: 1, pull_request_url: `${api}/pulls/5` }
    expect(reviewRecord(review)).toMatchObject({
      id: 'a/b#5-pullrequestreview-1',
      title: 'Review on A/B#5',
    })
    expect(() => reviewRecord({ id: 1 }, { repo: 'O/R' })).toThrow('the pull request number')
    expect(() => issueCommentRecord({ id: 1 }, { repo: 'O/R' })).toThrow('the issue number')
    expect(() => commentRef('pull_request_review', 'O/R', 1)).toThrow('needs its pull request')
  })

  it('reads the hosts, the references and the limits', () => {
    expect(githubHosts('https://api.github.com/')).toEqual(githubHosts())
    const texts = ['https://github.com/o/r.git/issues/1', 'o/..#1']
    const found = githubReferences().flatMap(({ pattern, resolve }) =>
      texts.flatMap(text =>
        [...text.matchAll(pattern)].map(match => resolve(match as RegExpExecArray)),
      ),
    )
    expect(found.every(item => item === undefined)).toBe(true)
    const headers = new Headers({ 'x-ratelimit-limit': 'x', 'x-ratelimit-reset': '0' })
    expect(githubRateLimit({ status: 200, headers })).toEqual({
      resetAt: '1970-01-01T00:00:00.000Z',
    })
  })
})

describe('the sync', () => {
  /** A sync context with one answer for each path. A number is a status. */
  function sync(answers: Answers, connection: object = { kind: 'user', meta: {} }) {
    const requests: string[] = []
    const context = {
      connection,
      settings: { backfillDays: 0 },
      signal: new AbortController().signal,
      http: {
        request: async ({ url }: HttpRequest) => {
          requests.push(url)
          const data = answers[url]
          if (typeof data === 'number') {
            throw new BiscuitError('UPSTREAM', 'no', { status: data })
          }
          return { status: 200, headers: new Headers(), data }
        },
      },
    } as unknown as SyncContext
    return { context, requests }
  }
  const resource = (name: string) => githubSync({ now }).find(item => item.name === name)!
  const restart = { done: true, nextPoll: '{"v":1}' }

  it('reads each type of record again, or finds nothing', async () => {
    const { fetch } = resource('issues')
    const read = (type: string, id: string, answers: Answers = {}) =>
      fetch!(sync(answers).context, ref(type, id))
    const web = 'https://github.com/o/r/pull/3#x'
    for (const [type, id, url] of [
      ['repo', 'o/r', '/repos/o/r'],
      ['user', 'ada', '/users/ada'],
      ['issue', 'o/r#1', '/repos/o/r/issues/1'],
      ['pull_request', 'o/r#1', '/repos/o/r/pulls/1'],
      ['issue_comment', 'o/r#issuecomment-1', '/repos/o/r/issues/comments/1'],
      ['pull_request_review_comment', 'o/r#discussion_r1', '/repos/o/r/pulls/comments/1'],
      ['pull_request_review', 'o/r#2-pullrequestreview-1', '/repos/o/r/pulls/2/reviews/1'],
    ] as const) {
      const native = {
        ...{ id: 1, number: 1, title: 'T', state: 'open', html_url: web },
        ...{ login: 'ada', name: 'r', full_name: 'o/r' },
      }
      expect(await read(type, id, { [url]: native }), type).toMatchObject({ type, id })
      expect(await read(type, id, { [url]: 404 }), type).toBeUndefined()
      await expect(read(type, id, { [url]: 500 }), type).rejects.toMatchObject({ status: 500 })
      if (id.includes('#')) expect(await read(type, 'o/r#x'), type).toBeUndefined()
    }
    const pull = { number: 1, title: 'T', state: 'open', pull_request: {} }
    expect(await read('issue', 'o/r#1', { '/repos/o/r/issues/1': pull })).toBeUndefined()
    expect(await read('issue', 'x')).toBeUndefined()
    expect(await read('constructor', 'o/r#1')).toBeUndefined()
  })

  it('ends a pass with no repository, and a list that is not a list', async () => {
    const page = await resource('issues').pull(sync({ '/user/repos': 'x' }).context, undefined)
    expect(page).toEqual({
      changes: [],
      done: true,
      nextPoll: '{"v":1,"since":"2026-12-10T23:59:00.000Z"}',
    })
    const state = { v: 1, started: now().toISOString(), rp: 2, last: true, names: [], i: 0 }
    const { context, requests } = sync({})
    expect((await resource('issues').pull(context, JSON.stringify(state))).done).toBe(true)
    expect(requests).toEqual([])
  })

  it('reads the user of an install, or nobody', async () => {
    const users = resource('users')
    const pull = (meta: object, answers: Answers = {}) =>
      users.pull(sync(answers, { kind: 'install', meta }).context, undefined)
    expect(await pull({})).toEqual({ changes: [], ...restart })
    expect(await pull({ login: 'ada' }, { '/users/ada': 404 })).toEqual({ changes: [], ...restart })
    expect(await pull({ login: 'ada' }, { '/users/ada': { login: 'ada' } })).toMatchObject({
      changes: [{ op: 'upsert' }],
      ...restart,
    })
  })

  it('goes on after an organization that refuses the list of its members', async () => {
    const users = resource('users')
    const cursor = JSON.stringify({ v: 1, orgs: ['a', '', 'b'] })
    const next = { changes: [], done: false, cursor: '{"v":1,"orgs":["a","b"],"i":1,"page":1}' }
    for (const status of [403, 404]) {
      const { context } = sync({ '/orgs/a/members': status })
      expect(await users.pull(context, cursor)).toEqual(next)
    }
    await expect(
      users.pull(sync({ '/orgs/a/members': 500 }).context, cursor),
    ).rejects.toMatchObject({ status: 500 })
    const members = [null, { login: '' }]
    expect(await users.pull(sync({ '/orgs/a/members': members }).context, cursor)).toEqual(next)
    const end = JSON.stringify({ v: 1, orgs: ['a'], i: 5, page: 2 })
    expect(await users.pull(sync({}).context, end)).toEqual({ changes: [], ...restart })
  })

  it('reads each page of the reviews of a pull request', async () => {
    const pages = [100, 2]
    const queries: unknown[] = []
    const { context } = sync({})
    const request = async ({ url, query }: HttpRequest) => {
      if (url === '/user/repos') return { data: [{ full_name: 'o/r' }] }
      if (url.endsWith('/pulls')) return { data: [{ number: 3 }] }
      queries.push(query)
      const length = pages[Number(query?.['page']) - 1] ?? 0
      return { data: Array.from({ length }, (_, id) => ({ id })) }
    }
    const http = { request } as unknown as SyncContext['http']
    const page = await resource('reviews').pull({ ...context, http }, undefined)
    expect(page.changes).toHaveLength(102)
    expect(queries).toEqual([
      { per_page: 100, page: 1 },
      { per_page: 100, page: 2 },
    ])
  })

  it('reads a person with no login and no organization', async () => {
    const page = await resource('users').pull(sync({ '/user': {} }).context, undefined)
    expect(page).toEqual({ changes: [], ...restart })
  })
})

describe('the webhooks', () => {
  const request = (event: string, payload: unknown) => ({
    headers: { 'X-GitHub-Event': event },
    rawBody: JSON.stringify(payload),
    query: {},
  })
  const changes = async (event: string, payload: unknown): Promise<readonly unknown[]> =>
    githubWebhooks.changes(request(event, payload), {} as never)
  const repository = { name: 'r', full_name: 'o/r' }
  const web = 'https://github.com/o/r/pull/3#x'

  it.each([
    'issues',
    'issue_comment',
    'pull_request',
    'pull_request_review',
    'pull_request_review_comment',
    'repository',
    'installation',
    'installation_repositories',
    'member',
    'constructor',
  ])('gives no change for an event %s with no object', async event => {
    expect(await changes(event, {})).toEqual([])
    expect(await changes(event, [])).toEqual([])
    const empty = { issue: {}, comment: {}, pull_request: {}, review: {}, member: {} }
    expect(await changes(event, { ...empty, repository: { full_name: '' } })).toEqual([])
  })

  it('finds the parent of a comment in its URL when the event does not name it', async () => {
    const comment = { id: 1, html_url: web }
    const record = (id: string) => [{ op: 'upsert', record: expect.objectContaining({ id }) }]
    expect(await changes('issue_comment', { comment, repository })).toEqual(
      record('o/r#issuecomment-1'),
    )
    expect(await changes('pull_request_review', { review: comment, repository })).toEqual(
      record('o/r#3-pullrequestreview-1'),
    )
    expect(await changes('pull_request_review_comment', { comment, repository })).toEqual(
      record('o/r#discussion_r1'),
    )
  })

  it('removes the old name of a repository', async () => {
    const old = async (action: string, change?: unknown) =>
      (await changes('repository', { action, repository, changes: change })).slice(0, -1)
    const gone = (id: string) => [{ op: 'delete', ref: ref('repo', id) }]
    expect(await old('renamed', { repository: { name: { from: 'Old' } } })).toEqual(gone('o/old'))
    expect(await old('transferred', { owner: { from: { user: { login: 'A' } } } })).toEqual(
      gone('a/r'),
    )
    expect(await old('transferred', { owner: { from: { organization: { login: 'B' } } } })).toEqual(
      gone('b/r'),
    )
    expect(await old('renamed', { repository: { name: { from: 'R' } } })).toEqual([])
    expect(await old('renamed')).toEqual([])
    expect(await old('edited', { repository: { name: { from: 'Old' } } })).toEqual([])
  })

  it('removes a moved issue, and adds the new one only when GitHub sends it', async () => {
    const payload = { action: 'transferred', issue: { number: 1 }, repository }
    const gone = [{ op: 'delete', ref: ref('issue', 'o/r#1') }]
    expect(await changes('issues', payload)).toEqual(gone)
    const moved = { new_issue: { number: 2, title: 'T', state: 'open' } }
    expect(await changes('issues', { ...payload, changes: moved })).toEqual(gone)
    const target = { ...moved, new_repository: { full_name: 'a/b' } }
    expect(await changes('issues', { ...payload, changes: target })).toHaveLength(2)
  })

  it('reads the repositories of an install only for the actions that change them', async () => {
    const payload = { repositories: [repository, 1, {}] }
    const op = async (action: string) =>
      (await changes('installation', { ...payload, action })).map(
        change => (change as { op: string }).op,
      )
    expect(await op('unsuspend')).toEqual(['refetch'])
    expect(await op('new_permissions_accepted')).toEqual(['refetch'])
    expect(await op('deleted')).toEqual(['delete'])
    expect(await op('suspend')).toEqual([])
    expect(await changes('member', { action: 'removed', member: { login: 'a' } })).toEqual([])
  })

  it('finds the account in the install, the owner or the organization', () => {
    const account = (payload: unknown) => githubWebhooks.account?.(request('ping', payload))
    expect(account({ installation: { id: '5' } })).toBe('5')
    expect(account({ repository: { owner: { login: 'o' } } })).toBe('o')
    expect(account({ organization: { login: 'g' } })).toBe('g')
    expect(account({})).toBeUndefined()
    expect(account(1)).toBeUndefined()
    expect(githubWebhooks.deliveryId?.(request('ping', {}))).toBeUndefined()
  })
})
