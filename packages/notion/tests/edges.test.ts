// One case for each small branch: an answer of Notion with a missing or a bad part.
import type { AuthContext, Change, SyncContext, WebhookRequest } from '@biscuit-ts/core'
import { harness, reply, type FakeService } from '@biscuit-ts/test-support'
import { describe, expect, it } from 'vitest'
import {
  auth,
  blockText,
  commentRecord,
  createSync,
  databaseRecord,
  dataSourceRecord,
  discussionRecord,
  identityOfToken,
  notion,
  pageRecord,
  pageTitle,
  plainText,
  propertyText,
  readContent,
  taskRecord,
  userRecord,
  webhooks,
  workItemOf,
  type NotionComment,
  type NotionPage,
} from '../src/index.js'
import {
  COMMENT_ID,
  connection,
  database,
  dataSource,
  DISCUSSION_ID,
  DOC_ID,
  notionRoutes,
  task,
  TASK_ID,
  world,
  type World,
} from './fixtures.js'

const NOW = new Date('2026-12-11T00:00:00.000Z')
const fixed = { ...notion, sync: createSync({ now: () => NOW }) }

async function setup(
  routes: (service: FakeService, data: World) => void = () => undefined,
  settings: Record<string, number | boolean> = {},
) {
  const data = world()
  const h = await harness(fixed, {
    connection,
    settings,
    http: { maxRetries: 0 },
    routes(service) {
      notionRoutes(service, data)
      routes(service, data)
    },
  })
  const read = (type: string, id: string) =>
    fixed.sync
      .find(resource => resource.types.includes(type))
      ?.fetch?.(h.context(), { connector: 'notion', type, id })
  return { h, data, read }
}

const text = (value: string, href?: string) => [{ plain_text: value, ...(href ? { href } : {}) }]

describe('the token check', () => {
  const identify = (answer: () => Response, accessToken = 'token') => {
    const spec = auth[2] as { identify: (c: AuthContext, k: object) => Promise<unknown> }
    const context = { settings: {}, fetch: async () => answer() } as unknown as AuthContext
    return spec.identify(context, { accessToken })
  }

  it.each<[string, () => Response, string]>([
    ['500', () => new Response('', { status: 500 }), 'The Notion token check failed (500).'],
    ['a list', () => Response.json([]), 'The Notion bot user has no workspace id.'],
    ['no workspace', () => Response.json({ bot: {} }), 'The Notion bot user has no workspace id.'],
    [
      'no answer',
      () => {
        throw new Error('net')
      },
      'Notion gave no response to the token check.',
    ],
  ])('refuses %s', async (_name, answer, message) => {
    await expect(identify(answer)).rejects.toMatchObject({ code: 'UPSTREAM', message })
  })

  it('needs a token', async () => {
    await expect(identify(() => new Response(), '')).rejects.toThrow('as accessToken')
  })

  it('identityOfToken: the least, and an owner with no user', () => {
    expect(identityOfToken({ workspace_id: 'w' })).toEqual({
      account: 'w',
      scopes: [],
      meta: { workspaceId: 'w' },
    })
    expect(identityOfToken({ workspace_id: 'w', owner: { type: 'user', user: {} } }).meta).toEqual({
      workspaceId: 'w',
      ownerType: 'user',
    })
    expect(identityOfToken({ workspace_id: 'w', owner: {} }).meta).toEqual({ workspaceId: 'w' })
  })
})

