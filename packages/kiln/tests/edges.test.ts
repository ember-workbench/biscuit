// Tests of the small branches: answers of GitHub and files of a repo with a field that is absent
// or wrong. The cases are hand-made. They are not from Kiln.
import { BiscuitError, type ActionContext } from '@biscuit-ts/core'
import { describe, expect, it } from 'vitest'
import { listsSetting, maxPagesSetting, reposSetting } from '../src/derive.js'
import {
  derive,
  derivedLinkViews,
  fromPrNode,
  graphqlCall,
  groupPullRequests,
  kilnActions,
  linkRecord,
  linkRef,
  linkViews,
  loadFrame,
  loadLinks,
  loadList,
  parseLinks,
  planLines,
  prLinks,
  readListNode,
  repoDocs,
  repoLinksFromFiles,
  stackRecord,
  stackRef,
  stackView,
  type GraphqlAnswer,
  type GraphqlCall,
  type LinkView,
} from '../src/index.js'
import { hostsOf, loadHead, splitRepo } from '../src/load.js'
import { fakeGraphql, prNode226 } from './helpers.js'
import { latticeLinks, listData, listNode, pr, PRD, stack12 } from './kiln-fixtures.js'

type Dict = Record<string, unknown>

const node = (fields: Dict = {}): Dict => ({ ...listNode({ number: 1 }), ...fields })
const answering =
  (...answers: (Dict | Error)[]): GraphqlCall =>
  async () => {
    const next = answers.length > 1 ? answers.shift()! : answers[0]!
    if (next instanceof Error) throw next
    const { rateLimit = null, ...data } = next
    return { data, rateLimit } as GraphqlAnswer
  }

describe('readListNode', () => {
  it('refuses a node with a field that is absent or wrong', () => {
    const texts = ['id', 'title', 'body', 'url', 'state', 'updatedAt', 'baseRefName']
    texts.push('headRefName', 'headRefOid', 'mergeable', 'mergeStateStatus')
    for (const key of texts) expect(readListNode(node({ [key]: undefined })), key).toBeUndefined()
    const wrong: Dict[] = [
      { number: '1' },
      { number: Number.POSITIVE_INFINITY },
      { isDraft: null },
      { isCrossRepository: 1 },
      { repository: null },
      { repository: { nameWithOwner: 5 } },
      { author: 'joe' },
      { author: {} },
      { statusCheckRollup: [] },
      { statusCheckRollup: { state: 1 } },
      { reviewDecision: 5 },
      { stack: 5 },
      { stack: { number: 1, size: 2 } },
      { stack: { number: 1, size: '2', baseRefName: 'main' } },
      { stack: { size: 2, baseRefName: 'main' } },
      { stackEntry: {} },
      { stackEntry: 'x' },
    ]
    for (const fields of wrong) {
      expect(readListNode(node(fields)), JSON.stringify(fields)).toBeUndefined()
    }
    for (const raw of [undefined, null, 'x', []]) expect(readListNode(raw)).toBeUndefined()
    expect(readListNode({})).toBe('empty')
  })

  it('reads an absent field as null, and keeps an absent stack apart', () => {
    const raw = node({ author: undefined, reviewDecision: undefined, statusCheckRollup: undefined })
    delete raw['stack']
    delete raw['stackEntry']
    const read = readListNode(raw)
    expect(read).toMatchObject({ author: null, reviewDecision: null, statusCheckRollup: null })
    expect(read).not.toHaveProperty('stack')
    expect(read).not.toHaveProperty('stackEntry')
    expect(readListNode(node({ stack: null, stackEntry: null }))).toMatchObject({
      stack: null,
      stackEntry: null,
    })
  })
})

