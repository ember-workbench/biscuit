// The test cases of Kiln for the groups, the signals and the list mapper. Copied from
// https://github.com/ember-workbench/kiln (MIT), commit 2c7522b8ea9f12ee60bbe781a57e30ac74998810:
// packages/stacks/tests/groups.test.ts, signals.test.ts and from-github.test.ts.
// Changes: the enum members are their string values.
import { describe, expect, it } from 'vitest'
import {
  NO_STACK_DATA,
  SIGNAL_WORDS,
  fromListNodes,
  groupPullRequests,
  isGreen,
  readListNode,
  signalsOf,
  signalWords,
  type ListNode,
  type PullRequest,
} from '../src/index.js'
import { pr, stack12 } from './kiln-fixtures.js'

const numbers = (group: { members: readonly { pr: { number: number } }[] }) =>
  group.members.map(m => m.pr.number)

describe('a GitHub stack (Kiln: groups.test.ts)', () => {
  it('is one group, top first, with the label of the stack', () => {
    const { groups, notice } = groupPullRequests(stack12())
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({ kind: 'stack', label: 'Stack #12', base: 'main', size: 4 })
    expect(numbers(groups[0]!)).toEqual([231, 229, 226, 224])
    expect(notice).toBeNull()
  })

  it('puts the pull requests at their positions when the list sends them in another order', () => {
    const { groups } = groupPullRequests(stack12().reverse())
    expect(numbers(groups[0]!)).toEqual([231, 229, 226, 224])
  })

  it('puts the merge line on the highest pull request that can merge with each one below', () => {
    const { groups } = groupPullRequests(stack12({ 226: { behindBy: 2 } }))
    expect(groups[0]!.mergeLine).toBe(224)
  })

  it('has the merge line at the top when each pull request is green', () => {
    expect(groupPullRequests(stack12()).groups[0]!.mergeLine).toBe(231)
  })

  it('has no merge line when the bottom pull request cannot merge', () => {
    const { groups } = groupPullRequests(
      stack12({ 224: { checks: 'FAILURE', mergeStateStatus: 'BLOCKED' } }),
    )
    expect(groups[0]!.mergeLine).toBeNull()
  })

  it('keeps two stacks of two repos apart, in the order of the list', () => {
    const other = stack12().map(p => ({ ...p, repo: 'ember-workbench/harnessed', id: `${p.id}-h` }))
    const { groups } = groupPullRequests([...stack12(), ...other])
    expect(groups.map(g => g.repo)).toEqual([
      'ember-workbench/ember-lattice',
      'ember-workbench/harnessed',
    ])
  })
})

describe('the pull requests with no GitHub stack (Kiln: groups.test.ts)', () => {
  it('make a branch chain when each one is based on the head of another', () => {
    const { groups } = groupPullRequests([
      pr({ number: 10, base: 'main', head: 'a' }),
      pr({ number: 12, base: 'b', head: 'c' }),
      pr({ number: 11, base: 'a', head: 'b' }),
    ])
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({ kind: 'chain', label: 'Branch chain', base: 'main' })
    expect(numbers(groups[0]!)).toEqual([12, 11, 10])
  })

  it('make a tree when two are based on the head of the same one', () => {
    const { groups } = groupPullRequests([
      pr({ number: 10, base: 'main', head: 'a' }),
      pr({ number: 11, base: 'a', head: 'b' }),
      pr({ number: 12, base: 'a', head: 'c' }),
    ])
    expect(groups).toHaveLength(1)
    expect(groups[0]!.kind).toBe('tree')
    const root = groups[0]!.members.find(m => m.pr.number === 10)!
    expect(root.depth).toBe(0)
    expect(
      groups[0]!.members
        .filter(m => m.parent === root.pr.id)
        .map(m => m.pr.number)
        .sort(),
    ).toEqual([11, 12])
    expect(groups[0]!.mergeLine).toBeNull()
  })

  it('are single when no other pull request is on their branches', () => {
    const { groups } = groupPullRequests([pr({ number: 7 }), pr({ number: 8 })])
    expect(groups.map(g => [g.kind, g.label])).toEqual([
      ['single', '#7'],
      ['single', '#8'],
    ])
  })

  it('do not chain a pull request of a fork to a branch of the same name', () => {
    const { groups } = groupPullRequests([
      pr({ number: 10, base: 'main', head: 'a' }),
      pr({ number: 11, base: 'a', head: 'b', isCrossRepository: true }),
    ])
    expect(groups.map(g => g.kind)).toEqual(['single', 'single'])
  })

  it('do not chain across repos', () => {
    const { groups } = groupPullRequests([
      pr({ number: 10, base: 'main', head: 'a' }),
      pr({ number: 11, base: 'a', head: 'b', repo: 'ember-workbench/harnessed' }),
    ])
    expect(groups.map(g => g.kind)).toEqual(['single', 'single'])
  })
})

