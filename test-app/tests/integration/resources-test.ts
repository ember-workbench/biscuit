import { module, test } from 'qunit'
import { setupTest } from 'ember-qunit'
import { settled } from '@ember/test-helpers'
import { tracked } from '@glimmer/tracking'
import { setOwner } from '@ember/owner'
import { destroy } from '@ember/destroyable'
import { json, problem } from '@harnessed-ts/ember/mock'
import type { Query, RecordRef, StoredRecord } from '@biscuit-ts/core'
import {
  actions,
  approvals,
  connections,
  connectors,
  links,
  query,
  record,
  type BiscuitClient,
  type LiveAdapter,
  type LiveUpsert,
} from '@biscuit-ts/ember'
import { api, biscuitService, gate, setupApi } from 'test-app/tests/helpers/api'
import {
  actionMeta,
  approval,
  connection,
  github,
  link,
  problemOf,
  refOf,
  stored,
} from 'test-app/tests/helpers/fixtures'

class Search {
  @tracked text = 'build'
  @tracked ref: RecordRef | undefined = { connector: 'github', type: 'issue', id: '42' }
}

class Filter {
  @tracked state: 'pending' | 'rejected' | undefined = 'pending'
  @tracked connector = 'github'
}

/** A live adapter for the tests: it keeps the listeners of each room. */
class FakeLive implements LiveAdapter {
  listeners = new Map<
    string,
    Set<{ upsert: (c: LiveUpsert) => void; remove: (r: RecordRef) => void }>
  >()
  subscribed: string[] = []
  unsubscribed: string[] = []

  subscribe(room: string, upsert: (c: LiveUpsert) => void, remove: (r: RecordRef) => void) {
    const listener = { upsert, remove }
    const set = this.listeners.get(room) ?? new Set()
    this.listeners.set(room, set)
    set.add(listener)
    this.subscribed.push(room)
    return () => {
      set.delete(listener)
      this.unsubscribed.push(room)
    }
  }
  rooms(target: { connectors?: readonly string[] }) {
    return (target.connectors ?? ['*']).map(connector => `biscuit/acme/${connector}:all`)
  }
  upsert(room: string, change: LiveUpsert) {
    for (const listener of this.listeners.get(room) ?? []) listener.upsert(change)
  }
  remove(room: string, ref: RecordRef) {
    for (const listener of this.listeners.get(room) ?? []) listener.remove(ref)
  }
  count(room: string) {
    return this.listeners.get(room)?.size ?? 0
  }
}