describe('fromPrNode', () => {
  it('gives nothing for a node that is no list node', () => {
    for (const raw of [{}, null, { id: 5 }]) expect(fromPrNode(raw, 'joe')).toBeUndefined()
  })

  it('has an empty value for each part that GitHub did not send', () => {
    expect(fromPrNode(node({ stack: null }), 'joe')).toMatchObject({
      viewer: 'joe',
      createdAt: '',
      baseOid: '',
      additions: 0,
      labels: [],
      assignees: [],
      rail: [],
      positionText: null,
      commits: [],
      reviews: [],
      reviewedOid: null,
      checks: [],
      threads: [],
      files: [],
      counts: { commits: 0, checks: 0, threads: 0, files: 0 },
      unreadable: 0,
    })
  })

  it('leaves out each part that it cannot read, and counts it', () => {
    const nodes = (...items: unknown[]): Dict => ({ nodes: [null, undefined, ...items] })
    const frame = fromPrNode(
      node({
        stack: {
          number: 1,
          size: 2,
          baseRefName: 'main',
          entries: nodes(
            { position: 1, pullRequest: { number: 5, isDraft: 'x' } },
            { position: 2, pullRequest: {} },
            { position: 'x', pullRequest: { number: 6 } },
          ),
        },
        stackEntry: { position: 1 },
        labels: nodes({ name: 'a' }, { color: 'b' }),
        assignees: nodes({ login: 'joe' }, {}),
        latestReviews: nodes(
          { state: 'PENDING', author: { login: 'me' }, commit: { oid: 'p' } },
          { state: 'APPROVED', author: null, commit: { oid: 'a' } },
          { state: 'APPROVED', author: { login: 'me' }, commit: { oid: 'b' }, submittedAt: 'T' },
          { author: { login: 'me' } },
        ),
        commits: nodes(
          { commit: { oid: '0123456789', author: { name: 'Joe' } } },
          { commit: { oid: 'a', abbreviatedOid: 'a1', author: null } },
          { commit: {} },
          'text',
        ),
        statusCheckRollup: {
          state: 'SUCCESS',
          contexts: nodes(
            { __typename: 'CheckRun', name: 'one', conclusion: null },
            { __typename: 'CheckRun' },
            { __typename: 'StatusContext' },
          ),
        },
        reviewThreads: nodes(
          { id: 't', path: 'a.ts', comments: nodes({ id: 'c' }, {}) },
          { id: 't' },
          { path: 'a.ts' },
        ),
        files: nodes({ path: 'a.ts', additions: Number.NaN, viewerViewedState: 'VIEWED' }, {}),
      }),
      'me',
      3,
    )
    expect(frame).toMatchObject({
      rail: [{ position: 1, number: 5, title: '', state: 'OPEN', isDraft: false, head: '' }],
      positionText: '1 of 2 in stack #1',
      labels: [{ name: 'a', color: '' }],
      assignees: ['joe'],
      reviewedOid: 'b',
      reviews: [{ author: 'me' }, { author: 'ghost', submittedAt: null }, { submittedAt: 'T' }],
      commits: [
        { short: '0123456', author: 'Joe', headline: '', at: '' },
        { short: 'a1', author: 'unknown' },
      ],
      checks: [{ name: 'one', status: '', conclusion: null, url: null, workflow: null }],
      threads: [{ side: 'RIGHT', resolved: false, total: 1, comments: [{ author: 'ghost' }] }],
      files: [{ additions: 0, change: '', viewed: true }],
      counts: { commits: 2, checks: 1, threads: 1, files: 1 },
      unreadable: 13,
    })
    expect(frame!.pr.behindBy).toBe(3)
  })
})

