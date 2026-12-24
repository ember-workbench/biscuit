import { readFileSync } from 'node:fs'
import { BiscuitError, type Caller, type SharedRecord, type Visibility } from '@biscuit-ts/core'
import { harness } from '@biscuit-ts/test-support'
import { describe, expect, it } from 'vitest'
import { authorizeRoom, sharedResource, visibilityCovers } from '../src/index.js'
import {
  attributeName,
  dasherize,
  isBiscuitRoom,
  parseRoomName,
  parseSharedResourceId,
  resourceType,
  roomName,
  SHARED_OPTIONAL_FIELDS,
  SHARED_REQUIRED_FIELDS,
  SHARED_RESOURCE_TYPES,
  sharedResourceId,
  sharedResourceType,
} from '../src/names.js'

describe('room names', () => {
  it('writes and reads a room name', () => {
    expect(roomName('org-1', 'github', 'acme/app')).toBe('biscuit/org-1/github:acme%2Fapp')
    expect(roomName('org-1', 'github')).toBe('biscuit/org-1/github:all')
    expect(parseRoomName('biscuit/org-1/github:acme%2Fapp')).toEqual({
      tenant: 'org-1',
      connector: 'github',
      scope: 'acme/app',
    })
    expect(parseRoomName('biscuit/org-1/github:all')).toEqual({
      tenant: 'org-1',
      connector: 'github',
    })
  })

  it('keeps each part apart, whatever characters it has', () => {
    for (const [tenant, connector, scope] of [
      ['a/b', 'c:d', 'e/f:g'],
      ['t', 'slack', 'all'],
      ['t', 'slack', 'ALL'],
      ['été', 'x', "it's (a) *"],
      ['t', 'x', '%61ll'],
      ['t%2Fu', 'x', ' '],
    ] as const) {
      const room = roomName(tenant, connector, scope)
      expect(parseRoomName(room), room).toEqual({ tenant, connector, scope })
      expect(room.slice('biscuit/'.length).split('/')).toHaveLength(2)
    }
    expect(roomName('t', 'slack', 'all')).not.toBe(roomName('t', 'slack'))
    expect(() => roomName('', 'x')).toThrow()
    expect(() => roomName('t', '')).toThrow()
    expect(roomName('t', 'slack', '')).toBe(roomName('t', 'slack'))
  })

  it('refuses each name that roomName did not write', () => {
    for (const room of [
      'notes:1',
      'biscuit/',
      'biscuit/t/github',
      'biscuit/t/github:',
      'biscuit/t/github:a/b',
      'biscuit/t/u/github:a',
      'biscuit/t/github:a:b',
      'biscuit/t/github:%zz',
      'biscuit/t/github:%41',
      'biscuit//github:a',
      'biscuit/%zz/github:a',
      'biscuit/t/%zz:a',
    ]) {
      expect(parseRoomName(room), room).toBeUndefined()
    }
    expect(isBiscuitRoom('biscuit/x')).toBe(true)
    expect(isBiscuitRoom('user:1')).toBe(false)
  })
})

