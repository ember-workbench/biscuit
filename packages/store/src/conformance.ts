// The conformance suite of the `Store` contract. Each implementation runs it: the Postgres
// store here, and the memory store of `@biscuit-ts/core`. It uses only the contract, so it has
// nothing of Postgres in it. Call it in a vitest file:
//
//   storeConformance('memory', () => memoryStore())
import type {
  Approval,
  Change,
  Connection,
  Credentials,
  Link,
  MirrorRecord,
  RecordRef,
  Store,
  StoredRecord,
  Visibility,
} from '@biscuit-ts/core'
import { beforeEach, describe, expect, it } from 'vitest'

/** Behaviour that the contract leaves open. A store that decides otherwise can skip the checks. */
export type ConformanceFeature =
  /** An empty tenant throws. */
  | 'empty-tenant-throws'
  /** With `visibility.scopes`, a connector that it does not name is not visible. */
  | 'scopes-fail-closed'
  /** `updateApproval` refuses a change of state that the current state does not allow. */
  | 'approval-compare-and-set'
  /** A match in the title ranks above a match in the text. */
  | 'search-ranking'

export interface ConformanceOptions {
  readonly skip?: readonly ConformanceFeature[]
}

const A = 'tenant-a'
const B = 'tenant-b'
const SEE_ALL: Visibility = {}

const ref = (connector: string, type: string, id: string): RecordRef => ({ connector, type, id })
const refs = (records: readonly RecordRef[]) =>
  records.map(record => `${record.connector}/${record.type}/${record.id}`)
const upsert = (record: MirrorRecord): Change => ({ op: 'upsert', record })
const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString()

function issue(id: string, extra: Partial<MirrorRecord> = {}): MirrorRecord {
  return {
    connector: 'github',
    type: 'issue',
    id,
    data: { number: Number(id) || 0, state: 'open', user: { login: 'ada' }, labels: ['bug'] },
    title: `Issue ${id}`,
    text: `The body of issue ${id}`,
    url: `https://example.test/issues/${id}`,
    updatedAt: at(Number(id) || 0),
    scope: 'acme/app',
    ...extra,
  }
}

/** Reads each page of a query and returns every record. */
async function all(
  store: Store,
  tenant: string,
  query: Parameters<Store['query']>[1],
  visibility: Visibility = SEE_ALL,
): Promise<StoredRecord[]> {
  const found: StoredRecord[] = []
  let cursor: string | undefined
  for (let page = 0; page < 1000; page++) {
    const result = await store.query(
      tenant,
      { ...query, ...(cursor === undefined ? {} : { cursor }) },
      visibility,
    )
    found.push(...result.records)
    if (result.cursor === undefined) return found
    cursor = result.cursor
  }
  throw new Error('The query never ended.')
}

/** Two issues and one pull request, for the tests of `query`. */
const githubChanges = (): Change[] => [
  upsert(
    issue('1', {
      shared: { type: 'work-item', title: 'Issue 1', state: 'open', kind: 'issue' },
    }),
  ),
  upsert(
    issue('2', {
      data: { number: 2, state: 'closed', user: { login: 'grace' }, labels: ['bug', 'p1'] },
      shared: { type: 'work-item', title: 'Issue 2', state: 'done', kind: 'issue' },
      scope: 'acme/site',
    }),
  ),
  upsert({
    connector: 'github',
    type: 'pull_request',
    id: '3',
    data: { number: 3, state: 'open', user: { login: 'ada' }, draft: true },
    title: 'Pull request 3',
    updatedAt: at(3),
    scope: 'acme/app',
    shared: {
      type: 'work-item',
      title: 'Pull request 3',
      state: 'open',
      kind: 'pull-request',
    },
  }),
]

/** Two messages in two channels, for the tests of `query`. */
const slackChanges = (): Change[] => [
  upsert({
    connector: 'slack',
    type: 'message',
    id: 'm1',
    data: { channel: 'C1', user: 'U1' },
    text: 'Please look at issue 1',
    updatedAt: at(4),
    scope: 'C1',
    shared: { type: 'message', body: 'Please look at issue 1' },
  }),
  upsert({
    connector: 'slack',
    type: 'message',
    id: 'm2',
    data: { channel: 'C2', user: 'U2' },
    text: 'A private note',
    updatedAt: at(5),
    scope: 'C2',
    shared: { type: 'message', body: 'A private note' },
  }),
]