describe('links.json', () => {
  const read = (changes: Dict): ReturnType<typeof parseLinks> =>
    parseLinks(JSON.stringify({ ...latticeLinks(), ...changes }))

  it('refuses a tracker or a list of the wrong type', () => {
    const cases: [Dict, string][] = [
      [{ tracker: 5 }, 'tracker: not an object'],
      [{ tracker: { kind: 5 } }, 'tracker.kind: not a string'],
      [{ tracker: { space: [] } }, 'tracker.space: not a string'],
      [{ tracker: { issueUrl: 'http://a.test/{id}' } }, 'tracker.issueUrl: not an https URL'],
      [{ tracker: { issueUrl: 'no URL' } }, 'tracker.issueUrl: not an https URL'],
      [{ issues: null }, 'issues: required'],
      [{ items: undefined }, 'items: required'],
      [{ pages: 'x' }, 'pages: not an object'],
    ]
    for (const [changes, text] of cases) {
      expect(() => read(changes)).toThrow(`Kiln cannot read links.json: ${text}.`)
    }
    expect(read({ tracker: null }).tracker).toBeNull()
    expect(read({ tracker: { kind: null } }).tracker).toEqual({})
  })

  it('drops each entry that it cannot read', () => {
    const item = Object.values(latticeLinks().items)[0]!
    const page = Object.values(latticeLinks().pages)[0]!
    const links = read({
      issues: { a: ['x'], b: 'x', c: [5] },
      items: {
        good: { ...item, issue: null },
        text: 'x',
        title: { ...item, title: 5 },
        issue: { ...item, issue: 5 },
        reqs: { ...item, reqs: null },
      },
      pages: {
        good: { ...page, onePager: null },
        text: 5,
        title: { ...page, title: null },
        kind: { ...page, kind: null },
        path: { ...page, path: null },
        onePager: { ...page, onePager: 5 },
        tracker: { ...page, tracker: 5 },
        trackerKind: { ...page, tracker: { url: 'https://a.test' } },
        trackerUrl: { ...page, tracker: { kind: 'x', url: 'http://a.test' } },
      },
    })
    expect(Object.keys(links.issues)).toEqual(['a'])
    expect(Object.keys(links.items)).toEqual(['good'])
    expect(links.items['good']!.issue).toBeNull()
    expect(Object.keys(links.pages)).toEqual(['good'])
  })

  it('takes only https links from the tree and the config', () => {
    const docs = (tree: unknown, config: unknown): ReturnType<typeof repoDocs> =>
      repoDocs({
        folder: 'docs',
        links: read({}),
        tree: JSON.stringify(tree),
        config: JSON.stringify(config),
      })
    const published = {
      a: { url: 'https://a.test' },
      b: { url: 'http://b.test' },
      c: 'x',
      d: { url: 5 },
    }
    expect(docs({ published }, { tracker: { pagesUrl: 'http://p.test' } })).toMatchObject({
      published: { a: 'https://a.test' },
      pagesUrl: null,
    })
    for (const other of [null, 5, { published: 5, tracker: 5 }]) {
      expect(Object.keys(docs(other, other).published)).toEqual([])
      expect(docs(other, other).pagesUrl).toBeNull()
    }
  })

  it('says why a repo has no links', () => {
    expect(repoLinksFromFiles('docs', null)).toMatchObject({ state: 'error' })
    const files = { links: null, tree: null, config: null }
    expect(repoLinksFromFiles('docs', files)).toEqual({ state: 'none' })
    const links = { text: JSON.stringify(latticeLinks()), truncated: false }
    expect(repoLinksFromFiles('docs', { ...files, links })).toMatchObject({
      state: 'ok',
      docs: { folder: 'docs', pagesUrl: null },
    })
  })
})

