// The PR frame of Kiln: one pull request, from one answer of the PR query.
//
// Ported from Kiln (https://github.com/ember-workbench/kiln, MIT, Copyright (c) 2026 Joe Gaudet),
// commit 2c7522b8ea9f12ee60bbe781a57e30ac74998810:
// - packages/pr/src/model.ts (`fromPrNode`: the header, the rail, the commits, the threads,
//   the files, the counts)
// Not ported: the timeline (packages/pr/src/timeline.ts), the check groups with their
// annotations (packages/pr/src/checks.ts), "since your last review" and the diff rows. This
// frame gives the check contexts as a flat list, and no HTML.
import { isArray, isBoolean, isNumber, isPlainObject, isString } from '@sindresorhus/is'
import { signalsOf, type Signals } from './groups.js'
import { readListNode, toPullRequest, type ListNode, type PullRequest } from './model.js'

export interface RailEntry {
  readonly position: number
  readonly number: number
  readonly title: string
  readonly state: string
  readonly isDraft: boolean
  readonly head: string
}

export interface FrameCommit {
  readonly oid: string
  readonly short: string
  readonly headline: string
  readonly author: string
  readonly at: string
}

export interface FrameThread {
  readonly id: string
  readonly path: string
  /** The line at the head, or null when the thread is outdated. */
  readonly line: number | null
  readonly startLine: number | null
  readonly originalLine: number | null
  readonly side: string
  readonly resolved: boolean
  readonly outdated: boolean
  readonly comments: readonly {
    readonly id: string
    readonly author: string
    readonly body: string
    readonly at: string
  }[]
  /** The number of comments of the thread. The query reads 20 at most. */
  readonly total: number
}

export interface FrameFile {
  readonly path: string
  readonly additions: number
  readonly deletions: number
  readonly change: string
  readonly viewed: boolean
}

/** One check run or one commit status of the head commit. */
export interface FrameCheck {
  readonly type: 'check-run' | 'status'
  readonly name: string
  /** CheckStatusState, or StatusState for a status. */
  readonly status: string
  /** CheckConclusionState. Null while the check runs, and for a status. */
  readonly conclusion: string | null
  readonly url: string | null
  readonly workflow: string | null
}

export interface FrameReview {
  readonly author: string
  readonly state: string
  readonly submittedAt: string | null
  readonly commit: string | null
}

export interface PrFrame {
  /** The pull request of the list. */
  readonly pr: PullRequest
  readonly signals: Signals
  readonly viewer: string
  /** OPEN, CLOSED or MERGED. */
  readonly state: string
  readonly createdAt: string
  readonly headOid: string
  readonly baseOid: string
  readonly additions: number
  readonly deletions: number
  readonly labels: readonly { readonly name: string; readonly color: string }[]
  readonly assignees: readonly string[]
  /** The stack rail, top first. Empty when the pull request is in no GitHub stack. */
  readonly rail: readonly RailEntry[]
  /** For example "2 of 4 in stack #12", or null. */
  readonly positionText: string | null
  /** Oldest first. The query reads the last 100. */
  readonly commits: readonly FrameCommit[]
  /** The latest review of each reviewer. */
  readonly reviews: readonly FrameReview[]
  /** The commit of the last review of the viewer, or null. */
  readonly reviewedOid: string | null
  readonly checks: readonly FrameCheck[]
  readonly threads: readonly FrameThread[]
  readonly files: readonly FrameFile[]
  readonly counts: {
    readonly commits: number
    readonly checks: number
    readonly threads: number
    readonly files: number
  }
  /** The nodes of the answer that this port cannot read, and left out. */
  readonly unreadable: number
}

type Dict = Record<string, unknown>

const text = (value: unknown, fallback = ''): string => (isString(value) ? value : fallback)
const textOrNull = (value: unknown): string | null => (isString(value) ? value : null)
const count = (value: unknown): number => (isNumber(value) && Number.isFinite(value) ? value : 0)
const countOrNull = (value: unknown): number | null =>
  isNumber(value) && Number.isFinite(value) ? value : null
const dict = (value: unknown): Dict => (isPlainObject(value) ? value : {})
const login = (value: unknown): string | null => textOrNull(dict(value)['login'])

/** The good nodes of a connection. A bad node counts in `dropped`. */
function nodesOf<T>(
  connection: unknown,
  read: (node: Dict) => T | undefined,
  dropped: { count: number },
): T[] {
  const nodes = dict(connection)['nodes']
  if (!isArray(nodes)) return []
  const out: T[] = []
  for (const node of nodes) {
    if (node === null || node === undefined) continue
    const item = isPlainObject(node) ? read(node) : undefined
    if (item === undefined) dropped.count++
    else out.push(item)
  }
  return out
}

function commit(node: Dict): FrameCommit | undefined {
  const value = dict(node['commit'])
  if (!isString(value['oid'])) return undefined
  const author = dict(value['author'])
  return {
    oid: value['oid'],
    short: text(value['abbreviatedOid'], value['oid'].slice(0, 7)),
    headline: text(value['messageHeadline']),
    author: login(author['user']) ?? textOrNull(author['name']) ?? 'unknown',
    at: text(value['committedDate']),
  }
}

