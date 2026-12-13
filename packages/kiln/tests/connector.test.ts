import { afterEach, describe, expect, it } from 'vitest'
import { isBiscuitError, type MirrorRecord, type RecordRef } from '@biscuit-ts/core'
import { githubReferences, pullRef } from '@biscuit-ts/github/base'
import { harness, recordProblems, type Harness } from '@biscuit-ts/test-support'
import {
  CAPABILITIES,
  IMPLEMENTED,
  createKiln,
  derive,
  derivedLinkViews,
  kiln,
  kilnUrl,
  linkRecord,
  skipped,
  stackRecord,
  type StackView,
} from '../src/index.js'
import { callsOf, fakeGraphql, kilnGithub, mixedNodes, prNode226, type World } from './helpers.js'
import { PRD, PRD_URL, latticeLinks, listNode, stack12Nodes } from './kiln-fixtures.js'

const user = { kind: 'user', account: 'joegaudet' } as const

let current: Harness | undefined
async function start(world: World, settings: Record<string, never> | object = {}) {
  current = await harness(kiln, {
    routes: service => kilnGithub(service, world),
    connection: user,
    settings: settings as Record<string, never>,
  })
  return current
}
afterEach(() => {
  current?.verify()
  current = undefined
})

describe('the connector', () => {
  it('is a view of GitHub: its base URL, its auth and its headers are the ones of GitHub', () => {
    expect(kiln.id).toBe('kiln')
    expect(kiln.auth.map(spec => [spec.type, spec.kind])).toEqual([
      ['oauth2', 'user'],
      ['token', 'user'],
    ])
    const connection = { meta: {} } as Parameters<Exclude<typeof kiln.baseUrl, string>>[0]
    expect((kiln.baseUrl as (c: typeof connection) => string)(connection)).toBe(
      'https://api.github.com',
    )
    expect(
      (kiln.baseUrl as (c: typeof connection) => string)({
        ...connection,
        meta: { baseUrl: 'https://github.example.com' },
      }),
    ).toBe('https://github.example.com/api/v3')
    expect(kiln.webhooks).toBeUndefined()
  })

  it('has five actions, each one a read, and no write', () => {
    expect(kiln.actions.map(action => [action.name, action.risk])).toEqual([
      ['kiln.stacks.list', 'read'],
      ['kiln.stacks.get', 'read'],
      ['kiln.pullRequests.get', 'read'],
      ['kiln.links.get', 'read'],
      ['kiln.links.forPullRequest', 'read'],
    ])
    expect(kiln.actions.every(action => action.generated === false)).toBe(true)
  })

  it('has an action or a reason for each capability of Kiln', () => {
    const operations = kiln.actions.map(action => [action.operation, action.name])
    expect(Object.fromEntries(operations)).toEqual(IMPLEMENTED)
    expect(kiln.skipped).toBe(skipped)
    expect(CAPABILITIES).toHaveLength(5 + Object.keys(skipped).length)
    for (const reason of Object.values(skipped)) expect(reason.length).toBeGreaterThan(40)
    for (const planned of [
      'operations.restack',
      'pullRequests.comment',
      'mcp.kiln_add_draft_comment',
      'mcp.kiln_draft_reply',
      'tracker.mcp.kiln_take_issue',
      'tracker.session',
    ])
      expect(skipped[planned]).toBeDefined()
    expect(skipped['operations.restack']).toContain('packages/host/src/desktop-host.ts:100')
  })
})