describe('text', () => {
  it.each<[string, unknown, string | undefined]>([
    ['rich_text', text('a'), 'a'],
    ['rich_text', [], undefined],
    ['number', 0, '0'],
    ['number', '0', undefined],
    ['checkbox', false, 'false'],
    ['checkbox', 0, undefined],
    ['url', 'u', 'u'],
    ['email', '', undefined],
    ['phone_number', '1', '1'],
    ['select', { name: 'a' }, 'a'],
    ['status', null, undefined],
    ['multi_select', [{ name: 'a' }, { name: '' }, 1, { name: 'b' }], 'a, b'],
    ['multi_select', [], undefined],
    ['multi_select', 1, undefined],
    ['date', { start: 'a' }, 'a'],
    ['date', { start: 'a', end: 'b' }, 'a → b'],
    ['date', {}, undefined],
    ['unique_id', { number: 1 }, '1'],
    ['unique_id', { number: 1, prefix: 'P' }, 'P-1'],
    ['unique_id', {}, undefined],
    ['people', [], undefined],
  ])('propertyText of %s %o', (type, value, expected) => {
    expect(propertyText({ type, [type]: value })).toBe(expected)
  })

  it('plainText and pageTitle of a bad value', () => {
    expect(plainText([1, { plain_text: 2 }, { plain_text: 'a' }])).toBe('a')
    expect(pageTitle({ properties: undefined as never })).toBe('')
    expect(
      pageTitle({ properties: { a: 1 as never, b: { type: 'title', title: text('T') } } }),
    ).toBe('T')
  })

  it.each<[string, object | undefined, string]>([
    ['no content', undefined, ''],
    ['a text with a link', { rich_text: text('a', 'https://b') }, 'a https://b'],
    ['cells', { cells: [text('a'), [], text('b')] }, 'a | b'],
    ['empty cells', { cells: [[]] }, ''],
    ['a caption', { caption: text('c'), url: 'https://b' }, 'https://b c'],
    ['a title and an expression', { title: 't', expression: 'e' }, 't e'],
  ])('blockText of %s', (_name, value, expected) => {
    expect(blockText({ object: 'block', id: '1', type: 'x', x: value })).toBe(expected)
  })
})

describe('records', () => {
  const comment = (over: object): NotionComment =>
    ({
      object: 'comment',
      id: '1',
      parent: { type: 'page_id' },
      discussion_id: 'd',
      created_time: 'b',
      last_edited_time: 'c',
      rich_text: [],
      ...over,
    }) as NotionComment
  const statusOf = (over: object, page: object = {}): NotionPage => {
    const properties = { Status: { ...task.properties['Status'], ...over } }
    return { ...task, properties, ...page } as NotionPage
  }

  it('workItemOf: no status, a status with no id, and the least', () => {
    expect(workItemOf(task, undefined)).toBeUndefined()
    expect(workItemOf(statusOf({ status: null }), dataSource)).toBeUndefined()
    expect(workItemOf(statusOf({ status: { id: 'gone' } }), dataSource)).toBeUndefined()
    const least = statusOf({ status: { id: 'opt-done' } }, { created_by: undefined })
    expect(workItemOf(least, dataSource)).toEqual({
      type: 'work-item',
      title: '',
      state: 'done',
      kind: 'page',
      createdAt: task.created_time,
    })
    // A property with another id is found by its name.
    expect(workItemOf(statusOf({ id: 'other' }), dataSource)?.state).toBe('in-progress')
  })

  it('taskRecord: no data source, no text and no URL', () => {
    const page = statusOf(
      { status: { id: 'opt-done' } },
      { parent: { type: 'workspace' }, url: '' },
    )
    const record = taskRecord(page, { dataSource })
    expect(record).toMatchObject({ text: 'done', title: '', scope: 'workspace' })
    expect(record).not.toHaveProperty('url')
    expect(record?.data).toEqual({ page_id: TASK_ID, status: { id: 'opt-done' } })
    expect(taskRecord({ ...page, in_trash: true }, { dataSource })).toBeUndefined()
  })

  it('a page, a data source and a database in the trash, with the least of the fields', () => {
    const none = { properties: undefined, in_trash: true, url: undefined } as never
    expect(pageRecord({ ...task, ...(none as object) })).toMatchObject({ deleted: true, text: '' })
    const source = dataSourceRecord({ ...dataSource, ...(none as object) })
    expect(source).toMatchObject({ deleted: true, text: 'Tasks\nThe work of the team' })
    expect(source).not.toHaveProperty('url')
    const base = databaseRecord({ ...database, ...(none as object) })
    expect(base).toMatchObject({ deleted: true })
    expect(base).not.toHaveProperty('url')
  })

  it('a comment and a discussion with no page, no author and no text', () => {
    expect(commentRecord(comment({}))).toMatchObject({
      text: '(no text)',
      shared: { type: 'message', body: '', sentAt: 'b' },
    })
    expect(discussionRecord([])).toBeUndefined()
    const list = [comment({ last_edited_time: 'z' }), comment({ id: '2', created_time: 'a' })]
    const record = discussionRecord(list)
    expect(record).toMatchObject({ updatedAt: 'z', data: { id: 'd', comment_ids: ['2', '1'] } })
    expect(record?.shared).toEqual({ type: 'thread', startedAt: 'a' })
    expect(record).not.toHaveProperty('scope')
  })

  it('a user with an id only', () => {
    expect(userRecord({ object: 'user', id: '1', name: null }).shared).toEqual({
      type: 'person',
      name: '1',
    })
  })
})

