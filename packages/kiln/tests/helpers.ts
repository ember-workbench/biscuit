import type { FakeService } from '@biscuit-ts/test-support'
import type { GraphqlAnswer, GraphqlCall, ListNode } from '../src/index.js'
import { linksData, listData, listNode, restackData, stack12Nodes } from './kiln-fixtures.js'

export interface World {
  /** The nodes of each list. `created` is the default of each other list. */
  created?: readonly unknown[]
  reviewRequests?: readonly unknown[]
  /** The commits behind, by head branch. */
  behindBy?: Record<string, number>
  /** The files of more repos, by repo and path. */
  files?: Record<string, Record<string, string>>
  /** The pull request nodes of the PR query, by `owner/name#number`. */
  pulls?: Record<string, unknown>
  /** The pull requests of one page of the list. Default: all on one page. */
  pageSize?: number
  login?: string
}

export interface Call {
  operation: string
  variables: Record<string, unknown>
}

/** The `data` of one Kiln query for a fake GitHub. `undefined`: no such operation. */
export function answer(world: World, query: string, variables: Record<string, unknown>): unknown {
  const operation = /\bquery\s+(\w+)/.exec(query)?.[1]
  if (operation === 'KilnList') {
    const requests = String(variables['search']).includes('review-requested:@me')
    const nodes = (requests ? world.reviewRequests : world.created) ?? []
    const size = world.pageSize ?? Math.max(nodes.length, 1)
    const start = variables['after'] ? Number(variables['after']) : 0
    const end = start + size
    return listData(nodes.slice(start, end), {
      hasNextPage: end < nodes.length,
      ...(end < nodes.length ? { endCursor: String(end) } : {}),
      ...(world.login ? { login: world.login } : {}),
    })
  }
  if (operation === 'KilnRestack') return restackData(variables, world.behindBy)
  if (operation === 'KilnLinks') return linksData(variables, world.files)
  if (operation === 'KilnPr' || operation === 'KilnConnectorPrHead') {
    const key = `${String(variables['owner'])}/${String(variables['name'])}#${String(variables['number'])}`
    return {
      rateLimit: { cost: 2, remaining: 4980, resetAt: '2026-12-04T21:00:00Z' },
      viewer: { login: world.login ?? 'joegaudet' },
      repository: { pullRequest: world.pulls?.[key] ?? null },
    }
  }
  return undefined
}

/** A GraphQL call that answers from a world, with the log of its calls. */
export function fakeGraphql(world: World): GraphqlCall & { calls: Call[] } {
  const calls: Call[] = []
  const call = (async (query: string, variables: Record<string, unknown>) => {
    calls.push({ operation: /\bquery\s+(\w+)/.exec(query)?.[1] ?? '', variables })
    const data = answer(world, query, variables) as Record<string, unknown>
    const { rateLimit = null, ...rest } = data
    return { data: rest, rateLimit } as GraphqlAnswer
  }) as GraphqlCall & { calls: Call[] }
  call.calls = calls
  return call
}

/** Routes of a fake GitHub: `POST /graphql` for the Kiln queries, and `GET /user`. */
export function kilnGithub(service: FakeService, world: World): void {
  service
    // The schema `private-user` of the GitHub OpenAPI description has these fields. Hand-made.
    .on('GET', '/user', { login: world.login ?? 'joegaudet', id: 1, name: 'Joe Gaudet' })
    .on('POST', '/graphql', request => {
      const body = request.body as { query: string; variables: Record<string, unknown> }
      const data = answer(world, body.query, body.variables ?? {})
      return data === undefined
        ? { errors: [{ message: 'Unknown operation of the fake GitHub.' }] }
        : { data }
    })
}

/** The graphql requests of a fake GitHub, as calls. */
export function callsOf(service: FakeService): Call[] {
  return service.requestsTo('POST', '/graphql').map(request => {
    const body = request.body as { query: string; variables: Record<string, unknown> }
    return { operation: /\bquery\s+(\w+)/.exec(body.query)?.[1] ?? '', variables: body.variables }
  })
}

/** Stack #12, a chain of two in another repo, and one single pull request. */
export function mixedNodes(): ListNode[] {
  const harnessed = { nameWithOwner: 'joegaudet/Harnessed' }
  return [
    ...stack12Nodes(),
    listNode({ number: 11, repository: harnessed, baseRefName: 'a', headRefName: 'b' }),
    listNode({ number: 10, repository: harnessed, baseRefName: 'main', headRefName: 'a' }),
    listNode({ number: 7 }),
  ]
}

/**
 * The pull request node of the PR query for #226 of Stack #12. Hand-made: the shape is
 * `PrNode` of packages/github/src/queries/pr.ts of Kiln, and the two threads are the ones of
 * `threads226` in packages/host/src/pr-fixtures.ts of Kiln.
 */