describe('kiln.stacks.list', () => {
  it('gives the stacks of the account with the state of each pull request', async () => {
    const h = await start({ created: mixedNodes(), behindBy: { 'virtual/port-tests': 3 } })

    const out = await h.run<{ login: string; stacks: StackView[]; more: boolean }>(
      'kiln.stacks.list',
      {},
    )

    expect(out.login).toBe('joegaudet')
    expect(out.more).toBe(false)
    expect(out.stacks.map(stack => [stack.id, stack.kind, stack.label])).toEqual([
      ['ember-workbench/ember-lattice#stack-12', 'stack', 'Stack #12'],
      ['ember-workbench/harnessed#10', 'chain', 'Branch chain'],
      ['ember-workbench/ember-lattice#7', 'single', '#7'],
    ])
    const [stack] = out.stacks
    expect(stack).toMatchObject({
      repo: 'ember-workbench/ember-lattice',
      base: 'main',
      size: 4,
      mergeLine: 224,
      list: 'created',
      rollup: {
        pullRequests: 4,
        green: 1,
        allGreen: false,
        drafts: 1,
        needsRestack: 1,
        checksFailing: 1,
        checksRunning: 1,
        reviewRequired: 2,
      },
      updatedAt: '2026-12-04T10:00:00Z',
    })
    expect(stack!.pullRequests.map(pr => pr.number)).toEqual([231, 229, 226, 224])
    expect(stack!.pullRequests[2]).toMatchObject({
      ref: { connector: 'github', type: 'pull_request', id: 'ember-workbench/ember-lattice#226' },
      title: 'Port the virtualizer test file',
      url: 'https://github.com/ember-workbench/ember-lattice/pull/226',
      kilnUrl:
        'https://ember-workbench.dev/kiln/app/#/pr/ember-workbench/ember-lattice/226/conversation',
      head: 'virtual/port-tests',
      base: 'virtual/package',
      reviewDecision: 'APPROVED',
      checks: 'SUCCESS',
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      behindBy: 3,
      signals: { review: 'approved', checks: 'pass', restack: 'needed', state: 'open' },
      words: ['Approved', 'Checks pass', 'Needs restack', 'Ready'],
      green: false,
      depth: 1,
      parent: 224,
    })
    expect(stack!.pullRequests[2]).not.toHaveProperty('links')
    expect(callsOf(h.service).map(call => call.operation)).toEqual(['KilnList', 'KilnRestack'])
  })

  it('reads the review requests, leaves out the singles, and adds the plan with `links`', async () => {
    const h = await start({ reviewRequests: mixedNodes() })

    const out = await h.run<{ list: string; stacks: StackView[] }>('kiln.stacks.list', {
      list: 'review-requests',
      singles: false,
      links: true,
    })

    expect(out.list).toBe('review-requests')
    expect(out.stacks.map(stack => stack.kind)).toEqual(['stack', 'chain'])
    expect(out.stacks[0]!.planLines).toEqual([
      {
        prd: { key: PRD, title: 'Lattice plan', url: PRD_URL },
        items: [
          { id: 'WI-7', url: `${PRD_URL}#WI-7` },
          { id: 'WI-8', url: `${PRD_URL}#WI-8` },
        ],
        project: { kind: 'project', url: 'https://linear.app/workbench/project/lattice' },
      },
    ])
    const [draft, , p226] = out.stacks[0]!.pullRequests
    expect(draft!.links).toMatchObject({ gap: 'no-issue', gapLabel: 'No issue' })
    expect(p226!.links).toMatchObject({ gap: null, issue: { id: 'LAT-42' } })
    // joegaudet/Harnessed has no links.json.
    expect(out.stacks[1]!.pullRequests[0]!.links).toMatchObject({ gap: 'no-knowledge-base' })
    expect(out.stacks[1]!.planLines).toEqual([])
    const calls = callsOf(h.service)
    expect(calls.map(call => call.operation)).toEqual(['KilnList', 'KilnRestack', 'KilnLinks'])
    expect(calls[0]!.variables['search']).toContain('review-requested:@me')
  })

  it('refuses an input that the schema does not allow', async () => {
    const h = await start({ created: [] })
    await expect(h.run('kiln.stacks.list', { list: 'mine' })).rejects.toSatisfy(error =>
      isBiscuitError(error, 'INVALID_INPUT'),
    )
    await expect(h.run('kiln.stacks.get', { repo: 'no-slash', number: 1 })).rejects.toSatisfy(
      error => isBiscuitError(error, 'INVALID_INPUT'),
    )
  })
})