describe('the plan of a pull request', () => {
  const docs = (changes: Dict = {}): ReturnType<typeof repoDocs> =>
    repoDocs({
      folder: 'docs',
      links: parseLinks(JSON.stringify({ ...latticeLinks(), ...changes })),
      tree: null,
      config: null,
    })
  const item = { title: 'T', issue: null, reqs: [], decisions: [], adrs: ['adr/x'], depends: [] }
  const bare = docs({
    issues: { 'LAT-1': ['p#WI-2', 'p#WI-x', 'p#WI-1', 'gone'] },
    items: { 'p#WI-2': item, 'p#WI-1': item, 'p#WI-x': item },
    pages: {},
    tracker: null,
  })
  const one = pr({ number: 1, title: 'LAT-1' })
  const keys = new Set(['LAT'])

  it('uses the keys when the file has no page', () => {
    const links = prLinks(one, { state: 'ok', docs: bare }, keys)!
    expect(links.issue).toMatchObject({ id: 'LAT-1', url: null })
    expect(links.project).toBeNull()
    expect(links.adrs).toEqual([{ key: 'adr/x', title: 'adr/x', url: null, label: 'ADR-adr/x' }])
    expect(links.items[0]).toMatchObject({ id: 'WI-2', prd: { key: 'p', title: 'p', url: null } })
    const [line] = planLines([null, links, links])
    expect(line!.items.map(entry => entry.id)).toEqual(['WI-x', 'WI-1', 'WI-2'])
  })

  it('finds no project when the one-pager has no tracker', () => {
    const pages = latticeLinks().pages
    for (const page of Object.values(pages)) page.tracker = null
    const links = prLinks(
      pr({ number: 1, title: 'LAT-41' }),
      { state: 'ok', docs: docs({ pages }) },
      keys,
    )
    expect(links!.project).toBeNull()
  })

  it('gives the items with no pull request and no issue', () => {
    const [view] = linkViews('O/R', bare)
    expect(view).toMatchObject({
      id: 'o/r:p#WI-2',
      item: 'WI-2',
      url: null,
      prd: { key: 'p', title: 'p', url: null },
      issues: ['LAT-1'],
      pullRequests: [],
    })
    const other = docs({ issues: {}, items: { alone: item } })
    expect(linkViews('o/r', other)[0]).toMatchObject({ item: '', issues: [] })
    const elsewhere = linkViews('o/r', bare, [one, pr({ number: 2, repo: 'O/r' })], keys)
    expect(elsewhere[0]!.pullRequests).toEqual([])
    const named = linkViews('o/r', bare, [
      pr({ number: 3, repo: 'O/R', title: 'LAT-1' }),
      pr({ number: 4, repo: 'o/r', title: 'LAT-1' }),
    ])
    expect(named[0]!.pullRequests).toEqual([])
  })

  it('writes a record with only the lines that have a value', () => {
    const view: LinkView = {
      ...item,
      adrs: [],
      id: 'o/r:k',
      repo: 'o/r',
      key: 'k',
      item: '',
      url: null,
      prd: { key: 'p', title: 'P', url: null },
      issues: [],
      pullRequests: [],
    }
    expect(linkRecord(view)).toMatchObject({ title: 'T', text: 'T\nPlan: P' })
    expect(linkRecord(view)).not.toHaveProperty('url')
    const full = linkRecord({
      ...view,
      item: 'WI-1',
      url: 'https://a.test/#WI-1',
      prd: { key: 'p', title: 'P', url: 'https://a.test' },
      issues: ['A-1', 'A-2'],
      issue: 'https://i.test',
      reqs: ['FR-1'],
      decisions: ['DEC-1'],
      adrs: ['adr/1'],
      depends: ['WI-0'],
    })
    expect(full.text!.split('\n')).toEqual([
      'WI-1 T',
      'Plan: P https://a.test',
      'Issues: A-1, A-2',
      'Issue: https://i.test',
      'Covers: FR-1',
      'Decisions: DEC-1',
      'ADRs: adr/1',
      'Depends on: WI-0',
    ])
    expect(full.url).toBe('https://a.test/#WI-1')
  })

  it('makes the refs of the mirror', () => {
    expect(stackRef('a')).toEqual({ connector: 'kiln', type: 'stack', id: 'a' })
    expect(linkRef('O/R', 'k')).toEqual({ connector: 'kiln', type: 'link', id: 'o/r:k' })
  })
})

