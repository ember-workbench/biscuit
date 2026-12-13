// The test cases of Kiln for its queries and its loaders. Copied from
// https://github.com/ember-workbench/kiln (MIT), commit 2c7522b8ea9f12ee60bbe781a57e30ac74998810:
// packages/github/tests/queries.test.ts, packages/stacks/tests/load.test.ts and
// packages/stacks/tests/load-links.test.ts. Kiln also checks each query against the GitHub
// schema of @octokit/graphql-schema. This package has no GitHub GraphQL schema, so
// kiln-source.test.ts compares the queries with the Kiln source.
import { describe, expect, it } from 'vitest'
import {
  LIST_QUERY,
  NO_STACK_DATA,
  PR_QUERY,
  linksQuery,
  listSearch,
  loadLinks,
  loadList,
  readLinks,
  readRestack,
  restackQuery,
} from '../src/index.js'
import { fakeGraphql } from './helpers.js'
import { latticeLinks, listNode, stack12Nodes } from './kiln-fixtures.js'

describe('the queries (Kiln: queries.test.ts)', () => {
  it('the list query reads the description, for the magic words', () => {
    expect(LIST_QUERY).toMatch(/\n\s+body\n/)
  })

  it('each query asks for the cost and the rest of the points', () => {
    for (const query of [LIST_QUERY, restackQuery([]).query, linksQuery([]).query, PR_QUERY])
      expect(query.replace(/\s+/g, ' ')).toContain('rateLimit { cost remaining resetAt }')
  })

  it('the PR query asks for the fields of the list, and has no interpolation left', () => {
    for (const field of ['reviewDecision', 'mergeable', 'mergeStateStatus', 'isCrossRepository'])
      expect(PR_QUERY).toContain(field)
    expect(PR_QUERY).toContain('HEAD_REF_FORCE_PUSHED_EVENT')
    expect(PR_QUERY).not.toContain('${')
  })

  it('no query of this connector is a mutation', () => {
    for (const query of [LIST_QUERY, PR_QUERY, restackQuery([]).query, linksQuery([]).query])
      expect(query).not.toMatch(/\bmutation\b/)
  })

  it('listSearch finds the open pull requests of the account, and its review requests', () => {
    expect(listSearch('created')).toBe('is:pr is:open archived:false author:@me')
    expect(listSearch('review-requests')).toBe('is:pr is:open archived:false review-requested:@me')
  })

  it('restackQuery passes each name as a variable, never in the text of the query', () => {
    const { query, variables } = restackQuery([
      { key: 'a', owner: 'o"', repo: 'r', base: 'main', head: 'x") { evil }' },
    ])
    expect(query).not.toContain('evil')
    expect(variables).toEqual({ o0: 'o"', n0: 'r', b0: 'refs/heads/main', h0: 'x") { evil }' })
  })

  it('readRestack gives the commits that each head is behind its base, by key', () => {
    const items = [
      { key: 'a', owner: 'o', repo: 'r', base: 'main', head: 'one' },
      { key: 'b', owner: 'o', repo: 'r', base: 'one', head: 'two' },
      { key: 'c', owner: 'o', repo: 'r', base: 'gone', head: 'three' },
    ]
    const data = {
      p0: { ref: { compare: { behindBy: 0 } } },
      p1: { ref: { compare: { behindBy: 3 } } },
      p2: { ref: null },
    }
    expect(readRestack(items, data)).toEqual(
      new Map([
        ['a', 0],
        ['b', 3],
        ['c', null],
      ]),
    )
  })

  it('linksQuery asks for the three files of each repo, and readLinks reads them', () => {
    const repos = [
      { owner: 'o', name: 'r', folder: 'docs' },
      { owner: 'p', name: 'q', folder: 'skillsaw' },
    ]
    expect(linksQuery(repos).variables).toMatchObject({
      c0: 'HEAD:.skillsaw/config.json',
      l0: 'HEAD:docs/links.json',
      t1: 'HEAD:skillsaw/tree.json',
    })
    expect(
      readLinks(repos, {
        r0: { config: null, links: { text: '{}', isTruncated: false }, tree: null },
      }),
    ).toEqual([{ config: null, links: { text: '{}', truncated: false }, tree: null }, null])
  })
})