describe('kiln.stacks.get', () => {
  it('finds the stack of a pull request, in any letter case of the repo', async () => {
    const h = await start({ created: mixedNodes() })

    const out = await h.run<{ stack: StackView; list: string }>('kiln.stacks.get', {
      repo: 'JoeGaudet/Ember-Lattice',
      number: 229,
    })

    expect(out.list).toBe('created')
    expect(out.stack.id).toBe('ember-workbench/ember-lattice#stack-12')
    expect(out.stack.pullRequests).toHaveLength(4)
  })

  it('looks in the review requests next, and reads the links of that repo only', async () => {
    const h = await start({ created: [listNode({ number: 7 })], reviewRequests: stack12Nodes() })

    const out = await h.run<{ stack: StackView; list: string }>('kiln.stacks.get', {
      repo: 'ember-workbench/ember-lattice',
      number: 224,
      links: true,
    })

    expect(out.list).toBe('review-requests')
    expect(out.stack.planLines![0]!.items.map(item => item.id)).toEqual(['WI-7', 'WI-8'])
    const links = callsOf(h.service).filter(call => call.operation === 'KilnLinks')
    expect(links).toHaveLength(1)
    expect(links[0]!.variables).toMatchObject({ o0: 'joegaudet', n0: 'ember-lattice' })
    expect(links[0]!.variables['o1']).toBeUndefined()
  })

  it('answers NOT_FOUND for a pull request that is in no list of the account', async () => {
    const h = await start({ created: stack12Nodes() })

    await expect(
      h.run('kiln.stacks.get', { repo: 'ember-workbench/ember-lattice', number: 999 }),
    ).rejects.toSatisfy(error => isBiscuitError(error, 'NOT_FOUND'))
  })
})