function thread(node: Dict, dropped: { count: number }): FrameThread | undefined {
  if (!isString(node['id']) || !isString(node['path'])) return undefined
  const comments = nodesOf(
    node['comments'],
    item =>
      isString(item['id'])
        ? {
            id: item['id'],
            author: login(item['author']) ?? 'ghost',
            body: text(item['bodyText']),
            at: text(item['createdAt']),
          }
        : undefined,
    dropped,
  )
  return {
    id: node['id'],
    path: node['path'],
    line: countOrNull(node['line']),
    startLine: countOrNull(node['startLine']),
    originalLine: countOrNull(node['originalLine']),
    side: text(node['diffSide'], 'RIGHT'),
    resolved: node['isResolved'] === true,
    outdated: node['isOutdated'] === true,
    comments,
    total: total(node['comments'], comments),
  }
}

function check(node: Dict): FrameCheck | undefined {
  if (node['__typename'] === 'CheckRun' && isString(node['name'])) {
    const run = dict(dict(node['checkSuite'])['workflowRun'])
    return {
      type: 'check-run',
      name: node['name'],
      status: text(node['status']),
      conclusion: textOrNull(node['conclusion']),
      url: textOrNull(node['detailsUrl']),
      workflow: textOrNull(dict(run['workflow'])['name']),
    }
  }
  if (node['__typename'] === 'StatusContext' && isString(node['context'])) {
    return {
      type: 'status',
      name: node['context'],
      status: text(node['state']),
      conclusion: null,
      url: textOrNull(node['targetUrl']),
      workflow: null,
    }
  }
  return undefined
}

function railEntry(entry: Dict): RailEntry | undefined {
  const pull = dict(entry['pullRequest'])
  if (!isNumber(entry['position']) || !isNumber(pull['number'])) return undefined
  return {
    position: entry['position'],
    number: pull['number'],
    title: text(pull['title']),
    state: text(pull['state'], 'OPEN'),
    isDraft: isBoolean(pull['isDraft']) ? pull['isDraft'] : false,
    head: text(pull['headRefName']),
  }
}

function review(node: Dict): FrameReview | undefined {
  if (!isString(node['state'])) return undefined
  return {
    author: login(node['author']) ?? 'ghost',
    state: node['state'],
    submittedAt: textOrNull(node['submittedAt']),
    commit: textOrNull(dict(node['commit'])['oid']),
  }
}

function file(node: Dict): FrameFile | undefined {
  if (!isString(node['path'])) return undefined
  return {
    path: node['path'],
    additions: count(node['additions']),
    deletions: count(node['deletions']),
    change: text(node['changeType']),
    viewed: node['viewerViewedState'] === 'VIEWED',
  }
}

function label(node: Dict): { name: string; color: string } | undefined {
  if (!isString(node['name'])) return undefined
  return { name: node['name'], color: text(node['color']) }
}

/** `totalCount` of a connection, or the number of items that this port read. */
function total(connection: unknown, items: readonly unknown[]): number {
  return count(dict(connection)['totalCount']) || items.length
}

/** The commit of the last review of the viewer, or null. */
function reviewedBy(viewer: string, reviews: readonly FrameReview[]): string | null {
  const own = reviews.find(item => item.author === viewer && item.state !== 'PENDING')
  return own?.commit ?? null
}

/** For example "2 of 4 in stack #12", or null. */
function positionText({ stack }: PullRequest): string | null {
  return stack ? `${stack.position} of ${stack.size} in stack #${stack.number}` : null
}

/** The plain fields of the pull request that the list does not have. */
function headerOf(raw: Dict, node: ListNode) {
  return {
    state: node.state,
    createdAt: text(raw['createdAt']),
    headOid: node.headRefOid,
    baseOid: text(raw['baseRefOid']),
    additions: count(raw['additions']),
    deletions: count(raw['deletions']),
  }
}

/** The lists of the frame. A bad node counts in `dropped`. */
function listsOf(raw: Dict, dropped: { count: number }) {
  return {
    rail: nodesOf(dict(raw['stack'])['entries'], railEntry, dropped).sort(
      (a, b) => b.position - a.position,
    ),
    reviews: nodesOf(raw['latestReviews'], review, dropped),
    commits: nodesOf(raw['commits'], commit, dropped),
    checks: nodesOf(dict(raw['statusCheckRollup'])['contexts'], check, dropped),
    threads: nodesOf(raw['reviewThreads'], item => thread(item, dropped), dropped),
    files: nodesOf(raw['files'], file, dropped),
    labels: nodesOf(raw['labels'], label, dropped),
    assignees: nodesOf(raw['assignees'], user => login(user) ?? undefined, dropped),
  }
}

/**
 * The PR frame of one pull request node of the PR query. `undefined` when the node does not
 * have the fields of a list node. `behindBy` comes from the restack query.
 */
export function fromPrNode(
  raw: unknown,
  viewer: string,
  behindBy: number | null = null,
): PrFrame | undefined {
  const node = readListNode(raw)
  if (node === undefined || node === 'empty' || !isPlainObject(raw)) return undefined
  const dropped = { count: 0 }
  const pr = toPullRequest(node, behindBy)
  const { rail, reviews, commits, checks, threads, files, ...people } = listsOf(raw, dropped)
  return {
    pr,
    signals: signalsOf(pr),
    viewer,
    ...headerOf(raw, node),
    ...people,
    rail,
    positionText: positionText(pr),
    commits,
    reviews,
    reviewedOid: reviewedBy(viewer, reviews),
    checks,
    threads,
    files,
    counts: {
      commits: total(raw['commits'], commits),
      checks: checks.length,
      threads: total(raw['reviewThreads'], threads),
      files: count(raw['changedFiles']) || files.length,
    },
    unreadable: dropped.count,
  }
}