export function prNode226(): Record<string, unknown> {
  const node = stack12Nodes().find(item => item.number === 226)!
  const commit = (seed: string, headline: string, at: string) => ({
    commit: {
      oid: seed.padEnd(40, '0'),
      abbreviatedOid: seed,
      messageHeadline: headline,
      committedDate: at,
      authoredDate: at,
      author: { name: 'Joe Gaudet', user: { login: 'joegaudet' } },
      statusCheckRollup: { state: 'SUCCESS' },
    },
  })
  return {
    ...node,
    bodyHTML: '<p>Port the test file of the virtualizer first.</p>',
    createdAt: '2026-12-02T15:00:00Z',
    baseRefOid: 'b'.repeat(40),
    additions: 120,
    deletions: 4,
    changedFiles: 2,
    stack: {
      number: 12,
      size: 4,
      baseRefName: 'main',
      entries: {
        nodes: stack12Nodes()
          .reverse()
          .map((entry, i) => ({
            position: i + 1,
            pullRequest: {
              number: entry.number,
              title: entry.title,
              state: 'OPEN',
              isDraft: entry.isDraft,
              headRefName: entry.headRefName,
            },
          })),
      },
    },
    statusCheckRollup: {
      state: 'SUCCESS',
      contexts: {
        nodes: [
          {
            __typename: 'CheckRun',
            databaseId: 9226,
            name: 'test / unit (node 24)',
            status: 'COMPLETED',
            conclusion: 'SUCCESS',
            detailsUrl:
              'https://github.com/ember-workbench/ember-lattice/actions/runs/7001/job/9226',
            startedAt: '2026-12-04T08:31:00Z',
            completedAt: '2026-12-04T08:35:00Z',
            checkSuite: { workflowRun: { databaseId: 7001, workflow: { name: 'CI' } } },
            annotations: { nodes: [] },
          },
          {
            __typename: 'StatusContext',
            context: 'deploy/preview',
            state: 'PENDING',
            description: null,
            targetUrl: null,
            createdAt: '2026-12-04T08:31:00Z',
          },
          { __typename: 'Mystery' },
        ],
      },
    },
    labels: { nodes: [{ name: 'virtual', color: 'ededed' }] },
    assignees: { nodes: [{ login: 'joegaudet' }] },
    latestReviews: {
      nodes: [
        {
          author: { login: 'joegaudet' },
          state: 'COMMENTED',
          submittedAt: '2026-12-03T10:00:00Z',
          commit: { oid: 'c2aaaaa'.padEnd(40, '0') },
        },
      ],
    },
    commits: {
      totalCount: 2,
      nodes: [
        commit('c1aaaaa', 'Port the virtualizer tests', '2026-12-03T09:10:00Z'),
        commit('c2aaaaa', 'Port the measure tests', '2026-12-03T09:10:00Z'),
      ],
    },
    timelineItems: { totalCount: 0, nodes: [] },
    reviewThreads: {
      totalCount: 2,
      nodes: [
        {
          id: 'PRRT_1',
          path: 'packages/virtual/src/virtualizer.ts',
          line: 12,
          startLine: null,
          originalLine: 12,
          diffSide: 'RIGHT',
          isResolved: false,
          isOutdated: false,
          subjectType: 'LINE',
          comments: {
            totalCount: 2,
            nodes: [
              {
                id: 'C1',
                author: { login: 'octo-reviewer' },
                bodyText: 'Why 32 here?',
                createdAt: '2026-12-04T09:01:00Z',
              },
              {
                id: 'C2',
                author: { login: 'joegaudet' },
                bodyText: 'The default row height.',
                createdAt: '2026-12-04T09:05:00Z',
              },
            ],
          },
        },
        {
          id: 'PRRT_2',
          path: 'packages/virtual/src/index.ts',
          line: null,
          startLine: null,
          originalLine: 3,
          diffSide: 'RIGHT',
          isResolved: false,
          isOutdated: true,
          subjectType: 'LINE',
          comments: {
            totalCount: 1,
            nodes: [
              {
                id: 'C3',
                author: null,
                bodyText: 'Export the type too.',
                createdAt: '2026-12-03T11:00:00Z',
              },
            ],
          },
        },
      ],
    },
    files: {
      totalCount: 2,
      nodes: [
        {
          path: 'packages/virtual/src/virtualizer.ts',
          additions: 100,
          deletions: 4,
          changeType: 'MODIFIED',
          viewerViewedState: 'VIEWED',
        },
        {
          path: 'packages/virtual/tests/virtualizer.test.ts',
          additions: 20,
          deletions: 0,
          changeType: 'ADDED',
          viewerViewedState: 'UNVIEWED',
        },
      ],
    },
  }
}