describe('kiln.pullRequests.get', () => {
  it('gives the frame of a pull request: the rail, the commits, the threads and the files', async () => {
    const h = await start({
      pulls: { 'ember-workbench/ember-lattice#226': prNode226() },
      behindBy: { 'virtual/port-tests': 2 },
    })

    const frame = await h.run<Record<string, unknown>>('kiln.pullRequests.get', {
      repo: 'ember-workbench/ember-lattice',
      number: 226,
    })

    expect(frame).toMatchObject({
      viewer: 'joegaudet',
      state: 'OPEN',
      pr: { number: 226, head: 'virtual/port-tests', behindBy: 2 },
      signals: { review: 'approved', checks: 'pass', restack: 'needed', state: 'open' },
      positionText: '2 of 4 in stack #12',
      additions: 120,
      deletions: 4,
      labels: [{ name: 'virtual', color: 'ededed' }],
      assignees: ['joegaudet'],
      reviewedOid: 'c2aaaaa'.padEnd(40, '0'),
      counts: { commits: 2, checks: 2, threads: 2, files: 2 },
      // The context with an unknown `__typename` is left out and counted.
      unreadable: 1,
      kilnUrl:
        'https://ember-workbench.dev/kiln/app/#/pr/ember-workbench/ember-lattice/226/conversation',
      rateLimit: { cost: 1, remaining: 4989 },
    })
    expect((frame['rail'] as { number: number }[]).map(entry => entry.number)).toEqual([
      231, 229, 226, 224,
    ])
    expect(frame['commits']).toEqual([
      {
        oid: 'c1aaaaa'.padEnd(40, '0'),
        short: 'c1aaaaa',
        headline: 'Port the virtualizer tests',
        author: 'joegaudet',
        at: '2026-12-03T09:10:00Z',
      },
      expect.objectContaining({ headline: 'Port the measure tests' }),
    ])
    expect(frame['checks']).toEqual([
      {
        type: 'check-run',
        name: 'test / unit (node 24)',
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        url: 'https://github.com/ember-workbench/ember-lattice/actions/runs/7001/job/9226',
        workflow: 'CI',
      },
      {
        type: 'status',
        name: 'deploy/preview',
        status: 'PENDING',
        conclusion: null,
        url: null,
        workflow: null,
      },
    ])
    const threads = frame['threads'] as Record<string, unknown>[]
    expect(threads[0]).toMatchObject({
      id: 'PRRT_1',
      path: 'packages/virtual/src/virtualizer.ts',
      line: 12,
      resolved: false,
      outdated: false,
      total: 2,
      comments: [
        { id: 'C1', author: 'octo-reviewer', body: 'Why 32 here?', at: '2026-12-04T09:01:00Z' },
        { id: 'C2', author: 'joegaudet', body: 'The default row height.' },
      ],
    })
    expect(threads[1]).toMatchObject({
      line: null,
      outdated: true,
      comments: [{ author: 'ghost' }],
    })
    expect(frame['files']).toEqual([
      {
        path: 'packages/virtual/src/virtualizer.ts',
        additions: 100,
        deletions: 4,
        change: 'MODIFIED',
        viewed: true,
      },
      {
        path: 'packages/virtual/tests/virtualizer.test.ts',
        additions: 20,
        deletions: 0,
        change: 'ADDED',
        viewed: false,
      },
    ])
    expect(JSON.stringify(frame)).not.toContain('<p>')
    const calls = callsOf(h.service)
    expect(calls.map(call => call.operation)).toEqual(['KilnPr', 'KilnRestack'])
    expect(calls[0]!.variables).toEqual({ owner: 'joegaudet', name: 'ember-lattice', number: 226 })
  })

  it('answers NOT_FOUND when GitHub gives no pull request', async () => {
    const h = await start({})
    await expect(
      h.run('kiln.pullRequests.get', { repo: 'ember-workbench/ember-lattice', number: 1 }),
    ).rejects.toSatisfy(error => isBiscuitError(error, 'NOT_FOUND'))
  })

  it('turns a GraphQL error into UPSTREAM, and the type NOT_FOUND into NOT_FOUND', async () => {
    const h = await start({})
    h.service.on('POST', '/graphql', () => ({
      data: null,
      errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a Repository.' }],
    }))
    await expect(h.run('kiln.pullRequests.get', { repo: 'o/gone', number: 1 })).rejects.toSatisfy(
      error => isBiscuitError(error, 'NOT_FOUND'),
    )
    h.service.on('POST', '/graphql', () => ({ errors: [{ message: 'Something broke.' }] }))
    await expect(h.run('kiln.pullRequests.get', { repo: 'o/r', number: 1 })).rejects.toSatisfy(
      error => isBiscuitError(error, 'UPSTREAM') && error.message.includes('Something broke.'),
    )
  })
})