describe('the record of a stack', () => {
  it('has no time when no pull request has one that is a date', () => {
    const [group] = groupPullRequests([pr({ number: 5, reviewDecision: null })]).groups
    const view = stackView(group!, { list: 'created' })
    expect(view.updatedAt).toBeNull()
    expect(stackRecord(view)).not.toHaveProperty('updatedAt')
    expect(stackRecord(view).text).toContain('Merge line: #5.')
    expect(stackRecord({ ...view, updatedAt: 'soon' })).not.toHaveProperty('updatedAt')
    expect(stackRecord({ ...view, updatedAt: '2026-12-01T00:00:00Z' }).updatedAt).toBe(
      '2026-12-01T00:00:00.000Z',
    )
    expect(stackRecord({ ...view, mergeLine: null }).text).toContain('No merge line.')
    expect(stackRecord({ ...view, pullRequests: [] }).title).toBe('joegaudet/ember-lattice#')
  })

  it('counts each signal', () => {
    const prs = stack12({
      224: { reviewDecision: 'CHANGES_REQUESTED', behindBy: 2, updatedAt: '2026-12-02' },
      226: { checks: 'PENDING', behindBy: null, updatedAt: '2026-12-03' },
      229: { checks: 'FAILURE', mergeable: 'CONFLICTING', updatedAt: '2026-12-01' },
      231: { reviewDecision: 'REVIEW_REQUIRED', isDraft: true },
    })
    const [group] = groupPullRequests(prs).groups
    const view = stackView(group!, { list: 'created' })
    expect(view.rollup).toEqual({
      pullRequests: 4,
      green: 0,
      allGreen: false,
      drafts: 1,
      needsRestack: 1,
      restackUnknown: 1,
      checksFailing: 1,
      checksRunning: 1,
      changesRequested: 1,
      reviewRequired: 1,
      conflicts: 1,
    })
    expect(view.updatedAt).toBe('2026-12-03')
    expect(view.pullRequests.map(item => item.parent)).toEqual([229, 226, 224, null])
    expect(view).not.toHaveProperty('planLines')
  })

  it('sends the pull requests of a tree with the root last', () => {
    const { groups } = groupPullRequests([
      pr({ number: 3, base: 'one', stack: undefined }),
      pr({ number: 2, base: 'one', stack: undefined }),
      pr({ number: 1, head: 'one', stack: undefined }),
      pr({ number: 9, stack: undefined, isDraft: true }),
    ] as never)
    expect(groups.map(group => [group.kind, group.label, group.size, group.mergeLine])).toEqual([
      ['tree', 'Branch tree', 3, null],
      ['single', '#9', 1, null],
    ])
    expect(groups[0]!.members.map(member => [member.pr.number, member.depth])).toEqual([
      [2, 1],
      [3, 1],
      [1, 0],
    ])
  })
})

describe('the calls to GitHub', () => {
  const callOf = (data: unknown, extra: Dict = {}): { sent: Dict[]; call: GraphqlCall } => {
    const sent: Dict[] = []
    const request = async (options: Dict): Promise<unknown> => {
      sent.push(options)
      return { data, status: 200 }
    }
    const context = { http: { request }, settings: {}, ...extra } as unknown as ActionContext
    return { sent, call: graphqlCall(context, 'https://ghe.test') }
  }

  it('reads the points of the answer, or null', async () => {
    const rateLimit = { cost: 1, remaining: 2, resetAt: 'T', limit: 5 }
    expect(await callOf({ data: { a: 1, rateLimit } }).call('q', {})).toEqual({
      data: { a: 1 },
      rateLimit: { cost: 1, remaining: 2, resetAt: 'T' },
    })
    for (const answer of [
      'text',
      {},
      { data: null },
      { data: { rateLimit: 5 } },
      { errors: [] },
      { data: { rateLimit: { cost: '1', remaining: 2, resetAt: 'T' } } },
    ]) {
      expect(await callOf(answer).call('q', {})).toEqual({ data: {}, rateLimit: null })
    }
  })

  it('throws the first error, with at most 10 errors in the details', async () => {
    const fail = async (errors: unknown[]): Promise<BiscuitError> =>
      callOf({ errors })
        .call('q', {})
        .then(
          () => Promise.reject(new Error('no error')),
          (error: BiscuitError) => error,
        )
    const unknown = await fail(['x', { message: 'two', type: 'NOT_FOUND' }])
    expect([unknown.code, unknown.message]).toEqual([
      'UPSTREAM',
      'GitHub GraphQL error: Unknown error',
    ])
    expect(unknown.details).toEqual({
      errors: [{ message: 'Unknown error' }, { message: 'two', type: 'NOT_FOUND' }],
    })
    const many = await fail(Array.from({ length: 12 }, () => ({ message: 'm', type: 'NOT_FOUND' })))
    expect(many.code).toBe('NOT_FOUND')
    expect((many.details as { errors: unknown[] }).errors).toHaveLength(10)
  })

  it('sends the signal of the context only when there is one', async () => {
    const { signal } = new AbortController()
    const withSignal = callOf({}, { signal })
    await withSignal.call('q', { a: 1 })
    expect(withSignal.sent[0]).toMatchObject({ signal, json: { query: 'q', variables: { a: 1 } } })
    const none = callOf({})
    await none.call('q', {})
    expect(none.sent[0]).not.toHaveProperty('signal')
  })

  it('takes the base URL of the connection, then the setting, then the option', () => {
    const connection = { meta: { baseUrl: 'https://one.test' } }
    const settings = { baseUrl: 'https://two.test' }
    expect(hostsOf('https://three.test', settings, connection).graphql).toContain('one.test')
    expect(hostsOf('https://three.test', settings, { meta: {} }).graphql).toContain('two.test')
    expect(hostsOf('https://three.test', { baseUrl: '' }).graphql).toContain('three.test')
    expect(hostsOf(undefined).graphql).toBe('https://api.github.com/graphql')
  })
})