describe('loadList (Kiln: load.test.ts)', () => {
  it('reads the list, then the restack need, and groups stack #12 top first', async () => {
    const graphql = fakeGraphql({
      created: stack12Nodes(),
      behindBy: { 'virtual/port-tests': 3 },
    })

    const list = await loadList(graphql, 'created')

    expect(graphql.calls.map(c => c.operation)).toEqual(['KilnList', 'KilnRestack'])
    expect(graphql.calls[0]!.variables).toEqual({
      search: 'is:pr is:open archived:false author:@me',
      first: 50,
      after: null,
    })
    expect(list.login).toBe('joegaudet')
    expect(list.groups).toHaveLength(1)
    const [group] = list.groups
    expect(group!.label).toBe('Stack #12')
    expect(group!.members.map(m => m.pr.number)).toEqual([231, 229, 226, 224])
    expect(group!.members.find(m => m.pr.number === 226)!.signals.restack).toBe('needed')
    expect(group!.mergeLine).toBe(224)
    expect(list.notice).toBeNull()
    expect(list.more).toBe(false)
  })

  it('asks for the review requests of the account with the review-requested search', async () => {
    const graphql = fakeGraphql({ reviewRequests: stack12Nodes() })

    await loadList(graphql, 'review-requests')

    expect(graphql.calls[0]!.variables['search']).toBe(
      'is:pr is:open archived:false review-requested:@me',
    )
  })

  it('asks the restack need of each pull request on its own repo, base and head', async () => {
    const graphql = fakeGraphql({ created: stack12Nodes() })

    await loadList(graphql, 'created')

    const variables = graphql.calls[1]!.variables
    expect(variables).toMatchObject({
      o0: 'joegaudet',
      n0: 'ember-lattice',
      b0: 'refs/heads/virtual/measure',
      h0: 'virtual/pinning',
    })
    expect(Object.keys(variables).filter(k => k.startsWith('h'))).toHaveLength(4)
  })

  it('leaves a fork out of the restack query, and its restack is unknown', async () => {
    const graphql = fakeGraphql({ created: [listNode({ number: 7, isCrossRepository: true })] })

    const list = await loadList(graphql, 'created')

    expect(graphql.calls.map(c => c.operation)).toEqual(['KilnList'])
    expect(list.groups[0]!.members[0]!.signals.restack).toBe('unknown')
  })

  it('sends no restack query for an empty list', async () => {
    const graphql = fakeGraphql({ created: [] })

    const list = await loadList(graphql, 'created')

    expect(graphql.calls.map(c => c.operation)).toEqual(['KilnList'])
    expect(list.groups).toEqual([])
  })

  it('passes the notice of a list with no stack data', async () => {
    const nodes = stack12Nodes().map(node => {
      const { stack: _stack, stackEntry: _entry, ...rest } = node
      return rest
    })

    const list = await loadList(fakeGraphql({ created: nodes }), 'created')

    expect(list.notice).toBe(NO_STACK_DATA)
    expect(list.groups[0]!.label).toBe('Branch chain')
  })

  it('gives the rest of the points from the last answer', async () => {
    const list = await loadList(fakeGraphql({ created: stack12Nodes() }), 'created')

    expect(list.rateLimit).toEqual({ cost: 1, remaining: 4989, resetAt: '2026-12-04T21:00:00Z' })
  })

  it('leaves out a pull request that Kiln cannot read, and tells how many', async () => {
    const nodes: unknown[] = Array.from({ length: 100 }, (_, i) => listNode({ number: 1000 + i }))
    const { headRefName: _head, ...noHead } = nodes[40] as Record<string, unknown>
    nodes[40] = noHead

    const list = await loadList(fakeGraphql({ created: nodes }), 'created')

    const numbers = list.groups.flatMap(group => group.members.map(m => m.pr.number))
    expect(numbers).toHaveLength(99)
    expect(numbers).not.toContain(1040)
    expect(list.unreadable).toBe(1)
    expect(list.notice).toBe('Kiln could not read 1 pull request of this list.')
  })

  it('adds the count of the bad pull requests to the notice of a list with no stack data', async () => {
    const nodes: unknown[] = stack12Nodes().map(node => ({
      ...node,
      stack: undefined,
      stackEntry: undefined,
    }))
    nodes.push({ ...listNode({ number: 300 }), title: 7 })
    nodes.push({ ...listNode({ number: 301 }), repository: null })

    const list = await loadList(fakeGraphql({ created: nodes }), 'created')

    expect(list.unreadable).toBe(2)
    expect(list.notice).toBe(`${NO_STACK_DATA} Kiln could not read 2 pull requests of this list.`)
  })

  it('refuses an answer that has no viewer', async () => {
    const graphql = async () => ({
      data: { viewer: null, search: { nodes: [], pageInfo: { hasNextPage: false } } },
      rateLimit: null,
    })

    await expect(loadList(graphql, 'created')).rejects.toThrow(
      'Kiln cannot read the answer of the list query.',
    )
  })

  it('keeps a search result that is not a pull request out of the list, with no notice', async () => {
    const list = await loadList(fakeGraphql({ created: [...stack12Nodes(), {}] }), 'created')

    expect(list.unreadable).toBe(0)
    expect(list.notice).toBeNull()
  })

  // Not from Kiln: Kiln reads one page and shows `more`. This port can read the next pages.
  it('reads the next pages up to `maxPages`, and sends the restack query in parts of 50', async () => {
    const nodes = Array.from({ length: 120 }, (_, i) => listNode({ number: 2000 + i }))
    const world = { created: nodes, pageSize: 50 }

    const one = fakeGraphql(world)
    const first = await loadList(one, 'created', { maxPages: 1 })
    expect(first.pullRequests).toHaveLength(50)
    expect(first.more).toBe(true)

    const all = fakeGraphql(world)
    const list = await loadList(all, 'created')
    expect(list.pullRequests).toHaveLength(120)
    expect(list.more).toBe(false)
    expect(all.calls.map(c => c.operation)).toEqual([
      'KilnList',
      'KilnList',
      'KilnList',
      'KilnRestack',
      'KilnRestack',
      'KilnRestack',
    ])
    expect(all.calls[1]!.variables['after']).toBe('50')
  })
})

