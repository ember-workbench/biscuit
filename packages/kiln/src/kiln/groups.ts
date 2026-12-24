// The groups of the Kiln list: a GitHub stack, a chain or a tree of branches, or one pull
// request. With the four signals of each pull request, and the merge line of each group.
//
// Ported from Kiln (https://github.com/ember-workbench/kiln, MIT, Copyright (c) 2026 Joe Gaudet),
// commit 2c7522b8ea9f12ee60bbe781a57e30ac74998810:
// - packages/stacks/src/groups.ts (`groupPullRequests`)
// - packages/stacks/src/signals.ts (`signalsOf`, `isGreen`)
// - packages/stacks/src/enums.ts (the values and the words of the signals)
// Changes: string unions for the enum classes. The logic is the same.
import type { MergeStateStatus, PullRequest, ReviewDecision, StatusState } from './model.js'

export type GroupKind = 'stack' | 'chain' | 'tree' | 'single'
export type ReviewSignal = 'approved' | 'changes' | 'required' | 'none'
export type ChecksSignal = 'pass' | 'fail' | 'running' | 'none'
export type RestackSignal = 'ok' | 'needed' | 'unknown'
export type StateSignal = 'open' | 'draft' | 'conflict'

/** The four signals of a row: the review, the checks, the restack need and the state. */
export interface Signals {
  readonly review: ReviewSignal
  readonly checks: ChecksSignal
  readonly restack: RestackSignal
  readonly state: StateSignal
}

/** The word that Kiln shows next to the icon of each signal. */
export const SIGNAL_WORDS = {
  review: {
    approved: 'Approved',
    changes: 'Changes requested',
    required: 'Review required',
    none: 'No review rule',
  },
  checks: { pass: 'Checks pass', fail: 'Checks fail', running: 'Checks run', none: 'No checks' },
  restack: { ok: 'Up to date', needed: 'Needs restack', unknown: 'Restack unknown' },
  state: { open: 'Ready', draft: 'Draft', conflict: 'Conflicts' },
} as const satisfies { readonly [K in keyof Signals]: Readonly<Record<Signals[K], string>> }

/** The four words of the signals of a pull request, in the order of the row. */
export function signalWords(signals: Signals): string[] {
  return [
    SIGNAL_WORDS.review[signals.review],
    SIGNAL_WORDS.checks[signals.checks],
    SIGNAL_WORDS.restack[signals.restack],
    SIGNAL_WORDS.state[signals.state],
  ]
}

const REVIEW: Readonly<Record<ReviewDecision, ReviewSignal>> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes',
  REVIEW_REQUIRED: 'required',
}

const CHECKS: Readonly<Record<StatusState, ChecksSignal>> = {
  SUCCESS: 'pass',
  FAILURE: 'fail',
  ERROR: 'fail',
  PENDING: 'running',
  EXPECTED: 'running',
}

export function signalsOf(pr: PullRequest): Signals {
  return {
    review: pr.reviewDecision === null ? 'none' : REVIEW[pr.reviewDecision],
    checks: pr.checks === null ? 'none' : CHECKS[pr.checks],
    restack: pr.behindBy === null ? 'unknown' : pr.behindBy > 0 ? 'needed' : 'ok',
    state: pr.isDraft ? 'draft' : pr.mergeable === 'CONFLICTING' ? 'conflict' : 'open',
  }
}

/** GitHub says that it can merge: MergeStateStatus CLEAN, HAS_HOOKS or UNSTABLE. */
const CAN_MERGE = new Set<MergeStateStatus>(['CLEAN', 'HAS_HOOKS', 'UNSTABLE'])

/**
 * Green: ready for review, the required reviews approve it, the checks pass, it needs no
 * restack, and GitHub says that it can merge.
 */
export function isGreen(pr: PullRequest): boolean {
  return (
    !pr.isDraft &&
    (pr.reviewDecision === 'APPROVED' || pr.reviewDecision === null) &&
    (pr.checks === 'SUCCESS' || pr.checks === null) &&
    pr.behindBy === 0 &&
    pr.mergeable === 'MERGEABLE' &&
    CAN_MERGE.has(pr.mergeStateStatus)
  )
}

export interface Member {
  readonly pr: PullRequest
  readonly signals: Signals
  readonly green: boolean
  /** 0 at the bottom of the group. In a stack or a chain, the position minus 1. */
  readonly depth: number
  /** The id of the pull request below this one, or null at the bottom. */
  readonly parent: string | null
}

/** One row group of the list. */
export interface Group {
  readonly kind: GroupKind
  readonly key: string
  readonly repo: string
  readonly label: string
  /** The branch that the bottom pull request targets. */
  readonly base: string
  /** The number of pull requests of a GitHub stack, else the number of members. */
  readonly size: number
  /** Top first. In a tree, the root is last. */
  readonly members: readonly Member[]
  /** The number of the highest pull request that can merge with each one below it. */
  readonly mergeLine: number | null
}

export const NO_STACK_DATA = 'GitHub sent no stack data. The groups come from the branches.'