describe('loadList', () => {
  const page = (nodes: unknown[], options: Parameters<typeof listData>[1] = {}): Dict =>
    listData(nodes, options)

  it('refuses an answer of another shape', async () => {
    const good = page([])
    const search = good['search'] as Dict
    for (const changes of [
      { viewer: null },
      { viewer: {} },
      { search: null },
      { search: { ...search, nodes: null } },
      { search: { ...search, pageInfo: null } },
    ]) {
      await expect(loadList(answering({ ...good, ...changes }), 'created')).rejects.toThrow(
        'Kiln cannot read the answer of the list query.',
      )
    }
  })

  it('counts the nodes that it cannot read, and joins the notices', async () => {
    const plain = node()
    delete plain['stack']
    delete plain['stackEntry']
    const list = await loadList(
      answering(page([null, undefined, 'x', { id: 5 }, {}, plain])),
      'created',
      { restack: false },
    )
    expect(list.unreadable).toBe(2)
    expect(list.pullRequests).toHaveLength(1)
    expect(list.notice).toBe(
      'GitHub sent no stack data. The groups come from the branches. ' +
        'Kiln could not read 2 pull requests of this list.',
    )
  })

  it('stops at the last page, at a cursor that does not move, and at the limit', async () => {
    const count = async (answer: Dict, maxPages?: number): Promise<[number, boolean]> => {
      let calls = 0
      const inner = answering(answer)
      const call: GraphqlCall = async (query, variables) => {
        calls += 1
        const next = await inner(query, variables)
        if (maxPages === undefined) return next
        // Each page has a new cursor.
        const search = next.data['search'] as Dict
        const pageInfo = { hasNextPage: true, endCursor: `c${calls}` }
        return { ...next, data: { ...next.data, search: { ...search, pageInfo } } }
      }
      const options = { restack: false, ...(maxPages === undefined ? {} : { maxPages }) }
      const { more } = await loadList(call, 'created', options)
      return [calls, more]
    }
    expect(await count(page([]))).toEqual([1, false])
    expect(await count(page([], { hasNextPage: true, endCursor: 'same' }))).toEqual([2, true])
    expect(await count(page([], { hasNextPage: true, endCursor: '' }))).toEqual([1, true])
    expect(await count(page([]), 0)).toEqual([1, true])
    expect(await count(page([]), 3)).toEqual([3, true])
    expect(await count(page([]), 99)).toEqual([20, true])
  })

  it('leaves a closed pull request and one of a fork out of the restack query', async () => {
    const graphql = fakeGraphql({
      created: [
        node({ number: 1 }),
        node({ number: 2, state: 'MERGED' }),
        node({ number: 3, isCrossRepository: true }),
      ],
    })
    const list = await loadList(graphql, 'created')
    expect(list.pullRequests.map(item => [item.number, item.behindBy])).toEqual([
      [1, 0],
      [3, null],
    ])
    const restack = graphql.calls.find(call => call.operation === 'KilnRestack')!
    expect(Object.keys(restack.variables).filter(name => name.startsWith('h'))).toEqual(['h0'])
  })
})

