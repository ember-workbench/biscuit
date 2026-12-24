import { linear } from '@biscuit-ts/linear'
import {
  nativeResource as dovetailNative,
  sharedResource as dovetailShared,
} from '@biscuit-ts/dovetail'
import type { MirrorRecord, SharedRecord, Thread, WorkItem } from '@biscuit-ts/core'
import { describe, expect, test } from 'vitest'

import {
  REF_FIELDS,
  linkResource,
  nativeResource,
  normalizeResource,
  parseUrl,
  refOfResource,
  refsOf,
  sharedResource,
  toDocument,
  toResource,
  toResources,
  typeIndex,
  type JsonApiResource,
} from '../src/index.js'
import {
  comments,
  everything,
  issues,
  eventRecord,
  pullRequest,
  repoRecord,
  stored,
  team,
  threadRecord,
  users,
} from './-helpers.js'

const sharedTypeOf = typeIndex(linear)

/** Reads the shared record back from the resource: the round trip. */
function sharedBack(resource: JsonApiResource): SharedRecord {
  const {
    url: _u,
    title,
    updatedAt: _a,
    connector: _c,
    nativeType: _t,
    nativeId: _i,
    ...rest
  } = resource.attributes ?? {}
  const type = resource.type.replace('biscuit-', '')
  const hasTitle = type === 'work-item' || type === 'thread' || type === 'event'
  // `null` is an absent optional field.
  const present = Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== null))
  return { type, ...present, ...(hasTitle && title !== undefined ? { title } : {}) } as SharedRecord
}

describe('the shared resource', () => {
  const cases: [string, MirrorRecord][] = [
    ['person (Linear user)', users[0]!],
    ['message (Linear comment)', comments[0]!],
    ['thread (hand-made)', threadRecord],
    ['work-item (Linear issue)', issues[0]!],
    ['work-item (hand-made pull request)', pullRequest],
    ['repo (hand-made)', repoRecord],
    ['event (hand-made instance of a series)', eventRecord],
  ]
  test.each(cases)('%s goes to a resource and back', (_name, record) => {
    const resource = sharedResource(stored(record), { sharedTypeOf })!
    expect(resource.type).toBe(`biscuit-${record.shared!.type}`)
    expect(resource.id).toBe(`${record.connector}:${record.type}:${record.id}`)
    expect(refOfResource(resource)).toEqual({
      connector: record.connector,
      type: record.type,
      id: record.id,
    })
    expect(sharedBack(resource)).toEqual(record.shared)
    expect(resource.attributes).toMatchObject({
      connector: record.connector,
      nativeType: record.type,
      nativeId: record.id,
      ...(record.url === undefined ? {} : { url: record.url }),
      ...(record.updatedAt === undefined ? {} : { updatedAt: record.updatedAt }),
    })
  })

  test('each fixture has the attributes that liveMirror of Dovetail publishes', () => {
    for (const record of everything.map(stored)) {
      expect(nativeResource(record)).toEqual(dovetailNative(record))
      const live = dovetailShared(record)
      const own = sharedResource(record, { sharedTypeOf })
      expect(own?.attributes).toEqual(live?.attributes)
      expect(own && { type: own.type, id: own.id }).toEqual(
        live && { type: live.type, id: live.id },
      )
      // The resource of the live feed gets the same relationships.
      if (live) expect(normalizeResource(live, { sharedTypeOf })).toEqual(own)
    }
  })

  test('a shared record with no title keeps the title of the record, as in the live feed', () => {
    const { title: _title, ...shared } = threadRecord.shared as Thread
    const record = stored({ ...threadRecord, shared })
    expect(sharedResource(record)?.attributes?.['title']).toBe('Deploy on Friday?')
    expect(sharedResource(record)?.attributes).toEqual(dovetailShared(record)?.attributes)
  })

  test('an instance of a series points at the main event, as in the live feed', () => {
    const record = stored(eventRecord)
    const own = sharedResource(record)!
    expect(own.relationships).toEqual({
      seriesRecord: {
        data: { type: 'biscuit-event', id: 'cal:event:standup' },
        links: { related: 'biscuit:record/cal/event/standup?view=shared' },
      },
    })
    // An event with no end of a series has `null` for each optional field.
    expect(own.attributes).toMatchObject({ recurrence: null, location: null, allDay: null })
    expect(own.attributes).toEqual(dovetailShared(record)?.attributes)
  })

  test('a comment of Linear points at its author and at its issue', () => {
    const resource = sharedResource(stored(comments[0]!), { sharedTypeOf })!
    expect(resource.attributes?.author).toEqual({
      connector: 'linear',
      type: 'user',
      id: 'user-ada',
    })
    expect(resource.relationships).toEqual({
      authorRecord: {
        data: { type: 'biscuit-person', id: 'linear:user:user-ada' },
        links: { related: 'biscuit:record/linear/user/user-ada?view=shared' },
      },
      // The resolver knows that a Linear issue is a work item.
      threadRecord: {
        data: { type: 'biscuit-work-item', id: 'linear:issue:ENG-42' },
        links: { related: 'biscuit:record/linear/issue/ENG-42?view=shared' },
      },
    })
    // With no resolver, the name of the field decides.
    expect(sharedResource(stored(comments[0]!))!.relationships!.threadRecord!.data).toEqual({
      type: 'biscuit-thread',
      id: 'linear:issue:ENG-42',
    })
  })

  test('a missing ref is an empty relationship, so an update can clear it', () => {
    // comments[2] has no user. issues[2] has no assignee.
    expect(sharedResource(stored(comments[2]!))!.relationships!.authorRecord).toEqual({
      data: null,
    })
    expect(sharedResource(stored(issues[2]!))!.relationships).toMatchObject({
      assigneeRecords: { data: [] },
      repoRecord: { data: null },
    })
  })

  test('a list of refs is a list relationship with a link that reads back', () => {
    const { assigneeRecords, repoRecord: repo } = sharedResource(
      stored(pullRequest),
    )!.relationships!
    expect(assigneeRecords!.data).toEqual([
      { type: 'biscuit-person', id: 'linear:user:user-ada' },
      { type: 'biscuit-person', id: 'linear:user:user-grace' },
    ])
    expect(parseUrl(assigneeRecords!.links!.related)).toEqual({
      kind: 'records',
      refs: (pullRequest.shared as WorkItem).assignees,
    })
    expect(repo!.data).toEqual({ type: 'biscuit-repo', id: 'forge:repository:acme/web' })
    expect(Object.values(REF_FIELDS).map(field => field.relationship)).toEqual([
      'authorRecord',
      'threadRecord',
      'assigneeRecords',
      'repoRecord',
      'seriesRecord',
    ])
  })
})