/**
 * Groups the pull requests of one list. A pull request of a GitHub stack goes into that stack
 * at its position. Other pull requests on the head branch of an open pull request make a
 * branch chain, or a tree at a fork. The rest are single. The groups keep the order of the list.
 */
export function groupPullRequests(prs: readonly PullRequest[]): {
  groups: Group[]
  notice: string | null
} {
  const noStackData = prs.length > 0 && prs.every(pr => pr.stack === undefined)
  const { stacks, rest } = splitStacks(prs)
  const byFirst = new Map<string, Group>()
  for (const [key, members] of stacks) byFirst.set(members[0]!.id, stackGroup(key, members))
  for (const group of branchGroups(rest)) byFirst.set(firstIn(prs, group), group)

  const groups = prs.flatMap(pr => byFirst.get(pr.id) ?? [])
  return { groups, notice: noStackData ? NO_STACK_DATA : null }
}

/** The pull requests of each GitHub stack by its key, and the ones that are in no stack. */
function splitStacks(prs: readonly PullRequest[]): {
  stacks: Map<string, PullRequest[]>
  rest: PullRequest[]
} {
  const stacks = new Map<string, PullRequest[]>()
  const rest: PullRequest[] = []
  for (const pr of prs) {
    if (pr.stack) add(stacks, `${pr.repo}#stack-${pr.stack.number}`, pr)
    else rest.push(pr)
  }
  return { stacks, rest }
}

function add<T>(lists: Map<string, T[]>, key: string, item: T): void {
  const list = lists.get(key)
  if (list) list.push(item)
  else lists.set(key, [item])
}

function stackGroup(key: string, prs: readonly PullRequest[]): Group {
  const bottomUp = [...prs].sort((a, b) => a.stack!.position - b.stack!.position)
  const { number, base, size } = bottomUp[0]!.stack!
  return linear({ kind: 'stack', key, label: `Stack #${number}`, base, size }, bottomUp)
}

function linear(
  head: Pick<Group, 'kind' | 'key' | 'label' | 'base' | 'size'>,
  bottomUp: readonly PullRequest[],
): Group {
  const members = bottomUp.map((pr, i) => member(pr, i, i === 0 ? null : bottomUp[i - 1]!.id))
  let mergeLine: number | null = null
  for (const m of members) {
    if (!m.green) break
    mergeLine = m.pr.number
  }
  const { kind, key, label, base, size } = head
  const { repo } = bottomUp[0]!
  return { kind, key, repo, label, base, size, members: members.reverse(), mergeLine }
}

function member(pr: PullRequest, depth: number, parent: string | null): Member {
  return { pr, signals: signalsOf(pr), green: isGreen(pr), depth, parent }
}

/** Finds the pull request that another one is based on, or null. */
function parentsOf(prs: readonly PullRequest[]): (pr: PullRequest) => PullRequest | null {
  // A pull request of a fork has a head branch in another repo, so no other one is based on it,
  // and it is based on no other one.
  const sameRepo = (pr: PullRequest) => !pr.isCrossRepository
  const byHead = new Map<string, PullRequest>()
  for (const pr of prs) if (sameRepo(pr)) byHead.set(`${pr.repo}:${pr.head}`, pr)
  return pr => (sameRepo(pr) ? (byHead.get(`${pr.repo}:${pr.base}`) ?? null) : null)
}

/** The branch chains, the trees and the singles of the pull requests with no GitHub stack. */
function branchGroups(prs: readonly PullRequest[]): Group[] {
  const parentOf = parentsOf(prs)
  const children = new Map<string, PullRequest[]>()
  for (const pr of prs) {
    const parent = parentOf(pr)
    if (parent) add(children, parent.id, pr)
  }
  return prs.filter(pr => parentOf(pr) === null).map(root => branchGroup(root, children))
}

/** The group of one pull request at the bottom, and each one above it. */
function branchGroup(
  root: PullRequest,
  children: ReadonlyMap<string, readonly PullRequest[]>,
): Group {
  const all: Member[] = []
  const walk = (pr: PullRequest, depth: number, parent: string | null) => {
    all.push(member(pr, depth, parent))
    for (const child of children.get(pr.id) ?? []) walk(child, depth + 1, pr.id)
  }
  walk(root, 0, null)
  const { repo, base, number } = root
  const key = `${repo}@${root.head}#${number}`
  const size = all.length
  if (size === 1) {
    const mergeLine = all[0]!.green ? number : null
    return { kind: 'single', key, repo, label: `#${number}`, base, size, members: all, mergeLine }
  }
  if (all.every(m => (children.get(m.pr.id) ?? []).length <= 1)) {
    const bottomUp = all.map(m => m.pr)
    return linear({ kind: 'chain', key, label: 'Branch chain', base, size }, bottomUp)
  }
  const members = all.reverse()
  return { kind: 'tree', key, repo, label: 'Branch tree', base, size, members, mergeLine: null }
}

function firstIn(prs: readonly PullRequest[], group: Group): string {
  const ids = new Set(group.members.map(m => m.pr.id))
  return prs.find(pr => ids.has(pr.id))!.id
}
