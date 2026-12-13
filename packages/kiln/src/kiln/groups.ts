// The groups of the Kiln list: a GitHub stack, a chain or a tree of branches, or one pull
// request. With the four signals of each pull request, and the merge line of each group.
//
// Ported from Kiln (https://github.com/ember-workbench/kiln, MIT, Copyright (c) 2026 Joe Gaudet),
// commit 2c7522b8ea9f12ee60bbe781a57e30ac74998810:
// - packages/stacks/src/groups.ts (`groupPullRequests`)
// - packages/stacks/src/signals.ts (`signalsOf`, `isGreen`)
// - packages/stacks/src/enums.ts (the values and the words of the signals)
// Changes: string unions for the enum classes. The logic is the same, line for line.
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
  const stacks = new Map<string, PullRequest[]>()
  const rest: PullRequest[] = []
  for (const pr of prs) {
    if (!noStackData && pr.stack) {
      const key = `${pr.repo}#stack-${pr.stack.number}`
      stacks.set(key, [...(stacks.get(key) ?? []), pr])
    } else {
      rest.push(pr)
    }
  }

  const byFirst = new Map<string, Group>()
  for (const [key, members] of stacks) byFirst.set(members[0]!.id, stackGroup(key, members))
  for (const group of branchGroups(rest)) byFirst.set(firstIn(prs, group), group)

  const groups: Group[] = []
  for (const pr of prs) {
    const group = byFirst.get(pr.id)
    if (group) groups.push(group)
  }
  return { groups, notice: noStackData ? NO_STACK_DATA : null }
}

function stackGroup(key: string, prs: readonly PullRequest[]): Group {
  const bottomUp = [...prs].sort((a, b) => a.stack!.position - b.stack!.position)
  const first = bottomUp[0]!
  return linear(
    'stack',
    key,
    `Stack #${first.stack!.number}`,
    first.stack!.base,
    first.stack!.size,
    bottomUp,
  )
}

function linear(
  kind: GroupKind,
  key: string,
  label: string,
  base: string,
  size: number,
  bottomUp: readonly PullRequest[],
): Group {
  const members = bottomUp.map((pr, i) => member(pr, i, i === 0 ? null : bottomUp[i - 1]!.id))
  let mergeLine: number | null = null
  for (const m of members) {
    if (!m.green) break
    mergeLine = m.pr.number
  }
  return {
    kind,
    key,
    repo: bottomUp[0]!.repo,
    label,
    base,
    size,
    members: members.reverse(),
    mergeLine,
  }
}

function member(pr: PullRequest, depth: number, parent: string | null): Member {
  return { pr, signals: signalsOf(pr), green: isGreen(pr), depth, parent }
}

/** The branch chains, the trees and the singles of the pull requests with no GitHub stack. */
function branchGroups(prs: readonly PullRequest[]): Group[] {
  // A pull request of a fork has a head branch in another repo, so no other one is based on it,
  // and it is based on no other one.
  const sameRepo = (pr: PullRequest) => !pr.isCrossRepository
  const byHead = new Map<string, PullRequest>()
  for (const pr of prs) if (sameRepo(pr)) byHead.set(`${pr.repo}:${pr.head}`, pr)
  const parentOf = (pr: PullRequest) =>
    sameRepo(pr) ? (byHead.get(`${pr.repo}:${pr.base}`) ?? null) : null
  const children = new Map<string, PullRequest[]>()
  for (const pr of prs) {
    const parent = parentOf(pr)
    if (parent) children.set(parent.id, [...(children.get(parent.id) ?? []), pr])
  }

  const groups: Group[] = []
  for (const root of prs.filter(pr => parentOf(pr) === null)) {
    const all: Member[] = []
    const walk = (pr: PullRequest, depth: number, parent: string | null) => {
      all.push(member(pr, depth, parent))
      for (const child of children.get(pr.id) ?? []) walk(child, depth + 1, pr.id)
    }
    walk(root, 0, null)
    const key = `${root.repo}@${root.head}#${root.number}`
    if (all.length === 1) {
      groups.push({
        kind: 'single',
        key,
        repo: root.repo,
        label: `#${root.number}`,
        base: root.base,
        size: 1,
        members: all,
        mergeLine: all[0]!.green ? root.number : null,
      })
    } else if (all.every(m => (children.get(m.pr.id) ?? []).length <= 1)) {
      groups.push(
        linear(
          'chain',
          key,
          'Branch chain',
          root.base,
          all.length,
          all.map(m => m.pr),
        ),
      )
    } else {
      groups.push({
        kind: 'tree',
        key,
        repo: root.repo,
        label: 'Branch tree',
        base: root.base,
        size: all.length,
        members: all.reverse(),
        mergeLine: null,
      })
    }
  }
  return groups
}

function firstIn(prs: readonly PullRequest[], group: Group): string {
  const ids = new Set(group.members.map(m => m.pr.id))
  return prs.find(pr => ids.has(pr.id))!.id
}