describe('an answer with no stack fields (Kiln: groups.test.ts)', () => {
  it('makes branch chains from the base and head branches, with the notice', () => {
    const prs = stack12().map(p => {
      const { stack: _stack, ...rest } = p
      return rest
    })
    const { groups, notice } = groupPullRequests(prs)
    expect(notice).toBe(NO_STACK_DATA)
    expect(NO_STACK_DATA).toBe('GitHub sent no stack data. The groups come from the branches.')
    expect(groups).toHaveLength(1)
    expect(groups[0]!.kind).toBe('chain')
    expect(numbers(groups[0]!)).toEqual([231, 229, 226, 224])
  })
})

describe('the four signals of a row (Kiln: signals.test.ts)', () => {
  it('give a word for the review, the checks, the restack need and the state', () => {
    expect(signalsOf(pr({ number: 1 }))).toEqual({
      review: 'approved',
      checks: 'pass',
      restack: 'ok',
      state: 'open',
    })
  })

  it('say what blocks a pull request', () => {
    expect(
      signalsOf(
        pr({
          number: 1,
          isDraft: true,
          reviewDecision: 'CHANGES_REQUESTED',
          checks: 'FAILURE',
          behindBy: 3,
        }),
      ),
    ).toEqual({ review: 'changes', checks: 'fail', restack: 'needed', state: 'draft' })
  })

  it('show the other values', () => {
    const s = signalsOf(
      pr({
        number: 1,
        reviewDecision: 'REVIEW_REQUIRED',
        checks: 'PENDING',
        behindBy: null,
        mergeable: 'CONFLICTING',
      }),
    )
    expect(signalWords(s)).toEqual([
      'Review required',
      'Checks run',
      'Restack unknown',
      'Conflicts',
    ])
    const none = signalsOf(pr({ number: 2, reviewDecision: null, checks: null }))
    expect(SIGNAL_WORDS.review[none.review]).toBe('No review rule')
    expect(SIGNAL_WORDS.checks[none.checks]).toBe('No checks')
    expect(signalsOf(pr({ number: 2, checks: 'ERROR' })).checks).toBe('fail')
  })
})

describe('green (Kiln: signals.test.ts)', () => {
  it('is a ready, approved pull request with passing checks, no restack and a clean merge', () => {
    expect(isGreen(pr({ number: 1 }))).toBe(true)
    expect(isGreen(pr({ number: 1, reviewDecision: null }))).toBe(true)
    expect(isGreen(pr({ number: 1, mergeStateStatus: 'HAS_HOOKS' }))).toBe(true)
  })

  const blockers: [string, Partial<PullRequest>][] = [
    ['a draft', { isDraft: true }],
    ['a review required', { reviewDecision: 'REVIEW_REQUIRED' }],
    ['a failing check', { checks: 'FAILURE' }],
    ['a running check', { checks: 'PENDING' }],
    ['a restack need', { behindBy: 1 }],
    ['an unknown restack need', { behindBy: null }],
    ['a conflict', { mergeable: 'CONFLICTING' }],
    ['a blocked merge', { mergeStateStatus: 'BLOCKED' }],
  ]
  it.each(blockers)('is not %s', (_name, fields) => {
    expect(isGreen(pr({ number: 1, ...fields }))).toBe(false)
  })
})