describe('kiln.links.get and kiln.links.forPullRequest', () => {
  it('gives the parsed links.json of a repo', async () => {
    const h = await start({})

    const out = await h.run<Record<string, unknown>>('kiln.links.get', {
      repo: 'ember-workbench/ember-lattice',
    })

    const file = latticeLinks()
    expect(out).toEqual({
      repo: 'ember-workbench/ember-lattice',
      state: 'ok',
      folder: 'docs',
      version: 1,
      tracker: file.tracker,
      issues: file.issues,
      items: file.items,
      pages: file.pages,
      published: { [PRD]: PRD_URL },
      pagesUrl: 'https://ember-workbench.dev/ember-lattice/',
    })
  })

  it('tells when a repo has no links.json, or one that Kiln cannot read', async () => {
    const h = await start({
      files: { 'o/v2': { 'docs/links.json': JSON.stringify({ ...latticeLinks(), version: 2 }) } },
    })

    expect(await h.run('kiln.links.get', { repo: 'o/none' })).toEqual({
      repo: 'o/none',
      state: 'none',
    })
    expect(await h.run('kiln.links.get', { repo: 'o/v2' })).toEqual({
      repo: 'o/v2',
      state: 'error',
      message: 'links.json has the version 2. Kiln reads the version 1.',
    })
  })

  it('gives the plan items of a pull request', async () => {
    const h = await start({ pulls: { 'ember-workbench/ember-lattice#226': prNode226() } })

    const out = await h.run<Record<string, unknown>>('kiln.links.forPullRequest', {
      repo: 'ember-workbench/ember-lattice',
      number: 226,
    })

    expect(out['pullRequest']).toMatchObject({
      repo: 'ember-workbench/ember-lattice',
      number: 226,
      url: 'https://github.com/ember-workbench/ember-lattice/pull/226',
    })
    expect(out['links']).toMatchObject({
      gap: null,
      gapLabel: null,
      issue: {
        id: 'LAT-42',
        source: 'description',
        quote: 'Fixes LAT-42',
        url: 'https://linear.app/workbench/issue/LAT-42',
      },
      items: [{ id: 'WI-8', title: 'Port the virtualizer tests', url: `${PRD_URL}#WI-8` }],
      adrs: [{ label: 'ADR-0003' }],
      project: { kind: 'project' },
    })
    expect(callsOf(h.service).map(call => call.operation)).toEqual([
      'KilnConnectorPrHead',
      'KilnLinks',
    ])
  })
})

describe('the records of the mirror', () => {
  async function views(world: World) {
    const derived = await derive(fakeGraphql(world), { lists: ['created'], withLinks: true })
    return { derived, links: derivedLinkViews(derived) }
  }

  it('a stack: its id, its scope, and a text with the URL of each pull request', async () => {
    const { derived } = await views({ created: mixedNodes() })
    const record = stackRecord(derived.stacks[0]!)

    expect(recordProblems(record, kiln)).toEqual([])
    expect(record).toMatchObject({
      connector: 'kiln',
      type: 'stack',
      id: 'ember-workbench/ember-lattice#stack-12',
      title: 'Stack #12 of ember-workbench/ember-lattice (#231, #229, #226, #224)',
      scope: 'ember-workbench/ember-lattice',
      updatedAt: '2026-12-04T10:00:00.000Z',
    })
    expect(record.url).toBeUndefined()
    expect(record.shared).toBeUndefined()
    expect(record.text).toContain(
      '#226 Port the virtualizer test file (Approved, Checks pass, Up to date, Ready) https://github.com/ember-workbench/ember-lattice/pull/226',
    )
    // The scope is the name as GitHub writes it. The id is in lower case.
    const chain = stackRecord(derived.stacks[1]!)
    expect([chain.id, chain.scope]).toEqual(['ember-workbench/harnessed#10', 'joegaudet/Harnessed'])
  })

  it('the refs of a stack are the record ids of the GitHub connector', async () => {
    const { derived } = await views({ created: mixedNodes() })
    const record = stackRecord(derived.stacks[1]!)
    const refs = (record.data as unknown as StackView).pullRequests.map(pr => pr.ref)

    expect(refs).toEqual([pullRef('joegaudet/Harnessed', 11), pullRef('joegaudet/Harnessed', 10)])
    // The link pass: the references of the GitHub connector find the same refs in the text.
    const found: RecordRef[] = []
    for (const reference of githubReferences()) {
      for (const match of record.text!.matchAll(reference.pattern)) {
        const ref = reference.resolve(match)
        if (ref?.type === 'pull_request') found.push(ref)
      }
    }
    expect(found).toEqual(expect.arrayContaining(refs))
  })

  it('a plan item: the items of links.json, with the pull requests that name them', async () => {
    const { links } = await views({ created: mixedNodes() })
    const records = links.map(linkRecord)

    expect(records.map(record => record.id)).toEqual([
      `ember-workbench/ember-lattice:${PRD}#WI-7`,
      `ember-workbench/ember-lattice:${PRD}#WI-8`,
    ])
    const wi8: MirrorRecord = records[1]!
    expect(recordProblems(wi8, kiln)).toEqual([])
    expect(wi8).toMatchObject({
      type: 'link',
      title: 'WI-8 Port the virtualizer tests',
      url: `${PRD_URL}#WI-8`,
      scope: 'ember-workbench/ember-lattice',
    })
    expect(wi8.shared).toBeUndefined()
    expect(wi8.updatedAt).toBeUndefined()
    expect(wi8.data).toMatchObject({
      repo: 'ember-workbench/ember-lattice',
      key: `${PRD}#WI-8`,
      item: 'WI-8',
      title: 'Port the virtualizer tests',
      issue: 'https://linear.app/workbench/issue/LAT-42/port-the-tests',
      reqs: ['FR-3', 'NFR-1'],
      decisions: ['DEC-2'],
      adrs: ['adr/0003-port-tests-first'],
      depends: ['WI-7'],
      prd: { key: PRD, title: 'Lattice plan', url: PRD_URL },
      issues: ['LAT-42'],
      pullRequests: [
        { number: 229, issue: 'LAT-42', ref: pullRef('ember-workbench/ember-lattice', 229) },
        { number: 226, issue: 'LAT-42', ref: pullRef('ember-workbench/ember-lattice', 226) },
      ],
    })
    expect(wi8.text).toContain('https://linear.app/workbench/issue/LAT-42/port-the-tests')
    expect(wi8.text).toContain('https://github.com/ember-workbench/ember-lattice/pull/226')
  })

  it('kilnUrl follows the route of the Kiln app, also for a build of a team', () => {
    expect(kilnUrl('o/r', 5, 'https://kiln.example.com', 'files')).toBe(
      'https://kiln.example.com/#/pr/o/r/5/files',
    )
  })
})

