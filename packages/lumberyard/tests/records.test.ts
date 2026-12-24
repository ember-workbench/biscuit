import { describe, expect, it } from 'vitest'
import {
  commentToRecord,
  documentToRecord,
  noteUrl,
  rateLimit,
  resource,
  resources,
  threadsToRecords,
  threadToRecord,
  userToRecord,
  type Resource,
} from '../src/index.js'

const item = (
  type: string,
  attributes: Record<string, unknown> = {},
  relationships: Record<string, unknown> = {},
): Resource => ({ type, id: '1', attributes, relationships })
const one = (type: string, id: string) => ({ data: { type, id } })
const ref = (type: string, id: string) => ({ connector: 'lumberyard', type, id })
const APP = { appUrl: 'https://kb.test/', org: 'acme' }

describe('resource and resources', () => {
  it('reads only an object with a type and an id', () => {
    for (const value of [null, 'x', { id: '1' }, { type: 'a', id: 1 }, { type: 'a', id: '' }]) {
      expect(resource(value)).toBeUndefined()
    }
    expect(resource({ type: 'a', id: '1', attributes: 'x', relationships: [] })).toEqual(item('a'))
  })

  it('takes one resource, a list, or nothing, and drops a value that is no resource', () => {
    const a = { type: 'a', id: '1' }
    expect(resources('x')).toEqual({ data: [], included: [] })
    expect(resources({ data: a, included: null })).toEqual({ data: [item('a')], included: [] })
    expect(resources({ data: [a, 'x'] })).toEqual({ data: [item('a')], included: [] })
  })
})

describe('userToRecord', () => {
  it('uses the name, then the login, then the id as the title', () => {
    expect(
      userToRecord(item('user', { login: 'ana', name: 'Ana', avatarUrl: 'https://a' })),
    ).toStrictEqual({
      connector: 'lumberyard',
      type: 'user',
      id: '1',
      data: { id: '1', login: 'ana', name: 'Ana', avatarUrl: 'https://a' },
      title: 'Ana',
      text: 'Ana ana',
      shared: { type: 'person', name: 'Ana', handle: 'ana', avatarUrl: 'https://a' },
    })
    expect(userToRecord(item('user', { login: 'ana', name: '' })).title).toBe('ana')
    expect(
      userToRecord({ ...item('user', { login: 1, name: 2, avatarUrl: 3 }), id: 'agent:bot' }),
    ).toStrictEqual({
      connector: 'lumberyard',
      type: 'user',
      id: 'agent:bot',
      data: { id: 'agent:bot', login: '', name: '', avatarUrl: '' },
      title: 'agent:bot',
      text: '',
      shared: { type: 'person', name: 'agent:bot', bot: true },
    })
  })
})

describe('threadToRecord', () => {
  it('gives each part of a full thread', () => {
    const attributes = {
      page: 'docs/a b',
      anchor: { exact: `${'word '.repeat(20)}end` },
      state: 'resolved',
      createdAt: '2026-01-01T00:00:00Z',
      resolvedAt: '2026-01-03T00:00:00Z',
    }
    const comments = [
      item('comment', { createdAt: '2026-01-02T00:00:00Z', editedAt: '2026-01-04T00:00:00Z' }),
    ]
    const people = { author: one('user', 'u1'), resolvedBy: one('user', 'u2') }
    const title = `Comment on “${'word '.repeat(20).slice(0, 79)}…”`
    expect(threadToRecord(item('comment-thread', attributes, people), comments, APP)).toStrictEqual(
      {
        connector: 'lumberyard',
        type: 'thread',
        id: '1',
        data: { id: '1', ...attributes, author: 'u1', resolvedBy: 'u2', comments: ['1'] },
        title,
        text: `${attributes.anchor.exact}\nPage docs/a b\nState resolved`,
        scope: 'docs/a b',
        url: 'https://kb.test/acme/p/docs/a%20b?thread=1',
        updatedAt: '2026-01-04T00:00:00.000Z',
        shared: {
          type: 'thread',
          title,
          container: 'docs/a b',
          author: ref('user', 'u1'),
          startedAt: '2026-01-01T00:00:00.000Z',
          resolved: true,
        },
      },
    )
  })

  it('leaves out what an empty thread does not have', () => {
    const record = threadToRecord(
      item('comment-thread', { page: 1, anchor: 'x', state: null, createdAt: 'x' }, { author: 1 }),
    )
    expect(record).toStrictEqual({
      connector: 'lumberyard',
      type: 'thread',
      id: '1',
      data: {
        id: '1',
        page: 1,
        anchor: 'x',
        state: null,
        createdAt: 'x',
        author: null,
        resolvedBy: null,
        comments: [],
      },
      title: 'Comment on ',
      text: 'Page \nState open',
      scope: '',
      shared: { type: 'thread', title: 'Comment on ', container: '', resolved: false },
    })
    expect(threadToRecord(item('comment-thread', { anchor: { exact: 1 } })).title).toBe(
      'Comment on ',
    )
  })
})