describe('the native resource', () => {
  test('carries the native data, with id and type renamed', () => {
    const resource = nativeResource(stored(issues[0]!))
    expect(resource.type).toBe('biscuit-linear-issue')
    expect(resource.id).toBe('ENG-46')
    expect(resource.attributes).toMatchObject({
      nativeId: 'issue-46',
      identifier: 'ENG-46',
      state: { id: 'state-doing', name: 'In Progress', type: 'started' },
      title: 'Fix login 46',
    })
    expect(resource.attributes).not.toHaveProperty('id')
    expect(nativeResource(stored(repoRecord)).attributes).toMatchObject({
      nativeId: 99,
      nativeType: 'public',
    })
    expect(nativeResource({ connector: 'x', type: 'y', id: '1', data: 'text' }).attributes).toEqual(
      {
        value: 'text',
      },
    )
  })

  test('toResource picks the view', () => {
    expect(toResource(stored(issues[0]!)).type).toBe('biscuit-work-item')
    expect(toResource(stored(issues[0]!), { view: 'native' }).type).toBe('biscuit-linear-issue')
    expect(toResource(stored(team)).type).toBe('biscuit-linear-team')
    expect(toResource(stored(team), { view: 'shared' })).toBeUndefined()
    expect(toResources(stored(issues[0]!)).map(resource => resource.type)).toEqual([
      'biscuit-linear-issue',
      'biscuit-work-item',
    ])
    expect(toResources(stored(team)).map(resource => resource.type)).toEqual([
      'biscuit-linear-team',
    ])
  })
})

describe('toDocument', () => {
  test('keeps the order, drops a second copy and carries the cursor', () => {
    const records = [issues[1]!, issues[0]!, issues[1]!].map(stored)
    const document = toDocument({ records, cursor: 'next-1' }, { sharedTypeOf })
    expect(document.data.map(resource => resource.id)).toEqual([
      'linear:issue:ENG-45',
      'linear:issue:ENG-46',
    ])
    expect(document.meta).toEqual({ cursor: 'next-1' })
    expect(document.included).toBeUndefined()
  })

  test('both: the native resources are included', () => {
    const document = toDocument({ records: [stored(issues[0]!)] }, { both: true })
    expect(document.data.map(resource => resource.type)).toEqual(['biscuit-work-item'])
    expect(document.included?.map(resource => resource.type)).toEqual(['biscuit-linear-issue'])
  })

  test('refsOf lists each ref of a page one time', () => {
    expect(
      refsOf([comments[0]!, comments[1]!, comments[4]!, issues[0]!]).map(ref => ref.id),
    ).toEqual(['user-ada', 'ENG-42', 'user-grace'])
  })
})

test('a link is a biscuit-link resource', () => {
  const from = { connector: 'linear', type: 'comment', id: 'comment-5' }
  const to = { connector: 'linear', type: 'issue', id: 'ENG-45' }
  const resource = linkResource({ from, to, relation: 'mentions', source: 'url' })
  expect(resource).toEqual({
    type: 'biscuit-link',
    id: 'linear%3Acomment%3Acomment-5|mentions|url|linear%3Aissue%3AENG-45',
    attributes: {
      relation: 'mentions',
      source: 'url',
      from,
      to,
      fromId: 'linear:comment:comment-5',
      toId: 'linear:issue:ENG-45',
    },
  })
})