describe('sync', () => {
  it('stacks: writes each stack, and no single unless the setting asks', async () => {
    const h = await start({ created: mixedNodes() })

    const run = await h.sync('stacks')

    expect(run.done).toBe(true)
    expect(run.records.map(record => record.id)).toEqual([
      'ember-workbench/ember-lattice#stack-12',
      'ember-workbench/harnessed#10',
    ])
    expect(JSON.parse(run.pages.at(-1)!.nextPoll!)).toEqual({
      ids: ['ember-workbench/ember-lattice#stack-12', 'ember-workbench/harnessed#10'],
    })
    const page = await h.biscuit.query({ connectors: ['kiln'], type: 'stack' }, h.caller)
    expect(page.records).toHaveLength(2)

    const singles = await start({ created: mixedNodes() }, { mirrorSingles: true })
    expect((await singles.sync('stacks')).records).toHaveLength(3)
  })

  it('stacks: the next poll deletes a stack that is gone, and updates the rest', async () => {
    const world: World = { created: mixedNodes() }
    const h = await start(world)
    const first = await h.sync('stacks')

    // The chain of joegaudet/Harnessed merged, and #224 of the stack too.
    world.created = stack12Nodes().filter(node => node.number !== 224)
    const context = h.context()
    const next = await kiln.sync![0]!.pull(context, first.pages.at(-1)!.nextPoll)

    expect(next.done).toBe(true)
    expect(next.changes).toEqual([
      {
        op: 'upsert',
        record: expect.objectContaining({ id: 'ember-workbench/ember-lattice#stack-12' }),
      },
      {
        op: 'delete',
        ref: { connector: 'kiln', type: 'stack', id: 'ember-workbench/harnessed#10' },
      },
    ])
    expect(JSON.parse(next.nextPoll!)).toEqual({ ids: ['ember-workbench/ember-lattice#stack-12'] })
    await h.biscuit.apply(h.connection, next.changes)
    const page = await h.biscuit.query({ connectors: ['kiln'], type: 'stack' }, h.caller)
    expect(page.records.map(record => record.id)).toEqual([
      'ember-workbench/ember-lattice#stack-12',
    ])
    expect((page.records[0]!.data as unknown as StackView).pullRequests).toHaveLength(3)
  })

  it('stacks: deletes nothing when the list is not whole', async () => {
    const world: World = { created: mixedNodes() }
    const h = await start(world, { maxPages: 1 })
    const first = await h.sync('stacks')

    world.created = Array.from({ length: 3 }, (_, i) => listNode({ number: 500 + i }))
    world.pageSize = 2
    const next = await kiln.sync![0]!.pull(h.context(), first.pages.at(-1)!.nextPoll)

    expect(next.changes.filter(change => change.op === 'delete')).toEqual([])
    expect(JSON.parse(next.nextPoll!).ids).toContain('ember-workbench/harnessed#10')
  })

  it('stacks: a stack of two lists is one record, and a cursor that is not JSON is no cursor', async () => {
    const h = await start(
      { created: stack12Nodes(), reviewRequests: [...stack12Nodes(), ...mixedNodes().slice(4)] },
      { lists: ['created', 'review-requests'] },
    )

    const page = await kiln.sync![0]!.pull(h.context(), 'not json')

    expect(page.changes.map(change => change.op === 'upsert' && change.record.id)).toEqual([
      'ember-workbench/ember-lattice#stack-12',
      'ember-workbench/harnessed#10',
    ])
    expect(callsOf(h.service).map(call => call.operation)).toEqual([
      'KilnList',
      'KilnRestack',
      'KilnList',
      'KilnRestack',
    ])
  })

  it('links: writes the plan items, with no restack query, and links them to GitHub', async () => {
    const h = await start({ created: mixedNodes() }, { repos: ['ember-workbench/meridian', 'bad'] })

    const run = await h.sync('links')

    expect(run.records.map(record => record.id)).toEqual([
      `ember-workbench/ember-lattice:${PRD}#WI-7`,
      `ember-workbench/ember-lattice:${PRD}#WI-8`,
    ])
    const calls = callsOf(h.service)
    expect(calls.map(call => call.operation)).toEqual(['KilnList', 'KilnLinks'])
    // The repos of the list, then the repo of the setting `repos`.
    expect(calls[1]!.variables).toMatchObject({
      n0: 'ember-lattice',
      n1: 'Harnessed',
      n2: 'meridian',
    })
    expect(calls[1]!.variables['n3']).toBeUndefined()
  })

  it('links: keeps the items of a repo whose read fails, and deletes the items that are gone', async () => {
    const world: World = { created: stack12Nodes() }
    const h = await start(world)
    const first = await h.sync('links')
    const links = kiln.sync![1]!

    world.files = { 'ember-workbench/ember-lattice': { 'docs/links.json': '{' } }
    const failed = await links.pull(h.context(), first.pages.at(-1)!.nextPoll)
    expect(failed.changes).toEqual([])
    expect(JSON.parse(failed.nextPoll!).ids).toHaveLength(2)

    const file = latticeLinks()
    const items: Record<string, unknown> = file.items
    delete items[`${PRD}#WI-7`]
    world.files = { 'ember-workbench/ember-lattice': { 'docs/links.json': JSON.stringify(file) } }
    const next = await links.pull(h.context(), failed.nextPoll)
    expect(next.changes.map(change => change.op)).toEqual(['upsert', 'delete'])
    expect(next.changes[1]).toEqual({
      op: 'delete',
      ref: { connector: 'kiln', type: 'link', id: `ember-workbench/ember-lattice:${PRD}#WI-7` },
    })
  })

  it('fetch reads one stack or one plan item again, and gives nothing for an unknown id', async () => {
    const h = await start({ created: mixedNodes() })
    const [stacks, links] = kiln.sync!

    const stack = await stacks!.fetch!(h.context(), {
      connector: 'kiln',
      type: 'stack',
      id: 'ember-workbench/harnessed#10',
    })
    expect(stack?.title).toBe('Branch chain of joegaudet/Harnessed (#11, #10)')
    const item = await links!.fetch!(h.context(), {
      connector: 'kiln',
      type: 'link',
      id: `ember-workbench/ember-lattice:${PRD}#WI-8`,
    })
    expect(item?.title).toBe('WI-8 Port the virtualizer tests')
    expect(
      await stacks!.fetch!(h.context(), { connector: 'kiln', type: 'stack', id: 'o/r#1' }),
    ).toBeUndefined()
  })

  it('polls: the lists each 5 minutes, links.json each 15 minutes', () => {
    expect(
      kiln.sync!.map(resource => [resource.name, resource.types, resource.pollSeconds]),
    ).toEqual([
      ['stacks', ['stack'], 300],
      ['links', ['link'], 900],
    ])
  })
})

