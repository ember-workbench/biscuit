// One case for each small branch: an answer of Linear with a missing or a bad part.
import { BiscuitError, type AuthContext, type OperationManifest } from '@biscuit-ts/core'
import { graphqlErrors, harness, reply } from '@biscuit-ts/test-support'
import { describe, expect, it } from 'vitest'
import {
  auth,
  linear,
  rateLimit,
  reviewed,
  toComment,
  toCycle,
  toIssue,
  toLabel,
  toProject,
  toTeam,
  toUser,
  toWorkflowState,
  issueRecord,
  projectRecord,
  cycleRecord,
  webhookChanges,
  webhooks,
} from '../src/index.js'

describe('identify', () => {
  const identify = (answer: () => Response, token: Record<string, unknown>, index = 0) => {
    const context = { fetch: async () => answer(), settings: {} } as unknown as AuthContext
    const spec = auth[index] as { identify: (c: AuthContext, t: object) => Promise<unknown> }
    return spec.identify(context, token)
  }
  const viewer = (value: unknown) => () => Response.json({ data: { viewer: value } })
  const oauth = { access_token: 'token' }

  it.each<[string, () => Response, object]>([
    ['401', () => new Response('', { status: 401 }), { code: 'NEEDS_REAUTH', status: 401 }],
    ['403', () => new Response('', { status: 403 }), { code: 'NEEDS_REAUTH', status: 403 }],
    ['no JSON', () => new Response('x'), { code: 'UPSTREAM', status: 200 }],
    ['a list', () => Response.json([]), { code: 'UPSTREAM' }],
    ['no viewer', () => Response.json({ data: {} }), { code: 'UPSTREAM' }],
    ['no workspace', viewer({}), { code: 'UPSTREAM' }],
    [
      '500',
      () => Response.json({ data: { viewer: { organization: { id: 'o' } } } }, { status: 500 }),
      { code: 'UPSTREAM', status: 500 },
    ],
    [
      'no answer',
      () => {
        throw new Error('net')
      },
      { message: 'Linear did not answer the identity query.' },
    ],
  ])('refuses %s', async (_name, answer, error) => {
    await expect(identify(answer, oauth)).rejects.toMatchObject(error)
  })

  it('needs a token', async () => {
    const good = viewer({ organization: { id: 'o' } })
    await expect(identify(good, {})).rejects.toThrow('has no access token')
    await expect(identify(good, {}, 2)).rejects.toThrow('Paste the API key')
  })

  it('reads a workspace with an id only, and each form of the scopes', async () => {
    const good = viewer({ organization: { id: 'o' } })
    expect(await identify(good, oauth)).toEqual({
      account: 'o',
      meta: {},
      scopes: ['read', 'write'],
    })
    expect(await identify(good, { ...oauth, scope: 'a,b c' })).toMatchObject({
      scopes: ['a', 'b', 'c'],
    })
    expect(await identify(good, { ...oauth, scope: ['a', 1, ''] })).toMatchObject({ scopes: ['a'] })
    expect(await identify(good, { ...oauth, scope: ' ' })).toMatchObject({
      scopes: ['read', 'write'],
    })
  })
})

describe('records', () => {
  it.each([
    ['issue', toIssue],
    ['comment', toComment],
    ['project', toProject],
    ['team', toTeam],
    ['user', toUser],
    ['cycle', toCycle],
    ['label', toLabel],
    ['workflow state', toWorkflowState],
  ])('%s: needs an id', (name, read) => {
    expect(() => read(1)).toThrow(`Linear ${name}: the object has no id.`)
  })

  it('reads an issue with an id only', () => {
    expect(() => toIssue({ id: '1' })).toThrow('has no id')
    const issue = toIssue({ id: '1', identifier: 'A-1', priority: 'x' })
    expect(issue).toEqual({
      id: '1',
      identifier: 'A-1',
      title: '',
      trashed: false,
      previousIdentifiers: [],
      state: { id: '' },
      team: { id: '' },
      labels: [],
    })
    const record = issueRecord(issue)
    expect(record).not.toHaveProperty('scope')
    expect(record.shared).toEqual({
      type: 'work-item',
      kind: 'issue',
      title: '',
      key: 'A-1',
      state: 'open',
      labels: [],
    })
  })

  it('reads the ids of the webhook shape', () => {
    const issue = toIssue({
      id: '1',
      identifier: 'A-1',
      stateId: 's',
      teamId: 't',
      assigneeId: 'u',
      parentId: 'p',
      projectId: 'j',
      cycleId: 'c',
      labels: [{ id: 'l', name: 'bug' }, { id: 'x' }, 1],
    })
    expect(issue).toMatchObject({
      state: { id: 's' },
      team: { id: 't' },
      assignee: { id: 'u' },
      parentId: 'p',
      project: { id: 'j' },
      cycle: { id: 'c' },
      labels: [{ id: 'l', name: 'bug' }],
    })
  })

  it('reads the least of the other types', () => {
    expect(toProject({ id: '1' })).toEqual({ id: '1', name: '', trashed: false, teamIds: [] })
    expect(projectRecord(toProject({ id: '1', trashed: true }))).toMatchObject({ deleted: true })
    expect(projectRecord(toProject({ id: '1' }))).not.toHaveProperty('scope')
    expect(toTeam({ id: '1' })).toEqual({ id: '1', key: '', name: '' })
    expect(toUser({ id: '1' })).toEqual({ id: '1', name: '' })
    expect(toLabel({ id: '1' })).toEqual({ id: '1', name: '' })
    expect(toWorkflowState({ id: '1', teamId: 't' })).toEqual({ id: '1', name: '', teamId: 't' })
    expect(toComment({ id: '1', issueId: 'i' }, 'u')).toEqual({
      id: '1',
      body: '',
      url: 'u',
      issue: { id: 'i' },
    })
    expect(cycleRecord(toCycle({ id: '1' })).title).toBe('Cycle')
    expect(cycleRecord(toCycle({ id: '1', number: 3 })).title).toBe('Cycle 3')
  })
})

