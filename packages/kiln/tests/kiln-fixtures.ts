// Fixtures copied from the test suite of Kiln (https://github.com/ember-workbench/kiln, MIT,
// Copyright (c) 2026 Joe Gaudet), commit 2c7522b8ea9f12ee60bbe781a57e30ac74998810:
// - `pr`, `stack12`: packages/stacks/tests/fixtures.ts
// - `listNode`, `stack12Nodes`, `listData`, `restackData`, `latticeLinks`, `latticeTree`,
//   `latticeDocs`, `linksData`: packages/host/src/fixtures.ts
// Kiln calls them "recorded GitHub answers". Kiln built them from its queries, which its tests
// check against the GitHub schema. Nobody recorded them from GitHub, and nothing here ran
// against GitHub.
// Changes: the enum members are their wire strings, and the answers are the plain `data` of a
// GraphQL response, with `rateLimit` in it, as GitHub sends it.
import type { ListNode, PullRequest } from '../src/index.js'

let next = 1

/** A green pull request of ember-workbench/ember-lattice, with the fields that a test changes. */
export function pr(fields: Partial<PullRequest> & { number: number }): PullRequest {
  return {
    id: `PR_${next++}`,
    repo: 'ember-workbench/ember-lattice',
    title: `Change ${fields.number}`,
    body: '',
    url: `https://github.com/ember-workbench/ember-lattice/pull/${fields.number}`,
    author: 'joegaudet',
    isDraft: false,
    base: 'main',
    head: `branch-${fields.number}`,
    isCrossRepository: false,
    reviewDecision: 'APPROVED',
    checks: 'SUCCESS',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    stack: null,
    behindBy: 0,
    ...fields,
  }
}

/** Stack #12 of FR-5: #224, #226, #229 and #231 at the positions 1 to 4. */
export function stack12(changes: Record<number, Partial<PullRequest>> = {}): PullRequest[] {
  const numbers = [224, 226, 229, 231]
  return numbers.map((number, i) =>
    pr({
      number,
      base: i === 0 ? 'main' : `branch-${numbers[i - 1]}`,
      stack: { number: 12, size: 4, position: i + 1, base: 'main' },
      ...changes[number],
    }),
  )
}

type Writable<T> = { -readonly [K in keyof T]: T[K] }
export type NodeFields = Partial<Writable<ListNode>> & { number: number }

let nextId = 1

/** An open, green pull request of ember-workbench/ember-lattice, with the fields that a test changes. */
export function listNode(fields: NodeFields): ListNode {
  const repo = fields.repository?.nameWithOwner ?? 'ember-workbench/ember-lattice'
  return {
    id: `PR_kwDO${nextId++}`,
    title: `Change ${fields.number}`,
    body: '',
    url: `https://github.com/${repo}/pull/${fields.number}`,
    isDraft: false,
    state: 'OPEN',
    updatedAt: '2026-12-04T10:00:00Z',
    author: { login: 'joegaudet' },
    repository: { nameWithOwner: repo },
    baseRefName: 'main',
    headRefName: `branch-${fields.number}`,
    headRefOid: `${fields.number}`.padStart(40, '0'),
    isCrossRepository: false,
    reviewDecision: 'APPROVED',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    stack: null,
    stackEntry: null,
    statusCheckRollup: { state: 'SUCCESS' },
    ...fields,
  }
}

/**
 * Stack #12: #224, #226, #229 and #231 at the positions 1 to 4. #224 is green, #229 waits for
 * a review and fails a check, and #231 is a draft with running checks. The search gives the
 * newest first. LAT-41 and LAT-42 are in the Lattice plan, and #231 names no issue.
 */
export function stack12Nodes(): ListNode[] {
  const stack = { number: 12, size: 4, baseRefName: 'main' }
  const rows: [number, string, string, Partial<Writable<ListNode>>][] = [
    [224, 'Add the virtual package', 'virtual/package', { body: 'Fixes LAT-41' }],
    [
      226,
      'Port the virtualizer test file',
      'virtual/port-tests',
      { body: 'Port the test file of the virtualizer first.\n\nFixes LAT-42' },
    ],
    [
      229,
      'Measure rows with ResizeObserver',
      'virtual/measure',
      {
        body: 'Part of LAT-42',
        reviewDecision: 'REVIEW_REQUIRED',
        statusCheckRollup: { state: 'FAILURE' },
        mergeStateStatus: 'BLOCKED',
      },
    ],
    [
      231,
      'Add row pinning to the virtualizer',
      'virtual/pinning',
      {
        isDraft: true,
        reviewDecision: 'REVIEW_REQUIRED',
        statusCheckRollup: { state: 'PENDING' },
        mergeStateStatus: 'DRAFT',
      },
    ],
  ]
  return rows
    .map(([number, title, head, fields], i) =>
      listNode({
        number,
        title,
        headRefName: head,
        baseRefName: i === 0 ? 'main' : rows[i - 1]![2],
        stack,
        stackEntry: { position: i + 1 },
        ...fields,
      }),
    )
    .reverse()
}

/** The `data` of the list query (KilnList) for these nodes. */
export function listData(
  nodes: readonly unknown[],
  options: { login?: string; hasNextPage?: boolean; endCursor?: string; remaining?: number } = {},
): Record<string, unknown> {
  return {
    rateLimit: { cost: 1, remaining: options.remaining ?? 4990, resetAt: '2026-12-04T21:00:00Z' },
    viewer: { login: options.login ?? 'joegaudet' },
    search: {
      issueCount: nodes.length,
      pageInfo: {
        hasNextPage: options.hasNextPage ?? false,
        endCursor: options.endCursor ?? null,
      },
      nodes,
    },
  }
}