export function storeConformance(
  name: string,
  makeStore: () => Promise<Store> | Store,
  options: ConformanceOptions = {},
): void {
  const has = (feature: ConformanceFeature) => !(options.skip ?? []).includes(feature)

  describe(`Store conformance: ${name}`, () => {
    let store: Store
    let count = 0
    const secret: Credentials = {
      accessToken: 'access-token-conformance',
      refreshToken: 'refresh-token-conformance',
      expiresAt: at(60),
      tokenType: 'bearer',
      extra: { webhookToken: 'webhook-token-conformance' },
    }

    const connect = (
      tenant: string,
      extra: Partial<Omit<Connection, 'createdAt' | 'updatedAt'>> = {},
      credentials: Credentials = secret,
    ): Promise<Connection> =>
      store.createConnection(
        {
          id: `conn-${++count}`,
          tenant,
          connector: 'github',
          kind: 'install',
          account: 'acme',
          status: 'connecting',
          scopes: ['repo'],
          meta: { installationId: 7 },
          ...extra,
        },
        credentials,
      )

    const approval = (tenant: string, extra: Partial<Approval> = {}): Approval => ({
      id: `approval-${++count}`,
      tenant,
      action: 'slack.messages.post',
      input: { channel: 'C1', text: 'hello' },
      connectionId: 'conn-x',
      caller: { tenant, userId: 'u1', agent: 'helper' },
      risk: 'public',
      state: 'pending',
      createdAt: at(count),
      ...extra,
    })

    beforeEach(async () => {
      store = await makeStore()
    })

    describe('connections', () => {
      it('creates, reads and lists a connection', async () => {
        const made = await connect(A, { kind: 'user', userId: 'u1', accountLabel: 'Acme Inc' })
        expect(made).toMatchObject({
          tenant: A,
          connector: 'github',
          kind: 'user',
          userId: 'u1',
          account: 'acme',
          accountLabel: 'Acme Inc',
          status: 'connecting',
          scopes: ['repo'],
          meta: { installationId: 7 },
        })
        expect(Number.isNaN(Date.parse(made.createdAt))).toBe(false)
        expect(Number.isNaN(Date.parse(made.updatedAt))).toBe(false)
        expect(await store.getConnection(A, made.id)).toEqual(made)
        expect(await store.getConnection(A, 'no-such-id')).toBeUndefined()
        expect(await store.listConnections(A)).toEqual([made])
      })

      it('filters the list by connector and by user', async () => {
        const github = await connect(A, { kind: 'user', userId: 'u1' })
        const slack = await connect(A, { connector: 'slack', kind: 'user', userId: 'u2' })
        const ids = async (filter: { connector?: string; userId?: string }) =>
          (await store.listConnections(A, filter)).map(connection => connection.id).sort()
        expect(await ids({})).toEqual([github.id, slack.id].sort())
        expect(await ids({ connector: 'slack' })).toEqual([slack.id])
        expect(await ids({ userId: 'u1' })).toEqual([github.id])
        expect(await ids({ connector: 'slack', userId: 'u1' })).toEqual([])
      })

      it('finds the connections of an account in each tenant', async () => {
        const one = await connect(A, { account: 'T123', connector: 'slack' })
        const two = await connect(B, { account: 'T123', connector: 'slack' })
        await connect(A, { account: 'T999', connector: 'slack' })
        await connect(A, { account: 'T123', connector: 'github' })
        const found = await store.findConnections('slack', 'T123')
        expect(found.map(connection => connection.id).sort()).toEqual([one.id, two.id].sort())
        expect(await store.findConnections('slack', 'nobody')).toEqual([])
      })

      it('updates only the fields of the patch', async () => {
        const made = await connect(A)
        const updated = await store.updateConnection(A, made.id, {
          status: 'live',
          scopes: ['repo', 'issues'],
        })
        expect(updated).toMatchObject({
          id: made.id,
          status: 'live',
          scopes: ['repo', 'issues'],
          meta: { installationId: 7 },
          account: 'acme',
        })
        expect(Date.parse(updated.updatedAt)).toBeGreaterThanOrEqual(Date.parse(made.createdAt))
        const again = await store.updateConnection(A, made.id, {
          meta: { teamId: 'T1' },
          accountLabel: 'Acme',
        })
        expect(again).toMatchObject({
          status: 'live',
          meta: { teamId: 'T1' },
          accountLabel: 'Acme',
        })
        expect(await store.getConnection(A, made.id)).toEqual(again)
        await expect(store.updateConnection(A, 'no-such-id', { status: 'live' })).rejects.toThrow()
      })

      it('keeps the credentials and replaces them', async () => {
        const made = await connect(A)
        expect(await store.getCredentials(made.id)).toEqual(secret)
        const next: Credentials = { accessToken: 'access-token-second', expiresAt: at(120) }
        await store.setCredentials(made.id, next)
        expect(await store.getCredentials(made.id)).toEqual(next)
        expect(await store.getCredentials('no-such-id')).toBeUndefined()
      })

      it('removes a connection with its credentials, records and sync state', async () => {
        const made = await connect(A)
        const kept = await connect(A, { connector: 'slack' })
        await store.applyChanges(made, [upsert(issue('1'))])
        await store.applyChanges(kept, [
          upsert({ connector: 'slack', type: 'message', id: 'm1', data: {}, text: 'kept' }),
        ])
        await store.setSyncState({
          connectionId: made.id,
          resource: 'issues',
          phase: 'poll',
          records: 1,
        })
        await store.removeConnection(A, made.id)
        expect(await store.getConnection(A, made.id)).toBeUndefined()
        expect(await store.getCredentials(made.id)).toBeUndefined()
        expect(await store.listSyncStates(made.id)).toEqual([])
        expect(refs(await all(store, A, {}))).toEqual(['slack/message/m1'])
        expect((await store.listConnections(A)).map(connection => connection.id)).toEqual([kept.id])
      })
    })

    describe('mirror', () => {
      it('stores a record and reads it back', async () => {
        const connection = await connect(A)
        const record = issue('1', {
          shared: { type: 'work-item', title: 'Issue 1', state: 'open', kind: 'issue' },
        })
        const changed = await store.applyChanges(connection, [upsert(record)])
        expect(refs(changed)).toEqual(['github/issue/1'])
        const stored = await store.getRecord(A, ref('github', 'issue', '1'))
        expect(stored).toMatchObject({
          tenant: A,
          connectionId: connection.id,
          connector: 'github',
          type: 'issue',
          id: '1',
          data: record.data,
          title: 'Issue 1',
          text: 'The body of issue 1',
          url: 'https://example.test/issues/1',
          scope: 'acme/app',
          shared: record.shared,
        })
        expect(Date.parse(stored!.updatedAt!)).toBe(Date.parse(record.updatedAt!))
        expect(Number.isNaN(Date.parse(stored!.syncedAt))).toBe(false)
        expect(stored!.deleted ?? false).toBe(false)
        expect(await store.getRecord(A, ref('github', 'issue', 'none'))).toBeUndefined()
      })

      it('returns only the refs that changed', async () => {
        const connection = await connect(A)
        await store.applyChanges(connection, [upsert(issue('1')), upsert(issue('2'))])
        // The same data again, with the keys of `data` in another order: nothing changed.
        const same = issue('1', {
          data: { labels: ['bug'], user: { login: 'ada' }, state: 'open', number: 1 },
        })
        expect(await store.applyChanges(connection, [upsert(same), upsert(issue('2'))])).toEqual([])
        const changed = await store.applyChanges(connection, [
          upsert(issue('1')),
          upsert(issue('2', { title: 'A new title' })),
          upsert(issue('3')),
        ])
        expect(refs(changed).sort()).toEqual(['github/issue/2', 'github/issue/3'])
        expect((await store.getRecord(A, ref('github', 'issue', '2')))?.title).toBe('A new title')
      })

      it('keeps the last change of a record in one batch', async () => {
        const connection = await connect(A)
        const changed = await store.applyChanges(connection, [
          upsert(issue('1', { title: 'first' })),
          upsert(issue('1', { title: 'second' })),
        ])
        expect(refs(changed)).toEqual(['github/issue/1'])
        expect((await store.getRecord(A, ref('github', 'issue', '1')))?.title).toBe('second')
      })

      it('ignores a refetch change', async () => {
        const connection = await connect(A)
        const changed = await store.applyChanges(connection, [
          { op: 'refetch', ref: ref('github', 'issue', '1') },
        ])
        expect(changed).toEqual([])
        expect(await store.getRecord(A, ref('github', 'issue', '1'))).toBeUndefined()
      })

      it('marks a deleted record, hides it from a query and removes its links', async () => {
        const connection = await connect(A)
        await store.applyChanges(connection, [upsert(issue('1')), upsert(issue('2'))])
        await store.putLinks(A, [
          {
            from: ref('github', 'issue', '1'),
            to: ref('github', 'issue', '2'),
            relation: 'mentions',
            source: 'key',
          },
          {
            from: ref('github', 'issue', '2'),
            to: ref('github', 'issue', '1'),
            relation: 'mentions',
            source: 'url',
          },
        ])
        const changed = await store.applyChanges(connection, [
          { op: 'delete', ref: ref('github', 'issue', '1') },
        ])
        expect(refs(changed)).toEqual(['github/issue/1'])
        // A store can keep a tombstone row. It reads as "not there".
        expect(await store.getRecord(A, ref('github', 'issue', '1'))).toBeUndefined()
        expect(refs(await all(store, A, {}))).toEqual(['github/issue/2'])
        expect(await store.links(A, ref('github', 'issue', '1'))).toEqual([])
        expect(await store.links(A, ref('github', 'issue', '2'))).toEqual([])
        // A second delete, and a delete of an unknown record, change nothing.
        expect(
          await store.applyChanges(connection, [
            { op: 'delete', ref: ref('github', 'issue', '1') },
            { op: 'delete', ref: ref('github', 'issue', 'unknown') },
          ]),
        ).toEqual([])
      })

      it('brings a deleted record back with an upsert', async () => {
        const connection = await connect(A)
        await store.applyChanges(connection, [upsert(issue('1'))])
        await store.applyChanges(connection, [{ op: 'delete', ref: ref('github', 'issue', '1') }])
        expect(refs(await store.applyChanges(connection, [upsert(issue('1'))]))).toEqual([
          'github/issue/1',
        ])
        expect(refs(await all(store, A, {}))).toEqual(['github/issue/1'])
      })

      it('takes a large batch', async () => {
        const connection = await connect(A)
        const changes = Array.from({ length: 1200 }, (_, index) => upsert(issue(String(index + 1))))
        expect(await store.applyChanges(connection, changes)).toHaveLength(1200)
        expect(await all(store, A, { limit: 500 })).toHaveLength(1200)
      })
    })

    describe('query', () => {
      let github: Connection
      let slack: Connection

      beforeEach(async () => {
        github = await connect(A)
        slack = await connect(A, { connector: 'slack', account: 'T1' })
        await store.applyChanges(github, githubChanges())
        await store.applyChanges(slack, slackChanges())
      })

      const ids = async (
        query: Parameters<Store['query']>[1],
        visibility: Visibility = SEE_ALL,
      ): Promise<string[]> => (await all(store, A, query, visibility)).map(record => record.id)

      it('returns each record, newest first, with no filter', async () => {
        expect(await ids({})).toEqual(['m2', 'm1', '3', '2', '1'])
        const page = await store.query(A, {}, SEE_ALL)
        expect(page.cursor).toBeUndefined()
        expect(page.records[0]).toMatchObject({ tenant: A, connectionId: slack.id, id: 'm2' })
      })

      it('filters by connector', async () => {
        expect(await ids({ connectors: ['slack'] })).toEqual(['m2', 'm1'])
        expect(await ids({ connectors: ['github', 'slack'] })).toHaveLength(5)
        expect(await ids({ connectors: ['linear'] })).toEqual([])
      })

      it('filters by native type and by shared type', async () => {
        expect(await ids({ type: 'issue' })).toEqual(['2', '1'])
        expect(await ids({ type: 'work-item' })).toEqual([])
        expect(await ids({ type: 'work-item', shared: true })).toEqual(['3', '2', '1'])
        expect(await ids({ type: 'message', shared: true, connectors: ['slack'] })).toEqual([
          'm2',
          'm1',
        ])
      })

      it('filters with `where` on dot paths of the data', async () => {
        expect(await ids({ where: { state: 'open' } })).toEqual(['3', '1'])
        expect(await ids({ where: { 'user.login': 'grace' } })).toEqual(['2'])
        expect(await ids({ where: { state: 'open', 'user.login': 'ada' }, type: 'issue' })).toEqual(
          ['1'],
        )
        expect(await ids({ where: { number: 3 } })).toEqual(['3'])
        expect(await ids({ where: { draft: true } })).toEqual(['3'])
        expect(await ids({ where: { labels: ['bug', 'p1'] } })).toEqual(['2'])
        expect(await ids({ where: { state: 'none' } })).toEqual([])
        // A value is data, never SQL.
        expect(await ids({ where: { state: "open' or '1'='1" } })).toEqual([])
        expect(await ids({ where: { "state' or '1'='1": 'open' } })).toEqual([])
      })

      it('filters with `where` on the shared record', async () => {
        expect(await ids({ shared: true, where: { state: 'open' } })).toEqual(['3', '1'])
        expect(
          await ids({ shared: true, type: 'work-item', where: { kind: 'pull-request' } }),
        ).toEqual(['3'])
      })

      it('keeps an event in the shared projection, and filters on its fields', async () => {
        const cal = await connect(A, { connector: 'cal', account: 'ada' })
        const event = (id: string, minute: number, more: object = {}): Change =>
          upsert({
            connector: 'cal',
            type: 'event',
            id,
            data: { etag: id },
            title: 'Salary review',
            updatedAt: at(minute),
            scope: 'work',
            shared: {
              type: 'event',
              title: 'Salary review',
              start: '2026-03-09T16:00:00Z',
              end: '2026-03-09T17:00:00Z',
              timeZone: 'America/Vancouver',
              status: 'confirmed',
              transparency: 'busy',
              attendees: [{ email: 'grace@example.test', response: 'accepted' }],
              calendar: ref('cal', 'calendar', 'work'),
              recurrence: { rule: 'FREQ=WEEKLY;BYDAY=MO', exceptions: ['2026-03-16T16:00:00Z'] },
              ...more,
            },
          })
        await store.applyChanges(cal, [
          event('e1', 6),
          event('e2', 7, { transparency: 'free' }),
          event('e3', 8, { status: 'cancelled', calendar: ref('cal', 'calendar', 'home') }),
        ])

        expect(await ids({ type: 'event', shared: true })).toEqual(['e3', 'e2', 'e1'])
        // What a free and busy query reads: the events that take time.
        expect(
          await ids({
            type: 'event',
            shared: true,
            where: { transparency: 'busy', status: 'confirmed' },
          }),
        ).toEqual(['e1'])
        expect(await ids({ shared: true, where: { 'calendar.id': 'home' } })).toEqual(['e3'])
        const [found] = await all(store, A, { ids: ['e1'] }, SEE_ALL)
        expect(found?.shared).toEqual({
          type: 'event',
          title: 'Salary review',
          start: '2026-03-09T16:00:00Z',
          end: '2026-03-09T17:00:00Z',
          timeZone: 'America/Vancouver',
          status: 'confirmed',
          transparency: 'busy',
          attendees: [{ email: 'grace@example.test', response: 'accepted' }],
          calendar: { connector: 'cal', type: 'calendar', id: 'work' },
          recurrence: { rule: 'FREQ=WEEKLY;BYDAY=MO', exceptions: ['2026-03-16T16:00:00Z'] },
        })
      })

      it('filters by ids', async () => {
        expect(await ids({ ids: ['1', 'm1', 'none'] })).toEqual(['m1', '1'])
        expect(await ids({ ids: ['1'], type: 'pull_request' })).toEqual([])
      })

      it('filters by a link, in each direction', async () => {
        await store.putLinks(A, [
          {
            from: ref('slack', 'message', 'm1'),
            to: ref('github', 'issue', '1'),
            relation: 'mentions',
            source: 'key',
          },
          {
            from: ref('github', 'pull_request', '3'),
            to: ref('github', 'issue', '1'),
            relation: 'closes',
            source: 'connector',
          },
        ])
        expect(await ids({ linkedTo: ref('github', 'issue', '1') })).toEqual(['m1', '3'])
        expect(await ids({ linkedTo: ref('slack', 'message', 'm1') })).toEqual(['1'])
        expect(await ids({ linkedTo: ref('github', 'issue', '1'), connectors: ['slack'] })).toEqual(
          ['m1'],
        )
        expect(await ids({ linkedTo: ref('github', 'issue', '2') })).toEqual([])
      })

      it('filters by `updatedSince` and sorts in each direction', async () => {
        expect(await ids({ updatedSince: at(3) })).toEqual(['m2', 'm1', '3'])
        expect(await ids({ order: 'updated-asc' })).toEqual(['1', '2', '3', 'm1', 'm2'])
        expect(await ids({ order: 'updated-asc', updatedSince: at(4) })).toEqual(['m1', 'm2'])
      })

      it('shows only the connections of the visibility', async () => {
        expect(await ids({}, { connections: [slack.id] })).toEqual(['m2', 'm1'])
        expect(await ids({}, { connections: [github.id, slack.id] })).toHaveLength(5)
        expect(await ids({}, { connections: [] })).toEqual([])
        expect(await ids({}, { connections: ['no-such-id'] })).toEqual([])
      })

      it('shows only the scopes of the visibility', async () => {
        expect(await ids({}, { scopes: { slack: ['C1'], github: 'all' } })).toEqual([
          'm1',
          '3',
          '2',
          '1',
        ])
        expect(await ids({}, { scopes: { slack: ['C1', 'C2'], github: ['acme/site'] } })).toEqual([
          'm2',
          'm1',
          '2',
        ])
        expect(await ids({}, { scopes: { slack: [], github: [] } })).toEqual([])
        expect(
          await ids({ search: 'private' }, { scopes: { slack: ['C1'], github: 'all' } }),
        ).toEqual([])
        expect(
          await ids(
            { connectors: ['slack'] },
            { connections: [slack.id], scopes: { slack: ['C2'] } },
          ),
        ).toEqual(['m2'])
      })

      it.runIf(has('scopes-fail-closed'))(
        'hides a connector that the scopes do not name',
        async () => {
          expect(await ids({}, { scopes: { slack: ['C1'] } })).toEqual(['m1'])
          expect(await ids({}, { scopes: {} })).toEqual([])
        },
      )

      it('searches the title and the text', async () => {
        const found = await store.query(A, { search: 'private note' }, SEE_ALL)
        expect(found.records.map(record => record.id)).toEqual(['m2'])
        expect(found.records[0]!.score).toBeGreaterThan(0)
        expect(await ids({ search: 'zebra' })).toEqual([])
        expect(await ids({ search: 'issue', connectors: ['slack'] })).toEqual(['m1'])
        expect((await ids({ search: 'issue', type: 'issue' })).sort()).toEqual(['1', '2'])
        expect(await ids({ search: 'issue' }, { connections: [slack.id] })).toEqual(['m1'])
      })

      it.runIf(has('search-ranking'))('ranks a match in the title first', async () => {
        await store.applyChanges(github, [
          upsert(
            issue('10', { title: 'Deploy pipeline is red', text: 'The build fails on main.' }),
          ),
          upsert(
            issue('11', {
              title: 'Flaky test',
              text: 'It fails once in ten runs. It blocks the deploy pipeline now and then.',
            }),
          ),
          upsert(issue('12', { title: 'Typo in the guide', text: 'A small fix.' })),
        ])
        const found = await store.query(A, { search: 'deploy pipeline' }, SEE_ALL)
        expect(found.records.map(record => record.id)).toEqual(['10', '11'])
        const scores = found.records.map(record => record.score!)
        expect(scores[0]).toBeGreaterThan(scores[1]!)
        // `updated-desc` with a search keeps the filter and sorts by time.
        const byTime = await store.query(
          A,
          { search: 'deploy pipeline', order: 'updated-desc' },
          SEE_ALL,
        )
        expect(byTime.records.map(record => record.id)).toEqual(['11', '10'])
      })

      it('uses a default limit of 50 and a cap of 500', async () => {
        const many = Array.from({ length: 520 }, (_, index) =>
          upsert(issue(String(100 + index), { updatedAt: at(100 + index) })),
        )
        await store.applyChanges(github, many)
        const first = await store.query(A, { type: 'issue' }, SEE_ALL)
        expect(first.records).toHaveLength(50)
        expect(first.cursor).toEqual(expect.any(String))
        const capped = await store.query(A, { type: 'issue', limit: 100_000 }, SEE_ALL)
        expect(capped.records).toHaveLength(500)
        expect(capped.cursor).toEqual(expect.any(String))
        const exact = await store.query(A, { type: 'pull_request', limit: 1 }, SEE_ALL)
        expect(exact.records).toHaveLength(1)
        expect(exact.cursor).toBeUndefined()
      })

      it('pages with a cursor: each record once, in order', async () => {
        // Many records share one time, so the cursor needs more than the time to be stable.
        const many = Array.from({ length: 23 }, (_, index) =>
          upsert(issue(String(100 + index), { updatedAt: at(50 + (index % 3)) })),
        )
        await store.applyChanges(github, many)
        for (const order of ['updated-desc', 'updated-asc'] as const) {
          const whole = await store.query(A, { type: 'issue', order, limit: 500 }, SEE_ALL)
          const paged = await all(store, A, { type: 'issue', order, limit: 4 })
          expect(paged).toHaveLength(25)
          expect(paged.map(record => record.id)).toEqual(whole.records.map(record => record.id))
          const times = paged.map(record => Date.parse(record.updatedAt!))
          expect(times).toEqual(
            [...times].sort((left, right) =>
              order === 'updated-asc' ? left - right : right - left,
            ),
          )
        }
      })

      it('keeps the pages stable when records change between pages', async () => {
        const many = Array.from({ length: 12 }, (_, index) =>
          upsert(issue(String(100 + index), { updatedAt: at(100 + index) })),
        )
        await store.applyChanges(github, many)
        const before = (await all(store, A, { type: 'issue', limit: 500 })).map(record => record.id)
        const first = await store.query(A, { type: 'issue', limit: 5 }, SEE_ALL)
        // A newer record arrives, and a record of the first page goes away.
        await store.applyChanges(github, [
          upsert(issue('999', { updatedAt: at(999) })),
          { op: 'delete', ref: ref('github', 'issue', first.records[0]!.id) },
        ])
        const rest = await all(store, A, { type: 'issue', limit: 5, cursor: first.cursor! })
        const seen = [...first.records, ...rest].map(record => record.id)
        expect(seen).toEqual(before)
        expect(new Set(seen).size).toBe(seen.length)
      })

      it('pages a search by relevance', async () => {
        const many = Array.from({ length: 9 }, (_, index) =>
          upsert(
            issue(String(200 + index), {
              title: index % 2 === 0 ? 'Quokka sighting' : 'Field report',
              text: 'A quokka was near the river.',
              updatedAt: at(200 + index),
            }),
          ),
        )
        await store.applyChanges(github, many)
        const whole = await store.query(A, { search: 'quokka', limit: 500 }, SEE_ALL)
        expect(whole.records).toHaveLength(9)
        const paged = await all(store, A, { search: 'quokka', limit: 2 })
        expect(paged.map(record => record.id)).toEqual(whole.records.map(record => record.id))
        const scores = paged.map(record => record.score!)
        expect(scores).toEqual([...scores].sort((left, right) => right - left))
      })
    })

    describe('links', () => {
      const link = (
        from: RecordRef,
        to: RecordRef,
        source = 'url',
        relation = 'mentions',
      ): Link => ({
        from,
        to,
        relation,
        source,
      })
      const one = ref('slack', 'message', 'm1')
      const two = ref('github', 'issue', '1')
      const three = ref('github', 'issue', '2')

      it('stores a link once and reads it from each end', async () => {
        await store.putLinks(A, [link(one, two), link(one, two)])
        await store.putLinks(A, [link(one, two)])
        expect(await store.links(A, one)).toEqual([link(one, two)])
        expect(await store.links(A, two)).toEqual([link(one, two)])
        expect(await store.links(A, three)).toEqual([])
        await store.putLinks(A, [])
      })

      it('keeps links that differ in relation or source', async () => {
        await store.putLinks(A, [
          link(one, two, 'url'),
          link(one, two, 'key'),
          link(one, two, 'rule:email', 'same-person'),
          link(three, one, 'url'),
        ])
        expect(await store.links(A, one)).toHaveLength(4)
        expect(await store.links(A, two)).toHaveLength(3)
      })

      it('clears the links from a record, for one source or for each', async () => {
        await store.putLinks(A, [
          link(one, two, 'url'),
          link(one, three, 'key'),
          link(two, one, 'url'),
        ])
        await store.clearLinks(A, one, 'url')
        expect(await store.links(A, one)).toEqual(
          expect.arrayContaining([link(one, three, 'key'), link(two, one, 'url')]),
        )
        expect(await store.links(A, one)).toHaveLength(2)
        await store.clearLinks(A, one)
        // The link that points at the record stays: only links from it go.
        expect(await store.links(A, one)).toEqual([link(two, one, 'url')])
      })
    })

    describe('sync state', () => {
      it('stores, replaces and lists the state of each resource', async () => {
        const connection = await connect(A)
        expect(await store.getSyncState(connection.id, 'issues')).toBeUndefined()
        expect(await store.listSyncStates(connection.id)).toEqual([])
        await store.setSyncState({
          connectionId: connection.id,
          resource: 'issues',
          phase: 'backfill',
          cursor: 'page-2',
          records: 100,
        })
        expect(await store.getSyncState(connection.id, 'issues')).toEqual({
          connectionId: connection.id,
          resource: 'issues',
          phase: 'backfill',
          cursor: 'page-2',
          records: 100,
        })
        await store.setSyncState({
          connectionId: connection.id,
          resource: 'issues',
          phase: 'poll',
          lastRunAt: at(1),
          nextRunAt: at(6),
          error: 'rate limited',
          records: 250,
        })
        const state = await store.getSyncState(connection.id, 'issues')
        expect(state).toMatchObject({ phase: 'poll', error: 'rate limited', records: 250 })
        // The new state has no cursor, so the old cursor is gone.
        expect(state!.cursor).toBeUndefined()
        expect(Date.parse(state!.lastRunAt!)).toBe(Date.parse(at(1)))
        expect(Date.parse(state!.nextRunAt!)).toBe(Date.parse(at(6)))
        await store.setSyncState({
          connectionId: connection.id,
          resource: 'pulls',
          phase: 'backfill',
          records: 0,
        })
        const resources = (await store.listSyncStates(connection.id)).map(item => item.resource)
        expect(resources.sort()).toEqual(['issues', 'pulls'])
        expect(await store.listSyncStates('no-such-id')).toEqual([])
      })
    })

    describe('deliveries', () => {
      it('claims a delivery id once', async () => {
        expect(await store.claimDelivery('github', 'delivery-1')).toBe(true)
        expect(await store.claimDelivery('github', 'delivery-1')).toBe(false)
        expect(await store.claimDelivery('github', 'delivery-2')).toBe(true)
        // The same id of another connector is another delivery.
        expect(await store.claimDelivery('slack', 'delivery-1')).toBe(true)
      })

      it('gives a delivery to one of many claims at one time', async () => {
        const claims = await Promise.all(
          Array.from({ length: 12 }, () => store.claimDelivery('github', 'delivery-race')),
        )
        expect(claims.filter(Boolean)).toHaveLength(1)
      })

      it('lets a released delivery be claimed again', async context => {
        if (!store.releaseDelivery) return context.skip()
        expect(await store.claimDelivery('github', 'delivery-3')).toBe(true)
        await store.releaseDelivery('github', 'delivery-3')
        expect(await store.claimDelivery('github', 'delivery-3')).toBe(true)
        expect(await store.claimDelivery('github', 'delivery-3')).toBe(false)
      })
    })

    describe('leases', () => {
      const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

      it('gives a key to one of many holders at one time', async context => {
        if (!store.lease) return context.skip()
        const tries = await Promise.all(
          Array.from({ length: 12 }, () => store.lease?.('lease-race', 60_000)),
        )
        const held = tries.filter(lease => lease !== undefined)
        expect(held).toHaveLength(1)
        // Another key is another lease.
        expect(await store.lease('lease-other', 60_000)).toBeDefined()
        expect(await store.lease('lease-race', 60_000)).toBeUndefined()
        await held[0]?.release()
        const next = await store.lease('lease-race', 60_000)
        expect(next).toBeDefined()
        expect(next?.token).not.toBe(held[0]?.token)
      })

      it('never lets two holders overlap', async context => {
        if (!store.lease) return context.skip()
        let holding = 0
        let most = 0
        let turns = 0
        const holder = async () => {
          for (let round = 0; round < 15; round++) {
            const lease = await store.lease?.('lease-overlap', 60_000)
            if (!lease) {
              await wait(1)
              continue
            }
            holding += 1
            most = Math.max(most, holding)
            turns += 1
            await wait(2)
            holding -= 1
            await lease.release()
          }
        }
        await Promise.all(Array.from({ length: 6 }, holder))
        expect(most).toBe(1)
        expect(turns).toBeGreaterThan(1)
      })

      it('lets an expired lease be taken over, and fails the renew of the stale holder', async context => {
        if (!store.lease) return context.skip()
        const stale = await store.lease('lease-expiry', 40)
        expect(stale).toBeDefined()
        await wait(120)
        // Expired and not yet taken: the holder cannot bring it back.
        expect(await stale?.renew()).toBe(false)
        const fresh = await store.lease('lease-expiry', 60_000)
        expect(fresh).toBeDefined()
        expect(await stale?.renew(60_000)).toBe(false)
        // The release of the stale holder does not free the lease of the new one.
        await stale?.release()
        expect(await store.lease('lease-expiry', 60_000)).toBeUndefined()
        expect(await fresh?.renew()).toBe(true)
      })

      it('keeps a lease that the holder renews', async context => {
        if (!store.lease) return context.skip()
        const lease = await store.lease('lease-renew', 400)
        await wait(250)
        expect(await lease?.renew()).toBe(true)
        await wait(250)
        // 500 ms after the acquire: only the renew keeps it.
        expect(await store.lease('lease-renew', 400)).toBeUndefined()
        expect(await lease?.renew(60_000)).toBe(true)
      })

      it('refuses a key that is empty and a ttl that is not above 0', async context => {
        if (!store.lease) return context.skip()
        await expect(store.lease('', 1000)).rejects.toThrow()
        await expect(store.lease('lease-bad', 0)).rejects.toThrow()
      })
    })

    describe('syncable connections', () => {
      it('lists the connections of each tenant that are not removed, in pages', async context => {
        if (!store.listSyncableConnections) return context.skip()
        const made = [await connect(A), await connect(B), await connect(A), await connect(B)]
        await store.updateConnection(B, made[1]!.id, { status: 'removed' })
        const want = [made[0]!.id, made[2]!.id, made[3]!.id].sort()
        const whole = await store.listSyncableConnections()
        expect(whole.connections.map(connection => connection.id).sort()).toEqual(want)
        expect(whole.cursor).toBeUndefined()

        const found: string[] = []
        let cursor: string | undefined
        for (let page = 0; page < 10; page++) {
          const result = await store.listSyncableConnections({
            limit: 2,
            ...(cursor === undefined ? {} : { cursor }),
          })
          expect(result.connections.length).toBeLessThanOrEqual(2)
          found.push(...result.connections.map(connection => connection.id))
          cursor = result.cursor
          if (cursor === undefined) break
        }
        expect(found.sort()).toEqual(want)
        // The secret part never comes with a connection.
        expect(JSON.stringify(whole)).not.toContain(secret.accessToken)
      })

      it('does not list a connection after removeConnection', async context => {
        if (!store.listSyncableConnections) return context.skip()
        const gone = await connect(A)
        const kept = await connect(A)
        await store.removeConnection(A, gone.id)
        const { connections } = await store.listSyncableConnections()
        expect(connections.map(connection => connection.id)).toEqual([kept.id])
      })
    })

    describe('approvals', () => {
      it('creates, reads and lists approvals', async () => {
        const first = await store.createApproval(approval(A, { reason: 'A public message' }))
        const second = await store.createApproval(approval(A, { input: ['a', 1, null] }))
        expect(first).toMatchObject({
          tenant: A,
          action: 'slack.messages.post',
          input: { channel: 'C1', text: 'hello' },
          connectionId: 'conn-x',
          caller: { tenant: A, userId: 'u1', agent: 'helper' },
          risk: 'public',
          reason: 'A public message',
          state: 'pending',
        })
        expect(await store.getApproval(A, first.id)).toEqual(first)
        expect((await store.getApproval(A, second.id))?.input).toEqual(['a', 1, null])
        expect(await store.getApproval(A, 'no-such-id')).toBeUndefined()
        const listed = (await store.listApprovals(A)).map(item => item.id).sort()
        expect(listed).toEqual([first.id, second.id].sort())
      })

      it('approves, stores the result and filters by state', async () => {
        const made = await store.createApproval(approval(A))
        const other = await store.createApproval(approval(A))
        const approved = await store.updateApproval(A, made.id, {
          state: 'approved',
          decidedBy: 'u9',
          decidedAt: at(30),
        })
        expect(approved).toMatchObject({ id: made.id, state: 'approved', decidedBy: 'u9' })
        expect(Date.parse(approved.decidedAt!)).toBe(Date.parse(at(30)))
        const done = await store.updateApproval(A, made.id, { result: { ok: true, ts: '1.2' } })
        expect(done).toMatchObject({ state: 'approved', result: { ok: true, ts: '1.2' } })
        expect(done.input).toEqual(made.input)
        expect(await store.getApproval(A, made.id)).toEqual(done)
        const states = async (state: Approval['state']) =>
          (await store.listApprovals(A, { state })).map(item => item.id)
        expect(await states('approved')).toEqual([made.id])
        expect(await states('pending')).toEqual([other.id])
        expect(await states('rejected')).toEqual([])
        await expect(store.updateApproval(A, 'no-such-id', { state: 'approved' })).rejects.toThrow()
      })

      it('records a rejection and a failure', async () => {
        const rejected = await store.createApproval(approval(A))
        expect(
          await store.updateApproval(A, rejected.id, { state: 'rejected', decidedBy: 'u9' }),
        ).toMatchObject({ state: 'rejected', decidedBy: 'u9' })
        const failed = await store.createApproval(approval(A))
        await store.updateApproval(A, failed.id, { state: 'approved', decidedBy: 'u9' })
        expect(
          await store.updateApproval(A, failed.id, { state: 'failed', error: 'channel_not_found' }),
        ).toMatchObject({ state: 'failed', error: 'channel_not_found', decidedBy: 'u9' })
      })

      it.runIf(has('approval-compare-and-set'))('refuses a second approve', async () => {
        const made = await store.createApproval(approval(A))
        await store.updateApproval(A, made.id, { state: 'approved', decidedBy: 'u1' })
        await expect(
          store.updateApproval(A, made.id, { state: 'approved', decidedBy: 'u2' }),
        ).rejects.toThrow()
        await expect(store.updateApproval(A, made.id, { state: 'rejected' })).rejects.toThrow()
        expect(await store.getApproval(A, made.id)).toMatchObject({
          state: 'approved',
          decidedBy: 'u1',
        })
        const rejected = await store.createApproval(approval(A))
        await store.updateApproval(A, rejected.id, { state: 'rejected' })
        await expect(store.updateApproval(A, rejected.id, { state: 'approved' })).rejects.toThrow()
      })

      it.runIf(has('approval-compare-and-set'))(
        'lets one of many approves at one time win',
        async () => {
          const made = await store.createApproval(approval(A))
          const results = await Promise.allSettled(
            Array.from({ length: 8 }, (_, index) =>
              store.updateApproval(A, made.id, { state: 'approved', decidedBy: `u${index}` }),
            ),
          )
          const won = results.filter(result => result.status === 'fulfilled')
          expect(won).toHaveLength(1)
          const winner = (won[0] as PromiseFulfilledResult<Approval>).value
          expect(await store.getApproval(A, made.id)).toMatchObject({
            state: 'approved',
            decidedBy: winner.decidedBy,
          })
        },
      )
    })

    describe('tenants', () => {
      it('never shows the rows of one tenant to another tenant', async () => {
        const mine = await connect(A, { kind: 'user', userId: 'u1' })
        const theirs = await connect(B, { kind: 'user', userId: 'u1' })
        await store.applyChanges(mine, [upsert(issue('1', { text: 'a secret plan' }))])
        await store.applyChanges(theirs, [upsert(issue('2', { text: 'their own plan' }))])
        const a1 = ref('github', 'issue', '1')
        const a2 = ref('github', 'issue', '2')
        await store.putLinks(A, [{ from: a1, to: a2, relation: 'mentions', source: 'url' }])
        const pending = await store.createApproval(approval(A))

        // connections
        expect(await store.getConnection(B, mine.id)).toBeUndefined()
        expect((await store.listConnections(B)).map(connection => connection.id)).toEqual([
          theirs.id,
        ])
        expect(await store.listConnections(B, { userId: 'u1', connector: 'github' })).toHaveLength(
          1,
        )
        await expect(store.updateConnection(B, mine.id, { status: 'removed' })).rejects.toThrow()
        await store.removeConnection(B, mine.id)
        expect(await store.getConnection(A, mine.id)).toMatchObject({ status: 'connecting' })
        expect(await store.getCredentials(mine.id)).toEqual(secret)

        // mirror
        expect(await store.getRecord(B, a1)).toBeUndefined()
        expect(refs(await all(store, B, {}))).toEqual(['github/issue/2'])
        expect(refs(await all(store, B, { search: 'plan' }))).toEqual(['github/issue/2'])
        expect(await all(store, B, { search: 'secret' })).toEqual([])
        expect(await all(store, B, { ids: ['1'] })).toEqual([])
        expect(await all(store, B, { linkedTo: a1 })).toEqual([])
        expect(await all(store, B, {}, { connections: [mine.id] })).toEqual([])
        expect(refs(await all(store, A, { linkedTo: a1 }))).toEqual([])
        // A connection object with another tenant cannot write into the tenant of the connection.
        await expect(
          store.applyChanges({ ...mine, tenant: B }, [upsert(issue('3'))]),
        ).rejects.toThrow()
        expect(await store.getRecord(A, ref('github', 'issue', '3'))).toBeUndefined()
        expect(await store.getRecord(B, ref('github', 'issue', '3'))).toBeUndefined()
        // A delete in one tenant leaves the record of the other.
        await store.applyChanges(theirs, [{ op: 'delete', ref: a1 }])
        expect(refs(await all(store, A, {}))).toEqual(['github/issue/1'])

        // links
        expect(await store.links(B, a1)).toEqual([])
        expect(await store.links(B, a2)).toEqual([])
        await store.clearLinks(B, a1)
        expect(await store.links(A, a1)).toHaveLength(1)

        // approvals
        expect(await store.getApproval(B, pending.id)).toBeUndefined()
        expect(await store.listApprovals(B)).toEqual([])
        await expect(store.updateApproval(B, pending.id, { state: 'approved' })).rejects.toThrow()
        expect(await store.getApproval(A, pending.id)).toMatchObject({ state: 'pending' })

        // the removal of the connection of one tenant leaves the other
        await store.removeConnection(B, theirs.id)
        expect(await all(store, B, {})).toEqual([])
        expect(refs(await all(store, A, {}))).toEqual(['github/issue/1'])
        expect(await store.links(A, a1)).toHaveLength(1)
      })

      it.runIf(has('empty-tenant-throws'))('refuses an empty tenant', async () => {
        const connection = await connect(A)
        const one = ref('github', 'issue', '1')
        const calls: (() => Promise<unknown>)[] = [
          () => connect(''),
          () => store.getConnection('', connection.id),
          () => store.listConnections(''),
          () => store.updateConnection('', connection.id, { status: 'live' }),
          () => store.removeConnection('', connection.id),
          () => store.applyChanges({ ...connection, tenant: '' }, [upsert(issue('1'))]),
          () => store.getRecord('', one),
          () => store.query('', {}, SEE_ALL),
          () => store.putLinks('', [{ from: one, to: one, relation: 'mentions', source: 'url' }]),
          () => store.clearLinks('', one),
          () => store.links('', one),
          () => store.createApproval(approval('')),
          () => store.getApproval('', 'x'),
          () => store.listApprovals(''),
          () => store.updateApproval('', 'x', { state: 'approved' }),
        ]
        // `async`: a store that throws at once counts too.
        for (const call of calls) await expect((async () => call())()).rejects.toThrow()
        expect(await store.getConnection(A, connection.id)).toMatchObject({ status: 'connecting' })
      })
    })
  })
}