module('resources', function (hooks) {
  setupTest(hooks)
  setupApi(hooks)

  /** An object with the owner of the test, as a component has one. */
  function holder(test: { owner: object }): object {
    const object = {}
    setOwner(object, test.owner as never)
    return object
  }

  test('query: loads the records of a query, and `settled()` waits for it', async function (assert) {
    const mocked = api()
    await mocked.post('/biscuit/query').reply(json({ records: [stored()] }))
    const issues = query(holder(this), () => ({ connectors: ['github'], type: 'issue' }))

    assert.deepEqual(issues.records, [], 'empty before the answer')
    assert.true(issues.isLoading)
    assert.strictEqual(issues.error, undefined)
    await settled()

    assert.false(issues.isLoading)
    assert.deepEqual(
      issues.records.map(item => item.id),
      ['42'],
    )
    assert.false(issues.hasMore)
    assert.deepEqual(mocked.lastCall('POST /biscuit/query')?.body, {
      connectors: ['github'],
      type: 'issue',
    })
    assert.strictEqual(mocked.calls('POST /biscuit/query').length, 1, 'one request for many reads')
  })

  test('query: nothing loads before the first read', async function (assert) {
    const mocked = api()
    await mocked.post('/biscuit/query').reply(json({ records: [] }))
    query(holder(this), () => ({ type: 'issue' }))
    await settled()
    assert.strictEqual(mocked.calls('POST /biscuit/query').length, 0)
  })

  test('query: runs again when a tracked input of the thunk changes', async function (assert) {
    const mocked = api()
    await mocked.post('/biscuit/query').reply(({ body }) => {
      const search = (body as Query).search ?? ''
      return json({ records: [stored({ id: `found-${search}`, title: search })] })
    })
    const state = new Search()
    const found = query(holder(this), () => ({ search: state.text }))

    void found.records
    await settled()
    assert.deepEqual(
      found.records.map(item => item.id),
      ['found-build'],
    )

    state.text = 'deploy'
    assert.true(found.isLoading, 'loading as soon as the input changed')
    assert.deepEqual(
      found.records,
      [],
      'the records of the old query are not shown as the new ones',
    )
    await settled()
    assert.deepEqual(
      found.records.map(item => item.id),
      ['found-deploy'],
    )
    assert.strictEqual(mocked.calls('POST /biscuit/query').length, 2)

    void found.records
    await settled()
    assert.strictEqual(mocked.calls('POST /biscuit/query').length, 2, 'no request with no change')
  })

  test('query: a stale answer never replaces a newer one, and its request is aborted', async function (assert) {
    const slow = gate()
    const signals: AbortSignal[] = []
    const mocked = api()
    await mocked.post('/biscuit/query').reply(async ({ body }) => {
      const search = (body as Query).search ?? ''
      if (search === 'slow') await slow.wait
      return json({ records: [stored({ id: `found-${search}` })] })
    })
    // The real `fetch` of the page, with a note of each signal.
    biscuitService().configure({
      baseUrl: '/biscuit',
      fetch: (input, init) => {
        if (init?.signal) signals.push(init.signal)
        return fetch(input, init)
      },
    })
    const state = new Search()
    state.text = 'slow'
    const found = query(holder(this), () => ({ search: state.text }))

    void found.records
    // Long enough for the first request to be on its way.
    await new Promise(resolve => setTimeout(resolve, 30))
    state.text = 'fast'
    void found.records
    await found.settled
    assert.deepEqual(
      found.records.map(item => item.id),
      ['found-fast'],
    )
    assert.true(signals[0]?.aborted, 'the first request is aborted')
    assert.false(signals[1]?.aborted, 'the second request is not')

    slow.open()
    await settled()
    assert.deepEqual(
      found.records.map(item => item.id),
      ['found-fast'],
      'the old answer is dropped',
    )
    assert.strictEqual(found.error, undefined, 'an aborted request is not an error')
  })

  test('query: a client of your own gets no signal, and its stale answers are dropped', async function (assert) {
    const slow = gate()
    const seen: Query[] = []
    const client = {
      async query(asked: Query) {
        seen.push(asked)
        if (asked.search === 'slow') await slow.wait
        return { records: [stored({ id: `found-${asked.search}` })] }
      },
    } as unknown as BiscuitClient
    biscuitService().configure({ client })
    const state = new Search()
    state.text = 'slow'
    const found = query(holder(this), () => ({ search: state.text }))

    void found.records
    state.text = 'fast'
    void found.records
    await found.settled
    slow.open()
    await settled()

    assert.deepEqual(
      seen.map(asked => asked.search),
      ['slow', 'fast'],
    )
    assert.deepEqual(
      found.records.map(item => item.id),
      ['found-fast'],
    )
  })

  test('query: loadMore adds the next page, and reload starts again', async function (assert) {
    const mocked = api()
    await mocked.post('/biscuit/query').reply(({ body }) => {
      const cursor = (body as Query).cursor
      if (cursor === undefined)
        return json({ records: [stored({ id: '1' }), stored({ id: '2' })], cursor: 'c2' })
      if (cursor === 'c2') return json({ records: [stored({ id: '3' })], cursor: 'c3' })
      return json({ records: [stored({ id: '4' })] })
    })
    const issues = query(holder(this), () => ({ type: 'issue', limit: 2 }))

    void issues.records
    await settled()
    assert.true(issues.hasMore)

    const loading = issues.loadMore()
    assert.true(issues.isLoadingMore)
    await loading
    assert.false(issues.isLoadingMore)
    assert.deepEqual(
      issues.records.map(item => item.id),
      ['1', '2', '3'],
    )
    assert.deepEqual(mocked.lastCall('POST /biscuit/query')?.body, {
      type: 'issue',
      limit: 2,
      cursor: 'c2',
    })

    await issues.loadMore()
    assert.deepEqual(
      issues.records.map(item => item.id),
      ['1', '2', '3', '4'],
    )
    assert.false(issues.hasMore)
    await issues.loadMore()
    assert.strictEqual(
      mocked.calls('POST /biscuit/query').length,
      3,
      'no request with no next page',
    )

    const reloading = issues.reload()
    assert.true(issues.isLoading)
    assert.strictEqual(issues.records.length, 4, 'the old records stay during a reload')
    await reloading
    assert.deepEqual(
      issues.records.map(item => item.id),
      ['1', '2'],
    )
    assert.true(issues.hasMore)
  })

  test('query: an error of the API is the error of the resource', async function (assert) {
    let fail = true
    const mocked = api()
    await mocked
      .post('/biscuit/query')
      .reply(() =>
        fail
          ? problem(problemOf(403, 'NO_POLICY', 'The host app has no query policy.') as never)
          : json({ records: [stored()] }),
      )
    const issues = query(holder(this), () => ({ type: 'issue' }))

    void issues.records
    await settled()
    assert.strictEqual(issues.error?.message, 'The host app has no query policy.')
    assert.false(issues.isLoading)
    assert.deepEqual(issues.records, [])

    fail = false
    await issues.reload()
    assert.strictEqual(issues.error, undefined)
    assert.strictEqual(issues.records.length, 1)
  })

  test('record: loads one record, follows the ref, and knows a missing record', async function (assert) {
    const mocked = api()
    await mocked
      .get('/biscuit/records/:connector/:type/:id')
      .reply(({ params }) =>
        params.id === 'gone'
          ? problem(problemOf(404, 'NOT_FOUND', 'No such record.') as never)
          : json({ record: stored({ id: params.id as string }) }),
      )
    const state = new Search()
    const issue = record(holder(this), () => state.ref)

    assert.strictEqual(issue.record, undefined)
    assert.true(issue.isLoading)
    await settled()
    assert.strictEqual(issue.record?.id, '42')
    assert.false(issue.isMissing)

    state.ref = { connector: 'github', type: 'issue', id: 'a/b' }
    await issue.settled
    assert.strictEqual(issue.record?.id, 'a/b')
    assert.true(
      mocked
        .lastCall('GET /biscuit/records/:connector/:type/:id')
        ?.url.endsWith('/records/github/issue/a%2Fb'),
      'the id is URL-encoded',
    )

    state.ref = { connector: 'github', type: 'issue', id: 'gone' }
    await issue.settled
    assert.strictEqual(issue.record, undefined)
    assert.true(issue.isMissing)
    assert.strictEqual(issue.error, undefined)

    const before = mocked.calls().length
    state.ref = undefined
    assert.false(issue.isLoading, 'no ref, no request')
    await settled()
    assert.strictEqual(mocked.calls().length, before)
  })

  test('links: loads the links of a record', async function (assert) {
    const issue = stored()
    const message = stored({ connector: 'slack', type: 'message', id: 'm-1' })
    const mocked = api()
    await mocked
      .get('/biscuit/records/:connector/:type/:id/links')
      .reply(json({ links: [link(message, issue)] }))
    const found = links(holder(this), () => refOf(issue))

    assert.deepEqual(found.links, [])
    await settled()
    assert.deepEqual(found.links, [link(message, issue)])
    assert.false(found.isLoading)
  })

  test('connections and connectors: one shared list for each reader', async function (assert) {
    const mocked = api()
    let list = [connection()]
    await mocked.get('/biscuit/connections').reply(() => json({ connections: list }))
    await mocked.get('/biscuit/connectors').reply(json({ connectors: [github] }))
    const first = connections(holder(this))
    const second = connections(holder(this))
    const kinds = connectors(holder(this))

    void first.connections
    void second.connections
    void kinds.connectors
    await settled()
    assert.deepEqual(
      first.connections.map(item => item.id),
      ['conn-1'],
    )
    assert.strictEqual(second.connections, first.connections)
    assert.deepEqual(
      kinds.connectors.map(item => item.name),
      ['GitHub'],
    )
    assert.strictEqual(mocked.calls('GET /biscuit/connections').length, 1)

    list = [connection(), connection({ id: 'conn-2' })]
    await first.reload()
    assert.strictEqual(second.connections.length, 2, 'a reload of one reader shows in each reader')
  })

  test('approvals: loads by filter and runs again when the filter changes', async function (assert) {
    const mocked = api()
    await mocked.get('/biscuit/approvals').reply(({ query: asked }) =>
      json({
        approvals: [
          approval({
            id: `apr-${asked.state ?? 'any'}`,
            state: (asked.state ?? 'expired') as never,
          }),
        ],
      }),
    )
    const state = new Filter()
    const list = approvals(holder(this), () => (state.state ? { state: state.state } : {}))

    void list.approvals
    await settled()
    assert.deepEqual(
      list.approvals.map(item => item.id),
      ['apr-pending'],
    )
    state.state = 'rejected'
    await list.settled
    assert.deepEqual(
      list.approvals.map(item => item.id),
      ['apr-rejected'],
    )
    state.state = undefined
    await list.settled
    assert.deepEqual(
      list.approvals.map(item => item.id),
      ['apr-any'],
    )
  })

  test('actions: loads a page, the total and the next page', async function (assert) {
    const mocked = api()
    await mocked.get('/biscuit/actions').reply(({ query: asked }) =>
      asked.cursor === undefined
        ? json({ actions: [actionMeta()], total: 2, cursor: 'next' })
        : json({
            actions: [actionMeta({ name: 'github.issues.create', title: 'Create an issue' })],
            total: 2,
          }),
    )
    const found = actions(holder(this), () => ({ connector: 'github', risk: 'public' as const }))

    void found.actions
    await settled()
    assert.deepEqual(
      found.actions.map(item => item.name),
      ['github.issues.comment'],
    )
    assert.strictEqual(found.total, 2)
    assert.true(found.hasMore)
    assert.deepEqual(mocked.lastCall('GET /biscuit/actions')?.query, {
      connector: 'github',
      risk: 'public',
    })

    await found.loadMore()
    assert.deepEqual(
      found.actions.map(item => item.name),
      ['github.issues.comment', 'github.issues.create'],
    )
    assert.false(found.hasMore)
  })

  test('run: gives the output of a done action', async function (assert) {
    const mocked = api()
    await mocked
      .post('/biscuit/actions/:name/run')
      .reply(json({ status: 'done', output: { number: 43 } }))

    const result = await biscuitService().run<{ number: number }>('github.issues.create', {
      repo: 'acme/app',
      title: 'Bug',
    })

    assert.deepEqual(result, { status: 'done', output: { number: 43 } })
    assert.deepEqual(mocked.lastCall('POST /biscuit/actions/:name/run')?.body, {
      input: { repo: 'acme/app', title: 'Bug' },
    })
    assert.strictEqual(
      mocked.lastCall('POST /biscuit/actions/:name/run')?.params.name,
      'github.issues.create',
    )
  })

  test('run: gives the approval of a pending action, and the approvals resource shows it', async function (assert) {
    const mocked = api()
    await mocked.get('/biscuit/approvals').reply(json({ approvals: [] }))
    await mocked
      .post('/biscuit/actions/:name/run')
      .reply(json({ status: 'pending', approval: approval({ id: 'apr-5' }) }, { status: 202 }))
    const pending = approvals(holder(this), () => ({ state: 'pending' as const }))
    void pending.approvals
    await settled()

    const result = await biscuitService().run('github.issues.comment', { body: 'Hi' })

    assert.strictEqual(result.status, 'pending')
    assert.strictEqual(result.status === 'pending' ? result.approval.id : '', 'apr-5')
    assert.deepEqual(
      pending.approvals.map(item => item.id),
      ['apr-5'],
    )
  })

  test('run: an error of the API rejects', async function (assert) {
    const mocked = api()
    await mocked
      .post('/biscuit/actions/:name/run')
      .reply(problem(problemOf(403, 'REFUSED', 'The policy refused this write.') as never))

    await assert.rejects(
      biscuitService().run('github.repos.delete', { repo: 'acme/app' }),
      /The policy refused this write\./,
    )
  })

  // ───────────────────────────── live updates ─────────────────────────────

  test('live: an upsert with a record changes a shown record in place', async function (assert) {
    const live = new FakeLive()
    biscuitService().configure({ baseUrl: '/biscuit', live })
    const mocked = api()
    await mocked
      .post('/biscuit/query')
      .reply(json({ records: [stored({ id: '1', title: 'Old' }), stored({ id: '2' })] }))
    const issues = query(holder(this), () => ({ connectors: ['github'], type: 'issue' }))

    void issues.records
    await settled()
    assert.deepEqual(live.subscribed, ['biscuit/acme/github:all'])

    const changed = stored({ id: '1', title: 'New' })
    live.upsert('biscuit/acme/github:all', { ref: refOf(changed), record: changed })

    assert.deepEqual(
      issues.records.map(item => item.title),
      ['New', 'The build fails on main'],
    )
    assert.strictEqual(mocked.calls('POST /biscuit/query').length, 1, 'no request')
  })

  test('live: an upsert of a record that is not shown runs the query again', async function (assert) {
    const live = new FakeLive()
    biscuitService().configure({ baseUrl: '/biscuit', live })
    let records: StoredRecord[] = [stored({ id: '1' })]
    const mocked = api()
    await mocked.post('/biscuit/query').reply(() => json({ records }))
    const issues = query(holder(this), () => ({ connectors: ['github'], type: 'issue' }))
    void issues.records
    await settled()

    records = [stored({ id: '1' }), stored({ id: '9' })]
    // Three notices in one turn make one request.
    live.upsert('biscuit/acme/github:all', { ref: { connector: 'github', type: 'issue', id: '9' } })
    live.upsert('biscuit/acme/github:all', { ref: { connector: 'github', type: 'issue', id: '9' } })
    live.upsert('biscuit/acme/github:all', { ref: { connector: 'github', type: 'issue', id: '1' } })
    await settled()

    assert.deepEqual(
      issues.records.map(item => item.id),
      ['1', '9'],
    )
    assert.strictEqual(mocked.calls('POST /biscuit/query').length, 2)
  })

  test('live: a remove takes the record out of the list', async function (assert) {
    const live = new FakeLive()
    biscuitService().configure({ baseUrl: '/biscuit', live })
    const mocked = api()
    await mocked
      .post('/biscuit/query')
      .reply(json({ records: [stored({ id: '1' }), stored({ id: '2' })] }))
    const issues = query(holder(this), () => ({ connectors: ['github'], type: 'issue' }))
    void issues.records
    await settled()

    live.remove('biscuit/acme/github:all', { connector: 'github', type: 'issue', id: '1' })

    assert.deepEqual(
      issues.records.map(item => item.id),
      ['2'],
    )
  })

  test('live: a notice that comes while the next page loads stays', async function (assert) {
    const live = new FakeLive()
    const slow = gate()
    const client = {
      async query({ cursor }: Query) {
        if (cursor === undefined) {
          return { records: [stored({ id: '1' }), stored({ id: '2', title: 'Old' })], cursor: 'c' }
        }
        await slow.wait
        return { records: [stored({ id: '3' })] }
      },
    } as unknown as BiscuitClient
    biscuitService().configure({ client, live })
    const issues = query(holder(this), () => ({ connectors: ['github'], type: 'issue' }))
    void issues.records
    await settled()

    const loading = issues.loadMore()
    const room = 'biscuit/acme/github:all'
    live.remove(room, { connector: 'github', type: 'issue', id: '1' })
    const changed = stored({ id: '2', title: 'New' })
    live.upsert(room, { ref: refOf(changed), record: changed })
    slow.open()
    await loading

    assert.deepEqual(
      issues.records.map(item => [item.id, item.title]),
      [
        ['2', 'New'],
        ['3', 'The build fails on main'],
      ],
    )
    assert.false(issues.hasMore)
  })

  test('configure: a new client does not show the approvals of the last one', async function (assert) {
    const slow = gate()
    const waiting = approval({ id: 'first' })
    const clientOf = (title: string, list: ReturnType<typeof approval>[], wait?: Promise<void>) =>
      ({
        approvals: { list: async () => list, approve: async () => waiting },
        actions: {
          async get(name: string) {
            await wait
            return actionMeta({ name, title })
          },
        },
      }) as unknown as BiscuitClient
    const service = biscuitService()
    service.configure({ client: clientOf('First', [], slow.wait) })
    await service.approve('first')
    const first = service.loadActionMeta(waiting.action)
    const list = approvals(holder(this))
    void list.approvals
    await list.settled
    assert.deepEqual(
      list.approvals.map(item => item.id),
      ['first'],
    )

    service.configure({ client: clientOf('Second', []) })
    slow.open()
    await first
    assert.deepEqual(list.approvals, [])
    await settled()
    assert.deepEqual(list.approvals, [])
    assert.strictEqual(service.actionMeta(waiting.action), undefined)
    await service.loadActionMeta(waiting.action)
    assert.strictEqual(service.actionMeta(waiting.action)?.title, 'Second')
  })

  test('configure: a new client does not show the values of the last one', async function (assert) {
    const failed = new Error('Not permitted.')
    const first = {
      approvals: { list: async () => [approval({ id: 'first' })] },
      query: async () => ({ records: [stored({ id: '1' })] }),
    } as unknown as BiscuitClient
    const second = {
      approvals: { list: () => Promise.reject(failed) },
      query: () => Promise.reject(failed),
    } as unknown as BiscuitClient
    const service = biscuitService()
    service.configure({ client: first })
    const list = approvals(holder(this))
    const issues = query(holder(this), () => ({ type: 'issue' }))
    void list.approvals
    void issues.records
    await settled()
    assert.strictEqual(list.approvals.length, 1)
    assert.strictEqual(issues.records.length, 1)

    service.configure({ client: second })
    assert.deepEqual(list.approvals, [], 'while the new list loads')
    assert.deepEqual(issues.records, [], 'while the new query runs')
    await settled()
    assert.deepEqual(list.approvals, [], 'after an error of the new client')
    assert.deepEqual(issues.records, [], 'after an error of the new client')
    assert.strictEqual(list.error, failed)
  })

  test('configure: an answer of the last client that comes late is not kept', async function (assert) {
    const slow = gate()
    const late = approval({ id: 'late' })
    const answer = async (value: unknown) => {
      await slow.wait
      return value
    }
    const first = {
      approvals: { approve: () => answer(late), reject: () => answer(late) },
      actions: { run: () => answer({ status: 'pending', approval: late }) },
    } as unknown as BiscuitClient
    const service = biscuitService()
    service.configure({ client: first })
    const requests = [service.approve('late'), service.reject('late'), service.run('a.b')]

    service.configure({ client: first })
    slow.open()
    await Promise.all(requests)

    assert.deepEqual(service.seenApprovals, [])
  })

  test('live: a record resource follows an upsert and a remove of its record', async function (assert) {
    const live = new FakeLive()
    biscuitService().configure({ baseUrl: '/biscuit', live })
    let title = 'First'
    const mocked = api()
    await mocked
      .get('/biscuit/records/:connector/:type/:id')
      .reply(() => json({ record: stored({ title }) }))
    const issue = record(holder(this), () => ({ connector: 'github', type: 'issue', id: '42' }))
    void issue.record
    await settled()
    assert.strictEqual(issue.record?.title, 'First')

    const room = 'biscuit/acme/github:all'
    live.upsert(room, { ref: refOf(stored()), record: stored({ title: 'Pushed' }) })
    assert.strictEqual(issue.record?.title, 'Pushed', 'the record of the notice')

    title = 'Read again'
    live.upsert(room, { ref: refOf(stored()) })
    await settled()
    assert.strictEqual(
      issue.record?.title,
      'Read again',
      'a notice with no data reads the record again',
    )

    live.upsert(room, {
      ref: { connector: 'github', type: 'issue', id: 'other' },
      record: stored({ id: 'other', title: 'Other' }),
    })
    assert.strictEqual(
      issue.record?.title,
      'Read again',
      'a notice of another record changes nothing',
    )

    live.remove(room, refOf(stored()))
    assert.strictEqual(issue.record, undefined)
    assert.true(issue.isMissing)
    assert.strictEqual(mocked.calls('GET /biscuit/records/:connector/:type/:id').length, 2)
  })

  test('live: the rooms follow the input, and the owner ends the subscription', async function (assert) {
    const live = new FakeLive()
    biscuitService().configure({ baseUrl: '/biscuit', live })
    const mocked = api()
    await mocked.post('/biscuit/query').reply(json({ records: [] }))
    const state = new Filter()
    const owner = holder(this)
    const found = query(owner, () => ({ connectors: [state.connector] }))
    void found.records
    await settled()
    assert.strictEqual(live.count('biscuit/acme/github:all'), 1)

    state.connector = 'slack'
    void found.records
    await settled()
    assert.strictEqual(live.count('biscuit/acme/github:all'), 0, 'the old room is left')
    assert.strictEqual(live.count('biscuit/acme/slack:all'), 1)

    destroy(owner)
    await settled()
    assert.strictEqual(
      live.count('biscuit/acme/slack:all'),
      0,
      'no listener after the owner is gone',
    )
    assert.deepEqual(live.unsubscribed, ['biscuit/acme/github:all', 'biscuit/acme/slack:all'])
  })

  test('live: the `rooms` option names the rooms, and no adapter means no subscription', async function (assert) {
    const live = new FakeLive()
    const mocked = api()
    await mocked.post('/biscuit/query').reply(json({ records: [] }))

    const plain = query(holder(this), () => ({ type: 'issue' }), { rooms: () => ['room-a'] })
    void plain.records
    await settled()
    assert.deepEqual(live.subscribed, [], 'no adapter, no subscription')

    biscuitService().configure({ baseUrl: '/biscuit', live })
    const named = query(holder(this), () => ({ type: 'issue' }), {
      rooms: () => ['biscuit/acme/github:C1', 'biscuit/acme/github:C2'],
    })
    void named.records
    void plain.records
    await settled()
    assert.deepEqual([...live.subscribed].sort(), [
      'biscuit/acme/github:C1',
      'biscuit/acme/github:C2',
      'room-a',
    ])
  })
})

module('resources, before configure', function (hooks) {
  setupTest(hooks)

  test('the error says what to do', async function (assert) {
    const owner = {}
    setOwner(owner, this.owner)
    const issues = query(owner, () => ({ type: 'issue' }))

    void issues.records
    await settled()
    assert.true(/Call biscuit\.configure/.test(issues.error?.message ?? ''))
    assert.deepEqual(issues.records, [])
  })
})