describe('loadLinks', () => {
  it('asks nothing for no repo', async () => {
    const graphql = fakeGraphql({})
    expect((await loadLinks(graphql, [])).size).toBe(0)
    expect(graphql.calls).toEqual([])
  })

  it('throws an error of the connection, and keeps another error for its repos', async () => {
    for (const code of ['NEEDS_REAUTH', 'RATE_LIMITED'] as const) {
      const error = new BiscuitError(code, 'no')
      await expect(loadLinks(answering(error), ['o/r'])).rejects.toBe(error)
    }
    const failed = await loadLinks(answering(new Error('down')), ['o/r', 'p/q'])
    expect([...failed.values()]).toEqual([
      { state: 'error', message: 'down' },
      { state: 'error', message: 'down' },
    ])
    const text = await loadLinks(() => Promise.reject('text'), ['o/r'])
    expect(text.get('o/r')).toEqual({ state: 'error', message: 'text' })
    expect((await loadLinks(answering({}), ['o/r'])).get('o/r')).toMatchObject({ state: 'error' })
  })

  const config = { text: JSON.stringify({ docs: { tree: 'kb' } }), isTruncated: false }
  const first = { r0: { config, links: null, tree: null } }

  it('reads another folder in a second query, which can fail', async () => {
    const links = { text: JSON.stringify(latticeLinks()), isTruncated: false }
    const second = { r0: { config, links, tree: null } }
    const good = await loadLinks(answering(first, second), ['o/r'])
    expect(good.get('o/r')).toMatchObject({ state: 'ok', docs: { folder: 'kb' } })
    const failed = await loadLinks(answering(first, new Error('down')), ['o/r'])
    expect(failed.get('o/r')).toEqual({ state: 'error', message: 'down' })
    const gone = await loadLinks(answering(first, {}), ['o/r'])
    expect(gone.get('o/r')).toMatchObject({ state: 'error' })
  })
})

describe('loadFrame and loadHead', () => {
  it('refuse a repo with no name', () => {
    for (const repo of ['o', 'o/', '/r', 'o/r/x', 'o /r']) {
      expect(() => splitRepo(repo)).toThrow('"repo" must be owner/name.')
    }
    expect(splitRepo('o/r')).toEqual({ owner: 'o', name: 'r' })
  })

  it('tell an absent pull request from one that Kiln cannot read', async () => {
    for (const answer of [{}, { repository: 5 }, { repository: { pullRequest: null } }]) {
      const missing = 'GitHub gave no pull request o/r#1.'
      await expect(loadFrame(answering(answer), 'o/r', 1)).rejects.toThrow(missing)
      await expect(loadHead(answering(answer), 'o/r', 1)).rejects.toThrow(missing)
    }
    for (const pullRequest of [{}, { id: 5 }, 'x']) {
      await expect(
        loadFrame(answering({ repository: { pullRequest } }), 'o/r', 1),
      ).rejects.toMatchObject({ code: 'UPSTREAM' })
    }
  })

  it('asks for the restack need of an open pull request of the repo only', async () => {
    const points = { cost: 1, remaining: 9, resetAt: 'T' }
    const frameOf = async (fields: Dict, ...rest: Dict[]) => {
      const repository = { pullRequest: { ...prNode226(), ...fields } }
      return loadFrame(answering({ repository, rateLimit: points }, ...rest), 'o/r', 1)
    }
    const failing = new Error('no second query')
    for (const fields of [{ state: 'MERGED' }, { isCrossRepository: true }]) {
      const { frame, rateLimit } = await frameOf(fields, failing as never)
      expect([frame.pr.behindBy, frame.viewer, rateLimit]).toEqual([null, '', points])
    }
    const open = await frameOf({}, { p0: { ref: null } })
    expect([open.frame.pr.behindBy, open.rateLimit]).toEqual([null, points])
    const other = { cost: 2, remaining: 7, resetAt: 'U' }
    const behind = await frameOf(
      {},
      { p0: { ref: { compare: { behindBy: 4 } } }, rateLimit: other },
    )
    expect([behind.frame.pr.behindBy, behind.rateLimit]).toEqual([4, other])
  })

  it('has the values of the caller when GitHub did not send them', async () => {
    expect(await loadHead(answering({ repository: { pullRequest: {} } }), 'o/r', 1)).toEqual({
      repo: 'o/r',
      number: 1,
      title: '',
      body: '',
      url: '',
      head: '',
    })
  })
})

