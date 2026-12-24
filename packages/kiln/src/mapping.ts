import type { Json, MirrorRecord, NativeType, RecordRef } from '@biscuit-ts/core'
import { pullRef } from '@biscuit-ts/github/base'
import {
  signalWords,
  type Group,
  type GroupKind,
  type Member,
  type Signals,
} from './kiln/groups.js'
import {
  GAP_LABELS,
  pageUrl,
  planLines,
  prLinks,
  type LinkedItem,
  type PlanLine,
  type PrLinks,
  type RepoDocs,
  type RepoLinks,
} from './kiln/links.js'
import type { PullRequest } from './kiln/model.js'
import type { ListKind } from './kiln/queries.js'

export const CONNECTOR = 'kiln'

/** The address of the Kiln PWA (README.md of Kiln). A team can host its own build. */
export const DEFAULT_APP_URL = 'https://ember-workbench.dev/kiln/app/'

/**
 * The native types of the mirror. Neither maps onto a shared type:
 * - A stack is a group of pull requests. It is not a `thread`: it holds no conversation. It
 *   is not a `work-item`: its pull requests are the work items, in the GitHub connector, and
 *   a second work item would count the same work two times.
 * - An item of links.json has a title and no state, and `WorkItem.state` is required.
 */
export const types: readonly NativeType[] = [
  { name: 'stack', title: 'Stack of pull requests' },
  { name: 'link', title: 'Plan item of links.json' },
]

// ───────────────────────────── Ids and URLs ─────────────────────────────

/**
 * The id of a stack. GitHub ignores case in repository names, so the repo is in lower case,
 * as in the ids of the GitHub connector.
 * - A GitHub stack: `owner/repo#stack-12`. It stays the same while pull requests merge.
 * - A branch chain, a tree or a single: `owner/repo#226`, the pull request at the bottom.
 */
export function stackId(group: Group): string {
  const repo = group.repo.toLowerCase()
  const stack = group.members.find(member => member.pr.stack)?.pr.stack
  if (group.kind === 'stack' && stack) return `${repo}#stack-${stack.number}`
  const root = group.members.find(member => member.depth === 0) ?? group.members.at(-1)!
  return `${repo}#${root.pr.number}`
}

export function stackRef(id: string): RecordRef {
  return { connector: CONNECTOR, type: 'stack', id }
}

/** The id of a plan item: `owner/repo:prd/2026-12-01-lattice-plan#WI-8`. */
export function linkId(repo: string, key: string): string {
  return `${repo.toLowerCase()}:${key}`
}

export function linkRef(repo: string, key: string): RecordRef {
  return { connector: CONNECTOR, type: 'link', id: linkId(repo, key) }
}

/**
 * The page of a pull request in Kiln: `#/pr/{owner}/{repo}/{number}/{tab}` (app/app/route-map.ts
 * of Kiln). The tabs are conversation, commits, checks and files (app/app/enums.ts).
 */