describe('resource types', () => {
  it('makes one dasherized type for each native and shared type', () => {
    expect(resourceType('github', 'pull_request')).toBe('biscuit-github-pull-request')
    expect(resourceType('slack', 'message')).toBe('biscuit-slack-message')
    expect(resourceType('linear', 'IssueLabel')).toBe('biscuit-linear-issue-label')
    expect(dasherize('__Team  Member__')).toBe('team-member')
    expect(sharedResourceType('work-item')).toBe('biscuit-work-item')
    expect(SHARED_RESOURCE_TYPES).toEqual([
      'biscuit-person',
      'biscuit-message',
      'biscuit-thread',
      'biscuit-work-item',
      'biscuit-repo',
      'biscuit-event',
    ])
    const ref = { connector: 'github', type: 'pull_request', id: 'a:b:c' }
    expect(sharedResourceId(ref)).toBe('github:pull_request:a:b:c')
    expect(parseSharedResourceId('github:pull_request:a:b:c')).toEqual(ref)
    expect(attributeName('id')).toBe('nativeId')
    expect(attributeName('type')).toBe('nativeType')
    expect(attributeName('constructor')).toBe('constructor')
  })

  it('has a browser-safe build of the names with no import', () => {
    const built = readFileSync(new URL('../dist/names.js', import.meta.url), 'utf8')
    expect(built).not.toMatch(/\bimport\b|\brequire\(|node:|process\./)
    expect(built).toContain('roomName')
  })
})

describe('authorizeRoom', () => {
  const tracker = {
    id: 'tracker',
    name: 'Tracker',
    baseUrl: 'https://api.tracker.test',
    auth: [],
    actions: [],
    types: [],
  }
  type User = { id: string; tenant?: string }
  const caller = (user: User): Caller | undefined =>
    user.tenant === undefined ? undefined : { tenant: user.tenant, userId: user.id }
  const room = roomName('tenant-1', 'tracker', 'acme/app')
  const ada: User = { id: 'ada', tenant: 'tenant-1' }

  async function hook(visibility: Visibility | 'refuse' | (() => never), mode?: 'development') {
    const h = await harness(tracker, { connection: { kind: 'install' }, ...(mode ? { mode } : {}) })
    const errors: unknown[] = []
    const policy =
      visibility === undefined
        ? undefined
        : { filterQuery: () => (typeof visibility === 'function' ? visibility() : visibility) }
    return {
      errors,
      h,
      authorize: authorizeRoom<User>(h.biscuit, {
        caller,
        policy,
        onError: error => errors.push(error),
      }),
    }
  }

  it('lets a caller join a room that the policy shows', async () => {
    expect(await (await hook({})).authorize(ada, room, 'join')).toBe(true)
    expect(await (await hook({ scopes: { tracker: 'all' } })).authorize(ada, room, 'join')).toBe(
      true,
    )
    expect(
      await (await hook({ scopes: { tracker: ['acme/app'] } })).authorize(ada, room, 'join'),
    ).toBe(true)
    expect(await (await hook({ connections: ['connection-1'] })).authorize(ada, room, 'join')).toBe(
      true,
    )
  })

  it('fails closed', async () => {
    const cases: [Visibility | 'refuse' | (() => never), User | null, string][] = [
      ['refuse', ada, room],
      [{ scopes: {} }, ada, room],
      [{ scopes: { tracker: ['acme/other'] } }, ada, room],
      [{ scopes: { github: 'all' } }, ada, room],
      [{ scopes: { tracker: ['all'] } }, ada, roomName('tenant-1', 'tracker')],
      [{ connections: [] }, ada, room],
      [{ connections: ['another'] }, ada, room],
      [null as never, ada, room],
      [{ scopes: 'all' as never }, ada, room],
      [{}, null, room],
      [{}, { id: 'x' }, room],
      [{}, { id: 'x', tenant: '' }, room],
      [{}, { id: 'm', tenant: 'tenant-2' }, room],
      [{}, ada, roomName('tenant-1', 'unknown', 'acme/app')],
      [{}, ada, 'biscuit/tenant-1/tracker:a/b'],
      [{}, ada, 'notes:1'],
    ]
    for (const [visibility, user, name] of cases) {
      const { authorize } = await hook(visibility)
      expect(await authorize(user, name, 'join'), JSON.stringify([visibility, user, name])).toBe(
        false,
      )
    }
    const thrower = await hook(() => {
      throw new Error('policy failed')
    })
    expect(await thrower.authorize(ada, room, 'join')).toBe(false)
    expect(thrower.errors).toHaveLength(1)
  })

  it('never allows a write, also for a caller that can join', async () => {
    const { authorize } = await hook({})
    expect(await authorize(ada, room, 'write')).toBe(false)
    expect(await authorize(ada, room, 'anything' as never)).toBe(false)
  })

  it('refuses with no policy, but in development mode', async () => {
    // `policy: null`: the runtime has no policy. The harness sets `allowAll()` by default.
    const production = await harness(tracker, { connection: { kind: 'install' }, policy: null })
    expect(await authorizeRoom<User>(production.biscuit, { caller })(ada, room, 'join')).toBe(false)
    const development = await harness(tracker, {
      connection: { kind: 'install' },
      policy: null,
      mode: 'development',
    })
    expect(await authorizeRoom<User>(development.biscuit, { caller })(ada, room, 'join')).toBe(true)
    expect(
      await authorizeRoom<User>(development.biscuit, { caller })(
        { id: 'm', tenant: 'tenant-2' },
        room,
        'join',
      ),
    ).toBe(false)
  })

  it('gives the other rooms to the host app', async () => {
    const h = await harness(tracker, { connection: { kind: 'install' }, policy: null })
    const authorize = authorizeRoom<User>(h.biscuit, {
      caller,
      otherRooms: (_user, name, action) => name === 'notes:1' && action === 'join',
    })
    expect(await authorize(null, 'notes:1', 'join')).toBe(true)
    expect(await authorize(null, 'notes:1', 'write')).toBe(false)
    expect(await authorize(ada, room, 'join')).toBe(false)
  })

  it('reads a visibility', () => {
    const parts = { tenant: 't', connector: 'tracker', scope: 's' }
    expect(visibilityCovers({}, parts, [])).toBe(true)
    expect(visibilityCovers({ connections: ['a', 'b'] }, parts, ['a'])).toBe(true)
    expect(visibilityCovers({ connections: ['a'] }, parts, ['a', 'b'])).toBe(false)
    expect(visibilityCovers({ connections: ['a'] }, parts, [])).toBe(false)
    expect(visibilityCovers({ connections: 'ab' as never }, parts, ['a'])).toBe(false)
    expect(visibilityCovers('all' as never, parts, [])).toBe(false)
    expect(visibilityCovers({ scopes: { tracker: 's' } as never }, parts, [])).toBe(false)
    const none = { tenant: 't', connector: 'tracker' }
    expect(visibilityCovers({ scopes: { tracker: [undefined] } as never }, none, [])).toBe(false)
    // A name that each object has is not a connector with a scope list.
    const named = { ...parts, connector: 'constructor' }
    expect(visibilityCovers({ scopes: Object.create({ constructor: 'all' }) }, named, [])).toBe(
      false,
    )
  })

  describe('with a runtime of the test', () => {
    const connections = [
      { id: 'a', status: 'active' },
      { id: 'b', status: 'removed' },
    ]
    const setup = (more: Record<string, unknown> = {}, options: Record<string, unknown> = {}) => {
      const errors: unknown[] = []
      const listed: unknown[] = []
      const runtime = {
        mode: 'production',
        connectors: new Map([['tracker', {}]]),
        store: {
          listConnections: async (...args: unknown[]) => {
            listed.push(args)
            return connections
          },
        },
        ...more,
      } as unknown as Parameters<typeof authorizeRoom<User>>[0]
      const join = authorizeRoom<User>(runtime, {
        caller,
        onError: error => errors.push(error),
        ...options,
      })
      return {
        errors,
        listed,
        join: () => join(ada, room, 'join'),
        joinAs: (user: unknown) => join(user as User, room, 'join'),
      }
    }

    it('needs a true answer of otherRooms, and refuses with no otherRooms', async () => {
      const authorize = (otherRooms?: () => never) =>
        authorizeRoom<User>({} as never, { caller, otherRooms })(ada, 'notes:1', 'join')
      expect(await authorize(() => 'yes' as never)).toBe(false)
      expect(await authorize(() => Promise.resolve(true) as never)).toBe(true)
      expect(await authorize()).toBe(false)
    })

    it('refuses a user or a caller that is not complete, with no error', async () => {
      const { join, joinAs, errors } = setup(
        { visibility: () => ({}) },
        { caller: () => caller(ada) },
      )
      expect(await join()).toBe(true)
      expect(await joinAs(null)).toBe(false)
      expect(await joinAs(undefined)).toBe(false)
      for (const tenant of [undefined, 1, ' ', 'tenant-2']) {
        const other = setup({ visibility: () => ({}) }, { caller: () => ({ tenant }) })
        expect(await other.join(), String(tenant)).toBe(false)
        expect(other.errors).toEqual([])
      }
      expect(errors).toEqual([])
    })

    it('reads the connections only for a visibility with connections', async () => {
      const all = setup({ visibility: () => ({}) })
      await all.join()
      expect(all.listed).toEqual([])
      const some = setup({ visibility: () => ({ connections: ['a'] }) })
      // The removed connection `b` does not count.
      expect(await some.join()).toBe(true)
      expect(some.listed).toEqual([['tenant-1', { connector: 'tracker' }]])
    })

    it('reports a fault of the runtime, and not a refusal', async () => {
      const failing = (error: Error) => setup({ visibility: () => Promise.reject(error) })
      for (const code of ['REFUSED', 'NO_POLICY'] as const) {
        const refused = failing(new BiscuitError(code, 'no'))
        expect(await refused.join()).toBe(false)
        expect(refused.errors).toEqual([])
      }
      const fault = new BiscuitError('CONFIG', 'down')
      const failed = failing(fault)
      expect(await failed.join()).toBe(false)
      expect(failed.errors).toEqual([fault])
    })

    it('refuses an answer that is not a visibility', async () => {
      for (const answer of ['refuse', 'all', null, []]) {
        const { join, errors } = setup({ visibility: () => answer })
        expect(await join()).toBe(false)
        expect(errors).toEqual([])
      }
    })

    it('with no visibility in the runtime, permits only the development mode', async () => {
      expect(await setup().join()).toBe(false)
      expect(await setup({ mode: 'development' }).join()).toBe(true)
    })

    it('refuses after an onError that throws', async () => {
      const broken = setup(
        { visibility: () => Promise.reject(new Error('down')) },
        {
          onError: () => {
            throw new Error('broken')
          },
        },
      )
      expect(await broken.join()).toBe(false)
    })
  })
})

describe('the shared resource and absent fields', () => {
  it('lists each field of each shared type one time', () => {
    for (const type of ['person', 'message', 'thread', 'work-item', 'repo', 'event'] as const) {
      const all = [...SHARED_REQUIRED_FIELDS[type], ...SHARED_OPTIONAL_FIELDS[type]]
      expect(new Set(all).size, type).toBe(all.length)
      expect(SHARED_RESOURCE_TYPES).toContain(sharedResourceType(type))
    }
    // The lists follow the shared types of `@biscuit-ts/core`. This object fails to compile
    // when a type gets a field that no list has.
    const fields: { [T in SharedRecord as T['type']]: Record<Exclude<keyof T, 'type'>, true> } = {
      person: { name: true, handle: true, email: true, avatarUrl: true, bot: true },
      message: { body: true, author: true, thread: true, sentAt: true },
      thread: { title: true, container: true, author: true, startedAt: true, resolved: true },
      'work-item': {
        title: true,
        body: true,
        key: true,
        state: true,
        stateLabel: true,
        kind: true,
        author: true,
        assignees: true,
        repo: true,
        labels: true,
        createdAt: true,
        closedAt: true,
      },
      repo: { name: true, fullName: true, description: true, private: true, defaultBranch: true },
      event: {
        title: true,
        description: true,
        start: true,
        end: true,
        allDay: true,
        timeZone: true,
        status: true,
        transparency: true,
        location: true,
        meetingUrl: true,
        organizer: true,
        attendees: true,
        calendar: true,
        uid: true,
        recurrence: true,
        series: true,
        occurrenceId: true,
      },
    }
    for (const [type, names] of Object.entries(fields)) {
      const listed = [
        ...SHARED_REQUIRED_FIELDS[type as keyof typeof fields],
        ...SHARED_OPTIONAL_FIELDS[type as keyof typeof fields],
      ]
      expect(listed.sort(), type).toEqual(Object.keys(names).sort())
    }
  })

  it('sends null for a field that a record lost, and keeps the other attributes', () => {
    const base = { connector: 'chat', type: 'user', id: 'u1', data: {} }
    const before = sharedResource({
      ...base,
      shared: { type: 'person', name: 'Ada', email: 'ada@example.test', bot: false },
    })
    expect(before?.attributes).toEqual({
      name: 'Ada',
      email: 'ada@example.test',
      bot: false,
      handle: null,
      avatarUrl: null,
      connector: 'chat',
      nativeType: 'user',
      nativeId: 'u1',
    })
    // The email goes away in the service: the next push clears it.
    const after = sharedResource({ ...base, shared: { type: 'person', name: 'Ada' } })
    expect(after?.attributes).toMatchObject({ name: 'Ada', email: null, bot: null })
  })

  it('does not replace the title of the record with null', () => {
    const thread = sharedResource({
      connector: 'chat',
      type: 'thread',
      id: 't1',
      data: {},
      title: 'The record title',
      shared: { type: 'thread' },
    })
    expect(thread?.attributes).toMatchObject({ title: 'The record title', resolved: null })
  })
})