describe('derive', () => {
  it('shows a pull request and a stack of two lists one time, with the app URL', async () => {
    const both = [node({ number: 1 }), node({ number: 2 })]
    const derived = await derive(fakeGraphql({ created: both, reviewRequests: both }), {
      lists: ['created', 'review-requests'],
      withLinks: false,
      restack: false,
      appUrl: 'https://kiln.test/',
    })
    expect(derived.pullRequests).toHaveLength(2)
    expect(derived.stacks.map(stack => stack.list)).toEqual(['created', 'created'])
    expect(derived.stacks[0]!.pullRequests[0]!.kilnUrl).toMatch(/^https:\/\/kiln\.test\/#\/pr\//)
    expect(derived).not.toHaveProperty('links')
    expect(derived.partial).toBe(false)
    expect(derivedLinkViews(derived)).toEqual([])
  })

  it('reads the links of each repo one time, in any letter case', async () => {
    const graphql = fakeGraphql({ created: [node({ number: 1 })] })
    const derived = await derive(graphql, {
      lists: ['created'],
      withLinks: true,
      maxPages: 1,
      repos: ['JoeGaudet/Ember-Lattice', 'o/r'],
    })
    expect([...derived.links!.keys()]).toEqual(['joegaudet/ember-lattice', 'o/r'])
    expect(derivedLinkViews(derived).map(view => view.key)).toEqual([`${PRD}#WI-7`, `${PRD}#WI-8`])
  })

  it('takes only good settings', () => {
    expect(listsSetting({ lists: 'created' })).toEqual(['created'])
    expect(listsSetting({ lists: ['x'] })).toEqual(['created'])
    expect(listsSetting({ lists: ['review-requests', 'x'] })).toEqual(['review-requests'])
    expect(reposSetting({ repos: ['o/r', 'o', 5, 'a b/c'] })).toEqual(['o/r'])
    expect(reposSetting({ repos: 'o/r' })).toEqual([])
    for (const value of [0, 1.5, '3', null]) {
      expect(maxPagesSetting({ maxPages: value })).toBeUndefined()
    }
    expect(maxPagesSetting({ maxPages: 3 })).toBe(3)
  })
})

describe('the actions with an input that no schema checked', () => {
  const run = async (name: string, input: unknown): Promise<unknown> => {
    const action = kilnActions().find(item => item.name === name)!
    const request = async ({ json }: { json: { query: string; variables: Dict } }) => ({
      status: 200,
      data: {
        data: { r0: null, repository: { pullRequest: { title: 'x' } }, ...json.variables },
      },
    })
    const context = { http: { request }, settings: {} } as unknown as ActionContext
    return action.run(context, input as never)
  }

  it('refuse a repo or a number that is not one', async () => {
    for (const input of [undefined, {}, { repo: 5, number: 1 }]) {
      for (const name of ['kiln.pullRequests.get', 'kiln.links.get']) {
        await expect(run(name, input)).rejects.toThrow('"repo" must be owner/name.')
      }
    }
    for (const number of [undefined, 0, 1.5, '1']) {
      await expect(run('kiln.stacks.get', { repo: 'o/r', number })).rejects.toThrow(
        '"number" must be the number of a pull request.',
      )
    }
  })

  it('give the reason when links.json cannot be read', async () => {
    expect(await run('kiln.links.get', { repo: 'o/r' })).toEqual({
      repo: 'o/r',
      state: 'error',
      message: 'GitHub did not give the repo.',
    })
    expect(await run('kiln.links.forPullRequest', { repo: 'o/r', number: 1 })).toMatchObject({
      pullRequest: { repo: 'o/r', number: 1, title: 'x' },
      links: null,
      error: 'GitHub did not give the repo.',
    })
  })
})