describe('the link pass, with the GitHub connector in the same runtime', () => {
  it('links a stack and a plan item to the pull requests of the GitHub connector', async () => {
    const { githubConnector } = await import('@biscuit-ts/github/base')
    current = await harness(kiln, {
      routes: service => kilnGithub(service, { created: stack12Nodes() }),
      connection: user,
      otherConnectors: [githubConnector({ actions: [] })],
    })
    const h = current
    await h.sync('stacks')
    await h.sync('links')

    // `biscuit.links` shows a link only when the mirror has its other end. This test mirrors
    // no GitHub record, so it reads the links that the link pass wrote to the store.
    const stack = await h.store.links(h.caller.tenant, {
      connector: 'kiln',
      type: 'stack',
      id: 'ember-workbench/ember-lattice#stack-12',
    })
    expect(
      stack
        .map(link => [link.to.connector, link.to.type, link.to.id, link.relation, link.source])
        .sort(),
    ).toEqual(
      [224, 226, 229, 231].map(number => [
        'github',
        'pull_request',
        `ember-workbench/ember-lattice#${number}`,
        'mentions',
        'url',
      ]),
    )
    const item = await h.store.links(h.caller.tenant, {
      connector: 'kiln',
      type: 'link',
      id: `ember-workbench/ember-lattice:${PRD}#WI-8`,
    })
    expect(item.map(link => `${link.to.connector}:${link.to.id}`).sort()).toEqual([
      'github:ember-workbench/ember-lattice#226',
      'github:ember-workbench/ember-lattice#229',
    ])
  })
})