/**
 * The `data` of the restack query (KilnRestack), from its variables: `behindBy` gives the
 * commits behind for a head branch, and each other head is up to date.
 */
export function restackData(
  variables: Record<string, unknown>,
  behindBy: Record<string, number> = {},
): Record<string, unknown> {
  const data: Record<string, unknown> = {
    rateLimit: { cost: 1, remaining: 4989, resetAt: '2026-12-04T21:00:00Z' },
  }
  for (const [name, head] of Object.entries(variables)) {
    const index = /^h(\d+)$/.exec(name)?.[1]
    if (index === undefined) continue
    data[`p${index}`] = { ref: { compare: { behindBy: behindBy[String(head)] ?? 0 } } }
  }
  return data
}

export const PRD = 'prd/2026-12-01-lattice-plan'
export const ONE_PAGER = 'one-pager/2026-11-30-lattice'
export const ADR = 'adr/0003-port-tests-first'
export const PRD_URL = 'https://claude.ai/artifact/LatticePlan'

/**
 * links.json of ember-workbench/ember-lattice, as skillsaw tree build writes it (version 1): LAT-41
 * and LAT-42 are WI-7 and WI-8 of the Lattice plan, and DEC-2 of WI-8 has ADR-0003.
 */
export function latticeLinks() {
  return {
    version: 1,
    tracker: { kind: 'linear', space: 'LAT', issueUrl: 'https://linear.app/workbench/issue/{id}' },
    issues: { 'LAT-41': [`${PRD}#WI-7`], 'LAT-42': [`${PRD}#WI-8`] } as Record<string, string[]>,
    items: {
      [`${PRD}#WI-7`]: {
        title: 'Add the virtual package',
        issue: 'https://linear.app/workbench/issue/LAT-41/add-the-virtual-package',
        reqs: ['FR-1'],
        decisions: [] as string[],
        adrs: [] as string[],
        depends: [] as string[],
      },
      [`${PRD}#WI-8`]: {
        title: 'Port the virtualizer tests',
        issue: 'https://linear.app/workbench/issue/LAT-42/port-the-tests',
        reqs: ['FR-3', 'NFR-1'],
        decisions: ['DEC-2'],
        adrs: [ADR],
        depends: ['WI-7'],
      },
    },
    pages: {
      [PRD]: {
        title: 'Lattice plan',
        kind: 'prd',
        path: 'docs/prd/2026-12-01-lattice-plan/index.html',
        onePager: ONE_PAGER,
        tracker: null,
      },
      [ONE_PAGER]: {
        title: 'Lattice',
        kind: 'one-pager',
        path: 'docs/one-pagers/2026-11-30-lattice/index.html',
        onePager: null,
        tracker: { kind: 'project', url: 'https://linear.app/workbench/project/lattice' },
      },
      [ADR]: {
        title: 'Port the tests first',
        kind: 'adr',
        path: 'docs/adr/0003-port-tests-first/index.html',
        onePager: null,
        tracker: null,
      },
    } as Record<
      string,
      { title: string; kind: string; path: string; onePager: string | null; tracker: object | null }
    >,
  }
}

/** tree.json of the same knowledge base: only the plan has a claude.ai link. */
export function latticeTree() {
  return {
    title: 'Lattice knowledge base',
    published: { [PRD]: { url: PRD_URL, hash: 'abc' } },
  }
}

export const LATTICE_CONFIG = JSON.stringify({
  tracker: { pagesUrl: 'https://ember-workbench.dev/ember-lattice/' },
})

/** The files of the knowledge base of ember-workbench/ember-lattice, by path. */
export function latticeDocs(): Record<string, string> {
  return {
    '.skillsaw/config.json': LATTICE_CONFIG,
    'docs/links.json': JSON.stringify(latticeLinks()),
    'docs/tree.json': JSON.stringify(latticeTree()),
  }
}

/**
 * The `data` of the links query (KilnLinks), from its variables: the files of each repo by
 * path. A repo that is not in `repos` has no file. ember-lattice has the Lattice knowledge
 * base unless `repos` gives it other files.
 */
export function linksData(
  variables: Record<string, unknown>,
  repos: Record<string, Record<string, string>> = {},
): Record<string, unknown> {
  const files: Record<string, Record<string, string>> = {
    'ember-workbench/ember-lattice': latticeDocs(),
    ...repos,
  }
  const data: Record<string, unknown> = {
    rateLimit: { cost: 1, remaining: 4988, resetAt: '2026-12-04T21:00:00Z' },
  }
  const blob = (repo: string, expression: unknown) => {
    const text = files[repo]?.[String(expression).replace(/^HEAD:/, '')]
    return text === undefined ? null : { text, isTruncated: false }
  }
  for (const name of Object.keys(variables)) {
    const index = /^o(\d+)$/.exec(name)?.[1]
    if (index === undefined) continue
    const repo = `${String(variables[`o${index}`])}/${String(variables[`n${index}`])}`
    data[`r${index}`] = {
      config: blob(repo, variables[`c${index}`]),
      links: blob(repo, variables[`l${index}`]),
      tree: blob(repo, variables[`t${index}`]),
    }
  }
  return data
}