describe('sync', () => {
  const empty = { results: [], has_more: false, next_cursor: null }

  it('reads the blocks and the comments of more than one page', async () => {
    const { h } = await setup(service => {
      const pages = (item: (name: string) => object) => (request: { query: URLSearchParams }) =>
        request.query.has('start_cursor')
          ? { results: [item('two')] }
          : { results: [1, item('one')], has_more: true, next_cursor: 'c' }
      service.on(
        'GET',
        '/blocks/{id}/children',
        pages(name => ({ id: name, type: 'p', p: { rich_text: text(name) } })),
      )
      service.on(
        'GET',
        '/comments',
        pages(name => ({ ...world().comments[TASK_ID]![0], id: name })),
      )
    })
    const run = await h.sync('pages')
    const page = run.records.find(record => record.type === 'page')
    expect(page?.text).toContain('one\ntwo')
    const comments = run.records.filter(record => record.type === 'comment')
    expect(comments.map(record => record.id).slice(0, 2)).toEqual(['one', 'two'])
  })

  it('readContent: no depth, no request, and an answer with no list', async () => {
    const { h } = await setup(service => service.on('GET', '/blocks/{id}/children', reply(null)))
    const { http } = h.context()
    const limits = { maxBlockDepth: 1, maxBlockRequests: 1, maxTextLength: 10 }
    const { signal } = new AbortController()
    expect(await readContent(http, TASK_ID, limits, signal)).toBe('')
    expect(await readContent(http, TASK_ID, { ...limits, maxBlockDepth: 0 })).toBe('')
    expect(await readContent(http, TASK_ID, { ...limits, maxBlockRequests: 0 })).toBe('')
    expect(h.service.requests).toHaveLength(1)
  })

  it('search: an answer with no list, a partial result, and a mirror that knows more', async () => {
    const nothing = await setup(service => service.on('POST', '/search', reply(null)))
    const run = await nothing.h.sync('pages')
    expect(run).toMatchObject({ done: true, changes: [] })
    expect(run.pages[0]?.nextPoll).toBe('{}')
    const partial = await setup(service =>
      service.on('POST', '/search', { ...empty, results: [{ id: 'a' }], has_more: true }),
    )
    expect(await partial.h.sync('data_sources')).toMatchObject({ done: true, changes: [] })
  })

  it('a data source in the mirror is not read again, and a refused one is no fault', async () => {
    const { h } = await setup()
    await h.sync('data_sources')
    h.service.reset()
    await h.sync('pages')
    expect(h.service.requestsTo('GET', '/data_sources/{id}')).toHaveLength(0)
    const refused = await setup(service =>
      service.on('GET', '/data_sources/{id}', reply({}, { status: 404 })),
    )
    const run = await refused.h.sync('pages')
    expect(run.changes).toContainEqual({
      op: 'delete',
      ref: { connector: 'notion', type: 'task', id: TASK_ID },
    })
  })

  it.each(['/data_sources/{id}', '/comments'])('pages: throws for a fault of %s', async path => {
    const { h } = await setup(service => service.on('GET', path, reply({}, { status: 500 })))
    await expect(h.sync('pages')).rejects.toMatchObject({ status: 500 })
  })

  it('data_sources: one database one time, and none for a refused one', async () => {
    const { h, data } = await setup(service =>
      service.on('GET', '/databases/{id}', reply({}, { status: 403 })),
    )
    data.dataSources.push(
      { ...dataSource, id: 'b' },
      {
        ...dataSource,
        id: 'c',
        parent: { type: 'x' },
      },
    )
    const run = await h.sync('data_sources')
    expect(run.records.map(record => record.type)).toEqual(Array(3).fill('data_source'))
    expect(h.service.requestsTo('GET', '/databases/{id}')).toHaveLength(1)
  })

  it('users: more than one page, and an answer with no list', async () => {
    const { h } = await setup(service =>
      service.on('GET', '/users', request =>
        request.query.has('start_cursor')
          ? reply(null)
          : { results: [{ id: 'u' }, 1], has_more: true, next_cursor: 'c' },
      ),
    )
    const run = await h.sync('users')
    expect(run.records.map(record => record.id)).toEqual(['u'])
    expect(run.pages.map(page => page.done)).toEqual([false, true])
  })
})