const node: ListNode = {
  id: 'PR_kwDO1',
  number: 226,
  title: 'Add the virtual rows',
  body: 'Fixes LAT-42',
  url: 'https://github.com/ember-workbench/ember-lattice/pull/226',
  isDraft: false,
  state: 'OPEN',
  updatedAt: '2026-12-04T10:00:00Z',
  author: { login: 'joegaudet' },
  repository: { nameWithOwner: 'ember-workbench/ember-lattice' },
  baseRefName: 'virtual-1',
  headRefName: 'virtual-2',
  headRefOid: 'c0ffee1',
  isCrossRepository: false,
  reviewDecision: 'APPROVED',
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  stack: { number: 12, size: 4, baseRefName: 'main' },
  stackEntry: { position: 2 },
  statusCheckRollup: { state: 'SUCCESS' },
}

describe('fromListNodes (Kiln: from-github.test.ts)', () => {
  it('maps a node of the list query and its restack count', () => {
    const [pull] = fromListNodes([node], new Map([['PR_kwDO1', 3]]))
    expect(pull).toEqual({
      id: 'PR_kwDO1',
      repo: 'ember-workbench/ember-lattice',
      number: 226,
      title: 'Add the virtual rows',
      body: 'Fixes LAT-42',
      url: 'https://github.com/ember-workbench/ember-lattice/pull/226',
      author: 'joegaudet',
      isDraft: false,
      base: 'virtual-1',
      head: 'virtual-2',
      isCrossRepository: false,
      reviewDecision: 'APPROVED',
      checks: 'SUCCESS',
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      stack: { number: 12, size: 4, position: 2, base: 'main' },
      behindBy: 3,
      // Not in Kiln: this port keeps the time for the mirror.
      updatedAt: '2026-12-04T10:00:00Z',
    })
  })

  it('keeps null for a pull request in no stack, and undefined when GitHub sent no stack field', () => {
    const { stack: _s, stackEntry: _e, ...bare } = node
    const [inNoStack, noData] = fromListNodes(
      [{ ...node, stack: null, stackEntry: null }, bare],
      new Map(),
    )
    expect(inNoStack!.stack).toBeNull()
    expect(noData!.stack).toBeUndefined()
    expect('stack' in noData!).toBe(false)
    expect(noData!.behindBy).toBeNull()
  })

  it('leaves out the search results that are not pull requests, and the closed ones', () => {
    expect(fromListNodes(['empty', { ...node, state: 'MERGED' }], new Map())).toEqual([])
  })

  it('gives null checks and a null author when GitHub has none', () => {
    const [pull] = fromListNodes([{ ...node, statusCheckRollup: null, author: null }], new Map())
    expect(pull!.checks).toBeNull()
    expect(pull!.author).toBeNull()
  })
})

// Not from Kiln: the reader that stands in for the Millwork value class `ListNodeValue`.
describe('readListNode', () => {
  it('reads a node, an empty search result, and refuses a node with a bad field', () => {
    expect(readListNode(node)).toEqual(node)
    expect(readListNode({})).toBe('empty')
    expect(readListNode({ ...node, title: 7 })).toBeUndefined()
    expect(readListNode({ ...node, repository: null })).toBeUndefined()
    expect(readListNode({ ...node, stack: { number: 'x' } })).toBeUndefined()
    const { headRefName: _head, ...noHead } = node
    expect(readListNode(noHead)).toBeUndefined()
  })

  it('reads a value that GitHub adds later as unknown, not as an error', () => {
    const [pull] = fromListNodes(
      [
        readListNode({
          ...node,
          mergeable: 'NEW',
          mergeStateStatus: 'NEW',
          reviewDecision: 'NEW',
          statusCheckRollup: { state: 'NEW' },
        }) as ListNode,
      ],
      new Map(),
    )
    expect(pull).toMatchObject({
      mergeable: 'UNKNOWN',
      mergeStateStatus: 'UNKNOWN',
      reviewDecision: null,
      checks: null,
    })
  })
})