export function kilnUrl(
  repo: string,
  number: number,
  appUrl: string = DEFAULT_APP_URL,
  tab = 'conversation',
): string {
  const [owner = '', name = ''] = repo.split('/')
  const base = appUrl.replace(/#.*$/, '').replace(/\/?$/, '/')
  return `${base}#/pr/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/${number}/${tab}`
}

// ───────────────────────────── The view of a stack ─────────────────────────────

/** The links of a pull request to its issue and its plan, with the label of the gap. */
export interface PullRequestLinks extends PrLinks {
  readonly gapLabel: string | null
}

export function withGapLabel(links: PrLinks): PullRequestLinks {
  return { ...links, gapLabel: links.gap === null ? null : GAP_LABELS[links.gap] }
}

export interface StackPullRequest {
  /** The record of the pull request in the mirror of the GitHub connector. */
  readonly ref: RecordRef
  readonly number: number
  readonly title: string
  readonly url: string
  /** The page of the pull request in Kiln. */
  readonly kilnUrl: string
  readonly author: string | null
  readonly head: string
  readonly base: string
  readonly isDraft: boolean
  readonly reviewDecision: PullRequest['reviewDecision']
  readonly checks: PullRequest['checks']
  readonly mergeable: PullRequest['mergeable']
  readonly mergeStateStatus: PullRequest['mergeStateStatus']
  /** The commits that the head is behind its base. Null: not known. */
  readonly behindBy: number | null
  readonly signals: Signals
  /** The words of the four signals, as Kiln shows them. */
  readonly words: readonly string[]
  readonly green: boolean
  /** 0 at the bottom of the stack. */
  readonly depth: number
  /** The number of the pull request below, or null at the bottom. */
  readonly parent: number | null
  readonly updatedAt: string | null
  /** With `links: true`: the issue and the plan items. Null when the links were not read. */
  readonly links?: PullRequestLinks | null
}

/** Counts over the pull requests of a stack. Not in Kiln: Kiln shows the signals of each row. */
export interface StackRollup {
  readonly pullRequests: number
  readonly green: number
  readonly allGreen: boolean
  readonly drafts: number
  readonly needsRestack: number
  readonly restackUnknown: number
  readonly checksFailing: number
  readonly checksRunning: number
  readonly changesRequested: number
  readonly reviewRequired: number
  readonly conflicts: number
}

export interface StackView {
  readonly id: string
  /** The key of the group in Kiln. */
  readonly key: string
  readonly kind: GroupKind
  /** owner/name, as GitHub writes it. */
  readonly repo: string
  readonly label: string
  /** The branch that the bottom pull request targets. */
  readonly base: string
  /** The number of pull requests of a GitHub stack, else the number of members. */
  readonly size: number
  /** The number of the highest pull request that can merge with each one below it. */
  readonly mergeLine: number | null
  /** The list that gave the stack. */
  readonly list: ListKind
  readonly rollup: StackRollup
  /** Top first. In a tree, the root is last. */
  readonly pullRequests: readonly StackPullRequest[]
  /** With `links: true`: each PRD of the stack, with its work items in order. */
  readonly planLines?: readonly PlanLine[]
  readonly updatedAt: string | null
}

export interface StackViewOptions {
  readonly list: ListKind
  readonly appUrl?: string
  /** The links of each repo, and the known issue keys. With them, each pull request has `links`. */
  readonly links?: {
    readonly repos: ReadonlyMap<string, RepoLinks>
    readonly keys: ReadonlySet<string>
  }
}

function pullRequestView(
  { pr, signals, green, depth, parent }: Member,
  numberOf: ReadonlyMap<string, number>,
  appUrl: string | undefined,
): StackPullRequest {
  return {
    ref: pullRef(pr.repo, pr.number),
    number: pr.number,
    title: pr.title,
    url: pr.url,
    kilnUrl: kilnUrl(pr.repo, pr.number, appUrl),
    author: pr.author,
    head: pr.head,
    base: pr.base,
    isDraft: pr.isDraft,
    reviewDecision: pr.reviewDecision,
    checks: pr.checks,
    mergeable: pr.mergeable,
    mergeStateStatus: pr.mergeStateStatus,
    behindBy: pr.behindBy,
    signals,
    words: signalWords(signals),
    green,
    depth,
    parent: parent === null ? null : (numberOf.get(parent) ?? null),
    updatedAt: pr.updatedAt ?? null,
  }
}

function rollupOf(pullRequests: readonly StackPullRequest[]): StackRollup {
  const count = (test: (pr: StackPullRequest) => boolean) => pullRequests.filter(test).length
  return {
    pullRequests: pullRequests.length,
    green: count(pr => pr.green),
    allGreen: pullRequests.every(pr => pr.green),
    drafts: count(pr => pr.signals.state === 'draft'),
    needsRestack: count(pr => pr.signals.restack === 'needed'),
    restackUnknown: count(pr => pr.signals.restack === 'unknown'),
    checksFailing: count(pr => pr.signals.checks === 'fail'),
    checksRunning: count(pr => pr.signals.checks === 'running'),
    changesRequested: count(pr => pr.signals.review === 'changes'),
    reviewRequired: count(pr => pr.signals.review === 'required'),
    conflicts: count(pr => pr.signals.state === 'conflict'),
  }
}

export function stackView(group: Group, { list, appUrl, links }: StackViewOptions): StackView {
  const { key, kind, repo, label, base, size, mergeLine, members } = group
  const numberOf = new Map(members.map(({ pr }) => [pr.id, pr.number]))
  const plans = links && members.map(({ pr }) => prLinks(pr, links.repos.get(pr.repo), links.keys))
  const pullRequests = members.map((member, index): StackPullRequest => {
    const view = pullRequestView(member, numberOf, appUrl)
    const plan = plans?.[index]
    return plan === undefined ? view : { ...view, links: plan && withGapLabel(plan) }
  })
  const times = pullRequests.flatMap(pr => (pr.updatedAt ? [pr.updatedAt] : [])).sort()
  return {
    id: stackId(group),
    key,
    kind,
    repo,
    label,
    base,
    size,
    mergeLine,
    list,
    rollup: rollupOf(pullRequests),
    pullRequests,
    ...(plans ? { planLines: planLines(plans) } : {}),
    updatedAt: times.at(-1) ?? null,
  }
}

// ───────────────────────────── Records ─────────────────────────────

/** Plain JSON: no `undefined`. */
function json(value: unknown): Json {
  return JSON.parse(JSON.stringify(value)) as Json
}

function isoTime(value: string | null): string | undefined {
  if (!value) return undefined
  const time = Date.parse(value)
  return Number.isNaN(time) ? undefined : new Date(time).toISOString()
}

/** `Stack #12` has no repo in it, so the title adds one. */
export function stackTitle(view: StackView): string {
  const numbers = view.pullRequests.map(pr => `#${pr.number}`).join(', ')
  return view.kind === 'single'
    ? `${view.repo}#${view.pullRequests[0]?.number ?? ''}`
    : `${view.label} of ${view.repo} (${numbers})`
}

/**
 * The record of a stack. `text` holds the URL of each pull request. So the link pass, with
 * the references of the GitHub connector, links the stack to each `github` `pull_request`.
 * A stack has no page of its own, so the record has no `url`.
 */
export function stackRecord(view: StackView): MirrorRecord {
  const title = stackTitle(view)
  const lines = view.pullRequests.map(
    pr => `#${pr.number} ${pr.title} (${pr.words.join(', ')}) ${pr.url}`,
  )
  const mergeLine = view.mergeLine === null ? 'No merge line.' : `Merge line: #${view.mergeLine}.`
  const updatedAt = isoTime(view.updatedAt)
  return {
    connector: CONNECTOR,
    type: 'stack',
    id: view.id,
    data: json(view),
    title,
    text: [title, `Base: ${view.base}. ${mergeLine}`, ...lines].join('\n'),
    ...(updatedAt ? { updatedAt } : {}),
    scope: view.repo,
  }
}

/** A pull request of the list that names a plan item. */
export interface LinkedPullRequest {
  readonly ref: RecordRef
  readonly number: number
  readonly title: string
  readonly url: string
  /** The issue ID that joins the pull request and the item, for example LAT-42. */
  readonly issue: string
}

/** One item of links.json, as the mirror keeps it. */
export interface LinkView extends LinkedItem {
  readonly id: string
  /** owner/name */
  readonly repo: string
  /** prd/<dir>#WI-n */
  readonly key: string
  /** WI-n */
  readonly item: string
  /** The URL that opens the item in its PRD, or null. */
  readonly url: string | null
  readonly prd: { readonly key: string; readonly title: string; readonly url: string | null }
  /** The issue IDs of links.json that name the item. */
  readonly issues: readonly string[]
  /** The open pull requests of the lists that name one of these issues. */
  readonly pullRequests: readonly LinkedPullRequest[]
}

/** Adds an item to the list of a key. */
function addTo<T>(lists: Map<string, T[]>, key: string, item: T): void {
  const list = lists.get(key)
  if (list) list.push(item)
  else lists.set(key, [item])
}

/** The pull requests of the repo that name each item, by the key of the item. */
function pullsByItem(
  repo: string,
  docs: RepoDocs,
  pullRequests: readonly PullRequest[],
  keys: ReadonlySet<string>,
): Map<string, LinkedPullRequest[]> {
  const pullsOf = new Map<string, LinkedPullRequest[]>()
  const state: RepoLinks = { state: 'ok', docs }
  for (const pr of pullRequests) {
    if (pr.repo.toLowerCase() !== repo.toLowerCase()) continue
    const links = prLinks(pr, state, keys)
    if (!links?.issue) continue
    const { id: issue } = links.issue
    const { number, title, url } = pr
    for (const item of links.items) {
      addTo(pullsOf, item.key, { ref: pullRef(pr.repo, number), number, title, url, issue })
    }
  }
  return pullsOf
}

/** The items of the links.json of one repo, with the pull requests that name them. */
export function linkViews(
  repo: string,
  docs: RepoDocs,
  pullRequests: readonly PullRequest[] = [],
  keys: ReadonlySet<string> = new Set(),
): LinkView[] {
  const issuesOf = new Map<string, string[]>()
  for (const [issue, itemKeys] of Object.entries(docs.links.issues)) {
    for (const key of itemKeys) addTo(issuesOf, key, issue)
  }
  const pullsOf = pullsByItem(repo, docs, pullRequests, keys)
  return Object.entries(docs.links.items).map(([key, item]): LinkView => {
    const [prd = '', id = ''] = key.split('#')
    return {
      id: linkId(repo, key),
      repo,
      key,
      item: id,
      ...item,
      url: pageUrl(docs, prd, id),
      prd: { key: prd, title: docs.links.pages[prd]?.title ?? prd, url: pageUrl(docs, prd) },
      issues: issuesOf.get(key) ?? [],
      pullRequests: pullsOf.get(key) ?? [],
    }
  })
}

/**
 * The record of a plan item. `text` holds the URL of its issue and of each pull request, so
 * the link pass links the item to the records of the other connectors.
 */
export function linkRecord(view: LinkView): MirrorRecord {
  const title = view.item ? `${view.item} ${view.title}` : view.title
  const line = (name: string, values: readonly string[]): string[] =>
    values.length > 0 ? [`${name}: ${values.join(', ')}`] : []
  const text = [
    title,
    `Plan: ${view.prd.title}${view.prd.url ? ` ${view.prd.url}` : ''}`,
    ...line('Issues', view.issues),
    ...line('Issue', view.issue ? [view.issue] : []),
    ...line('Covers', view.reqs),
    ...line('Decisions', view.decisions),
    ...line('ADRs', view.adrs),
    ...line('Depends on', view.depends),
    ...view.pullRequests.map(pr => `Pull request #${pr.number} ${pr.title} ${pr.url}`),
  ].join('\n')
  return {
    connector: CONNECTOR,
    type: 'link',
    id: view.id,
    data: json(view),
    title,
    text,
    ...(view.url ? { url: view.url } : {}),
    scope: view.repo,
  }
}