describe('sync', () => {
  const issuesOf = async (answer: unknown) => {
    const h = await harness(linear, {
      routes: service => service.graphql('issues', () => answer),
      settings: { backfillDays: 0 },
    })
    return h.sync('issues', { apply: false })
  }

  it('ends for a page with no list, and for a cursor that stays', async () => {
    expect(await issuesOf(null)).toMatchObject({ done: true, changes: [], cursors: ['{}'] })
    const same = { nodes: [], pageInfo: { hasNextPage: true, endCursor: 'a' } }
    const run = await issuesOf(same)
    expect(run.cursors).toEqual(['{"backfill":true,"after":"a"}', '{}'])
  })

  it('fetch: nothing for no record and for a missing one, and an error for a fault', async () => {
    const issues = linear.sync?.find(resource => resource.name === 'issues')
    const read = async (answer: unknown) => {
      const h = await harness(linear, {
        routes: service => service.graphql('issue', () => answer),
      })
      return issues?.fetch?.(h.context(), { connector: 'linear', type: 'issue', id: 'A-1' })
    }
    expect(await read(null)).toBeUndefined()
    expect(await read(graphqlErrors('Entity not found: Issue'))).toBeUndefined()
    await expect(read(graphqlErrors('Internal'))).rejects.toMatchObject({ code: 'UPSTREAM' })
    await expect(read(reply('x', { status: 400 }))).rejects.toBeInstanceOf(BiscuitError)
  })
})

describe('webhooks', () => {
  const request = (value: unknown, headers: Record<string, string> = {}) => ({
    rawBody: JSON.stringify(value),
    headers,
    query: {},
  })

  it('reads a header in any case, and a body that is no object', async () => {
    expect(webhooks.deliveryId?.(request({}, { 'Linear-Delivery': 'd' }))).toBe('d')
    expect(webhooks.account(request([]))).toBeUndefined()
    expect(await webhooks.changes(request(1), {} as never)).toEqual([])
  })

  it('a remove needs the id of the record, and an issue its identifier', () => {
    const remove = (type: string, data: object) =>
      webhookChanges({ type, action: 'remove', data }).map(change => change.op)
    expect(remove('Issue', { id: '1' })).toEqual([])
    expect(remove('Issue', { id: '1', identifier: 'A-1' })).toEqual(['delete'])
    expect(remove('User', { id: '1' })).toEqual(['delete'])
    expect(webhookChanges({ type: 'Issue', action: 'create', data: { id: '1' } })).toEqual([])
    expect(webhookChanges({ type: 'User', action: 'create', data: {} })).toEqual([])
  })
})

it('rateLimit picks the bucket with the smaller part left', () => {
  const read = (values: Record<string, string>) =>
    rateLimit({
      status: 200,
      headers: new Headers(
        Object.entries(values).map(([key, value]): [string, string] => [
          `x-ratelimit-${key}`,
          value,
        ]),
      ),
    })
  expect(read({ 'requests-limit': '10', 'complexity-remaining': '5' })).toEqual({ limit: 10 })
  expect(read({ 'requests-limit': '10', 'complexity-remaining': '0' })).toEqual({ remaining: 0 })
  expect(read({ 'requests-reset': '1e300' })).toBeUndefined()
})

it('reviewed: takes a secret field out, and leaves a REST operation', () => {
  const base = {
    kind: 'graphql',
    name: 'linear.x.y',
    connector: 'linear',
    title: 't',
    description: 'd',
    risk: 'read',
    operationType: 'query',
    field: 'x',
    input: { type: 'object' },
    document: 'query X {\n  x {\n    id\n    secret\n  }\n}',
  } as const
  const output = {
    type: 'object',
    required: ['secret', 'id'],
    properties: { id: true, secret: {} },
  }
  const all = [base, { ...base, output }, { kind: 'rest' }] as unknown as OperationManifest[]
  const [plain, typed, ...rest] = reviewed(all)
  expect(rest).toEqual([])
  expect(plain?.document).toBe('query X {\n  x {\n    id\n  }\n}')
  expect(plain).not.toHaveProperty('output')
  expect(typed?.output).toEqual({ type: 'object', required: ['id'], properties: { id: true } })
})