describe('commentToRecord', () => {
  it('gives each part of a full comment', () => {
    const attributes = {
      body: 'Hello',
      createdAt: '2026-01-01T00:00:00Z',
      editedAt: '2026-01-02T00:00:00Z',
      deleted: true,
    }
    const links = { thread: one('comment-thread', 't1'), author: one('user', 'u1') }
    expect(commentToRecord(item('comment', attributes, links), 'home', APP)).toStrictEqual({
      connector: 'lumberyard',
      type: 'comment',
      id: '1',
      data: { id: '1', ...attributes, thread: 't1', author: 'u1', page: 'home' },
      text: 'Hello',
      scope: 'home',
      url: 'https://kb.test/acme/p/home?thread=t1',
      updatedAt: '2026-01-02T00:00:00.000Z',
      deleted: true,
      shared: {
        type: 'message',
        body: 'Hello',
        author: ref('user', 'u1'),
        thread: ref('thread', 't1'),
        sentAt: '2026-01-01T00:00:00.000Z',
      },
    })
  })

  it('leaves out what an empty comment does not have', () => {
    expect(commentToRecord(item('comment', { body: 1, deleted: 'yes' }), undefined)).toStrictEqual({
      connector: 'lumberyard',
      type: 'comment',
      id: '1',
      data: { id: '1', body: 1, deleted: 'yes', thread: null, author: null, page: null },
      text: '',
      shared: { type: 'message', body: '' },
    })
    // A link needs the page and the thread.
    expect(commentToRecord(item('comment'), 'home', APP).url).toBeUndefined()
    const linked = item('comment', {}, { thread: one('comment-thread', 't1') })
    expect(commentToRecord(linked, '', APP).url).toBeUndefined()
  })
})

describe('threadsToRecords', () => {
  it('gives a comment with no thread no page', () => {
    const thread = { type: 'comment-thread', id: 't1' }
    const comments = [
      { type: 'comment', id: 'c1', relationships: { thread: one('comment-thread', 't1') } },
      { type: 'comment', id: 'c2', relationships: { thread: one('comment-thread', 't9') } },
      { type: 'comment', id: 'c3' },
    ]
    const records = threadsToRecords({ data: [thread], included: comments })
    expect(records.map(record => [record.id, record.scope])).toEqual([
      ['t1', ''],
      ['c1', undefined],
      ['c2', undefined],
      ['c3', undefined],
    ])
  })
})

describe('documentToRecord', () => {
  it('gives each part of a full note', () => {
    const attributes = {
      title: 'Plan',
      project: 'kiln',
      group: 'adr',
      status: 'in-review',
      publish: { prUrl: 'https://pr' },
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-02T00:00:00Z',
    }
    const note = item('document', attributes, { owner: one('user', 'u1') })
    expect(documentToRecord(note, APP)).toStrictEqual({
      connector: 'lumberyard',
      type: 'document',
      id: '1',
      data: { id: '1', ...attributes, owner: 'u1' },
      title: 'Plan',
      text: 'Plan\nNote in kiln, group adr\nStatus in-review\nPull request https://pr',
      scope: 'kiln',
      url: 'https://kb.test/acme/notes/1',
      updatedAt: '2026-01-02T00:00:00.000Z',
      shared: {
        type: 'work-item',
        title: 'Plan',
        kind: 'note',
        state: 'in-progress',
        stateLabel: 'in-review',
        author: ref('user', 'u1'),
        labels: ['adr'],
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    })
  })

  it('leaves out what an empty note does not have', () => {
    const attributes = { title: '', project: 1, group: 2, status: 3, publish: 4 }
    expect(documentToRecord(item('document', attributes))).toStrictEqual({
      connector: 'lumberyard',
      type: 'document',
      id: '1',
      data: { id: '1', ...attributes, owner: null },
      title: 'Untitled note',
      text: 'Untitled note\nNote in \nStatus draft',
      shared: {
        type: 'work-item',
        title: 'Untitled note',
        kind: 'note',
        state: 'open',
        stateLabel: 'draft',
      },
    })
    expect(documentToRecord(item('document', { title: 5 })).title).toBe('Untitled note')
  })

  it('has no team in the link when the connection has none', () => {
    expect(noteUrl({ appUrl: 'https://kb.test' }, 'a/b')).toBe('https://kb.test/notes/a%2Fb')
    expect(noteUrl({}, 'a')).toBeUndefined()
  })

  it('gives an unknown status the state open, also a name that each object has', () => {
    for (const status of ['parked', 'constructor', '__proto__']) {
      expect(documentToRecord(item('document', { status })).shared).toMatchObject({
        state: 'open',
        stateLabel: status,
      })
    }
  })
})

describe('rateLimit', () => {
  const at = (value: string) =>
    rateLimit({ status: 429, headers: new Headers({ 'retry-after': value }) })

  it('gives no reset time for a wait that is not a time', () => {
    for (const value of ['', 'soon', '1e300']) expect(at(value)).toEqual({ remaining: 0 })
    expect(rateLimit({ status: 503, headers: new Headers() })).toEqual({ remaining: 0 })
  })

  it('reads a date, and ignores the header of another status', () => {
    expect(at('Fri, 02 Jan 2026 00:00:00 GMT')).toStrictEqual({
      remaining: 0,
      resetAt: '2026-01-02T00:00:00.000Z',
    })
    const headers = new Headers({ 'retry-after': '1' })
    expect(rateLimit({ status: 500, headers })).toBeUndefined()
  })
})