describe('references', () => {
  const resolve = (text: string, connector = kiln) =>
    connector.references!.flatMap(reference =>
      [...text.matchAll(reference.pattern)].flatMap(match => reference.resolve(match) ?? []),
    )

  it('a link to a pull request page of Kiln is the pull request of the GitHub connector', () => {
    expect(
      resolve(
        'See https://ember-workbench.dev/kiln/app/#/pr/JoeGaudet/ember-lattice/226/files and ' +
          'https://ember-workbench.dev/kiln/app#/pr/ember-workbench/harnessed/142',
      ),
    ).toEqual([
      pullRef('ember-workbench/ember-lattice', 226),
      pullRef('ember-workbench/harnessed', 142),
    ])
  })

  it('other links are no reference', () => {
    expect(resolve('https://ember-workbench.dev/kiln/app/#/fw7')).toEqual([])
    expect(resolve('https://ember-workbench.dev/kiln/guide/#/pr/o/r/1/files')).toEqual([])
    expect(resolve('kiln://app/#/pr/o/r/1/files')).toEqual([])
    expect(resolve('https://ember-workbench.dev/kiln/app/#/pr/o/r/12x')).toEqual([])
  })

  it('follows the address of a build of a team', () => {
    const own = createKiln({ appUrl: 'https://kiln.example.com/' })
    expect(resolve('https://kiln.example.com/#/pr/o/r/3/checks', own)).toEqual([pullRef('o/r', 3)])
    expect(resolve('https://ember-workbench.dev/kiln/app/#/pr/o/r/3/checks', own)).toEqual([])
  })
})