describe('fetch', () => {
  it('gives nothing for a record that is gone, and throws for a fault', async () => {
    const { read } = await setup()
    for (const type of ['page', 'task', 'comment', 'data_source', 'database', 'user']) {
      expect(await read(type, 'gone')).toBeUndefined()
    }
    expect(await read('discussion', 'gone')).toBeUndefined()
    const fault = await setup(service => service.on('GET', /./, reply({}, { status: 500 })))
    await expect(fault.read('user', 'a')).rejects.toMatchObject({ status: 500 })
  })

  it('finds the page of a comment through its blocks', async () => {
    const parents: Record<string, object> = {
      b1: { block_id: 'b2' },
      b2: { page_id: DOC_ID },
      loop: { block_id: 'loop' },
      top: { workspace: true },
    }
    const { h, data, read } = await setup(service =>
      service.on('GET', '/blocks/{id}', request => ({ parent: parents[request.params.id!] })),
    )
    const first = data.comments[TASK_ID]![0]!
    const pageOf = async (block: string | undefined) => {
      const parent = { type: 'block_id', ...(block ? { block_id: block } : {}) }
      data.comments[TASK_ID] = [{ ...first, parent }]
      return (await read('comment', COMMENT_ID))?.scope
    }
    expect(await pageOf('b1')).toBe('workspace')
    expect(h.service.requestsTo('GET', '/pages/{id}').at(-1)?.path).toBe(`/pages/${DOC_ID}`)
    expect(await pageOf('loop')).toBeUndefined()
    expect(await pageOf('top')).toBeUndefined()
    expect(await pageOf('none')).toBeUndefined()
    expect(await pageOf(undefined)).toBeUndefined()
  })

  it('a comment of a page that is gone has no scope', async () => {
    const { data, read } = await setup()
    data.pages = []
    expect(await read('comment', COMMENT_ID)).not.toHaveProperty('scope')
    data.comments[TASK_ID] = [{ id: COMMENT_ID } as never]
    expect(await read('comment', COMMENT_ID)).toBeUndefined()
  })
})

describe('webhook events', () => {
  const event = (body: unknown): WebhookRequest => ({
    headers: {},
    query: {},
    rawBody: JSON.stringify(body),
  })
  const changes = (body: unknown, record: SyncContext['record'] = async () => undefined) =>
    webhooks.changes(event(body), { record } as SyncContext) as Promise<Change[]>
  const created = { type: 'comment.created', entity: { id: COMMENT_ID } }

  it('gives no change for an event with a missing part', async () => {
    expect(await changes([])).toEqual([])
    expect(await changes({})).toEqual([])
    expect(await changes({ type: 'page.created' })).toEqual([])
    expect(await changes({ type: 'page.created', entity: { id: '' } })).toEqual([])
    expect(await changes({ type: 'nope', entity: { id: 'a' } })).toEqual([])
    expect(webhooks.deliveryId?.(event({}))).toBeUndefined()
    expect(webhooks.account(event({}))).toBeUndefined()
  })

  it('makes the thread of a comment only when the mirror has none', async () => {
    const data = { discussion_id: DISCUSSION_ID }
    expect(await changes({ ...created, data: {} })).toHaveLength(1)
    expect(await changes({ ...created, data }, async () => ({ id: 'x' }) as never)).toHaveLength(1)
    const [, least] = await changes({ ...created, data })
    expect(least).toEqual({
      op: 'upsert',
      record: {
        connector: 'notion',
        type: 'discussion',
        id: DISCUSSION_ID,
        data: { id: DISCUSSION_ID },
        shared: { type: 'thread' },
      },
    })
  })
})

describe('file uploads', () => {
  const send = async (input: object) => {
    const { h } = await setup(service =>
      service.on('POST', '/file_uploads/{id}/send', { ok: true }),
    )
    const { signal } = new AbortController()
    await h.run('notion.fileUploads.send', input, { signal })
    return h.service.requests.at(-1)?.form?.get('file') as File
  }

  it('sends a text with no name and no type, and refuses a bad path value', async () => {
    const file = await send({ file_upload_id: 'a', file: { data: 'text' } })
    expect([file.name, file.type, await file.text()]).toEqual(['blob', '', 'text'])
    await expect(send({ file_upload_id: '..', file: { data: 'text' } })).rejects.toThrow(
      'the path value "file_upload_id" is missing or invalid',
    )
  })
})