describe('loadLinks (Kiln: load-links.test.ts)', () => {
  it('reads the knowledge base of each repo with one query', async () => {
    const graphql = fakeGraphql({})

    const links = await loadLinks(graphql, [
      'ember-workbench/ember-lattice',
      'ember-workbench/kiln',
    ])

    expect(graphql.calls.map(c => c.operation)).toEqual(['KilnLinks'])
    expect(graphql.calls[0]!.variables).toMatchObject({
      o0: 'joegaudet',
      n0: 'ember-lattice',
      l0: 'HEAD:docs/links.json',
      o1: 'joegaudet',
      n1: 'kiln',
    })
    const lattice = links.get('ember-workbench/ember-lattice')!
    expect(lattice.state).toBe('ok')
    if (lattice.state !== 'ok') return
    expect(lattice.docs.folder).toBe('docs')
    expect(lattice.docs.links.issues['LAT-42']).toEqual(['prd/2026-12-01-lattice-plan#WI-8'])
    expect(lattice.docs.published['prd/2026-12-01-lattice-plan']).toBe(
      'https://claude.ai/artifact/LatticePlan',
    )
    expect(lattice.docs.pagesUrl).toBe('https://ember-workbench.dev/ember-lattice/')
    expect(links.get('ember-workbench/kiln')).toEqual({ state: 'none' })
  })

  it('reads the folder that the config gives with a second query, for those repos only', async () => {
    const graphql = fakeGraphql({
      files: {
        'ember-workbench/meridian': {
          '.skillsaw/config.json': JSON.stringify({ docs: { tree: 'kb' } }),
          'kb/links.json': JSON.stringify(latticeLinks()),
        },
      },
    })

    const links = await loadLinks(graphql, [
      'ember-workbench/ember-lattice',
      'ember-workbench/meridian',
    ])

    expect(graphql.calls.map(c => c.variables['l0'])).toEqual([
      'HEAD:docs/links.json',
      'HEAD:kb/links.json',
    ])
    expect(graphql.calls[1]!.variables['n0']).toBe('meridian')
    expect(graphql.calls[1]!.variables['n1']).toBeUndefined()
    const meridian = links.get('ember-workbench/meridian')!
    expect(meridian.state === 'ok' && meridian.docs.folder).toBe('kb')
    expect(links.get('ember-workbench/ember-lattice')!.state).toBe('ok')
  })

  it('reports a failed read for each repo, and makes no call with no repo', async () => {
    const failed = async () => {
      throw new Error('GitHub is down.')
    }
    expect((await loadLinks(failed, ['o/a', 'o/b'])).get('o/b')).toEqual({
      state: 'error',
      message: 'GitHub is down.',
    })

    const graphql = fakeGraphql({})
    expect(await loadLinks(graphql, [])).toEqual(new Map())
    expect(graphql.calls).toEqual([])
  })
})
