import { isArray, isNonEmptyString, isNumber, isPlainObject, isString } from '@sindresorhus/is'
import { given } from './given.js'
import type { Json, MirrorRecord, NativeType, RecordRef, WorkItem } from '@biscuit-ts/core'

// The native shapes, as far as the mapping reads them. Each object is stored whole in `data`.
// The names of the fields come from the schemas `repository`, `issue`, `pull-request`,
// `pull-request-simple`, `issue-comment`, `pull-request-review`,
// `pull-request-review-comment` and `simple-user` of the GitHub OpenAPI description.

export interface GithubUser {
  readonly login: string
  readonly id?: number
  readonly name?: string | null
  readonly email?: string | null
  readonly avatar_url?: string
  readonly html_url?: string
  readonly type?: string
  readonly updated_at?: string
}

export interface GithubRepo {
  readonly id?: number
  readonly name: string
  readonly full_name: string
  readonly description?: string | null
  readonly private?: boolean
  readonly html_url?: string
  readonly default_branch?: string
  readonly updated_at?: string | null
  readonly pushed_at?: string | null
}

export interface GithubLabel {
  readonly name?: string
}

export interface GithubIssue {
  readonly number: number
  readonly title: string
  readonly body?: string | null
  readonly state: string
  readonly state_reason?: string | null
  readonly html_url?: string
  readonly repository_url?: string
  readonly user?: GithubUser | null
  readonly assignees?: readonly GithubUser[] | null
  readonly labels?: readonly (GithubLabel | string)[]
  readonly created_at?: string
  readonly updated_at?: string
  readonly closed_at?: string | null
  /** Present when the issue is a pull request. */
  readonly pull_request?: { readonly merged_at?: string | null } | null
  readonly draft?: boolean
}

export interface GithubPull extends GithubIssue {
  readonly merged?: boolean
  readonly merged_at?: string | null
  readonly base?: { readonly ref?: string; readonly repo?: GithubRepo | null }
  readonly head?: { readonly ref?: string; readonly sha?: string }
}

export interface GithubComment {
  readonly id: number
  readonly body?: string | null
  readonly html_url?: string
  /** Issue comments: the API URL of the issue. */
  readonly issue_url?: string
  /** Review comments and reviews: the API URL of the pull request. */
  readonly pull_request_url?: string
  readonly user?: GithubUser | null
  readonly created_at?: string
  readonly updated_at?: string
}

export interface GithubReview extends GithubComment {
  readonly state?: string
  readonly submitted_at?: string | null
}

export const CONNECTOR = 'github'

/** The native types of the mirror. */
export const types: readonly NativeType[] = [
  { name: 'repo', title: 'Repository', shared: 'repo' },
  { name: 'issue', title: 'Issue', shared: 'work-item' },
  { name: 'pull_request', title: 'Pull request', shared: 'work-item' },
  { name: 'issue_comment', title: 'Comment on an issue or a pull request', shared: 'message' },
  { name: 'pull_request_review', title: 'Pull request review', shared: 'message' },
  { name: 'pull_request_review_comment', title: 'Review comment on a diff', shared: 'message' },
  { name: 'user', title: 'User', shared: 'person' },
]

// ───────────────────────────── Ids ─────────────────────────────
// An id must be the same from the API, from a webhook and from a URL in some text. GitHub
// ignores case in owner, repository and login names, so the ids are in lower case.

export function repoId(fullName: string): string {
  return fullName.toLowerCase()
}

export function repoRef(fullName: string): RecordRef {
  return { connector: CONNECTOR, type: 'repo', id: repoId(fullName) }
}

/** `owner/repo#123`, in lower case. Issues and pull requests share the numbers of a repo. */
export function numberId(fullName: string, number: number | string): string {
  return `${repoId(fullName)}#${number}`
}

export function issueRef(fullName: string, number: number | string): RecordRef {
  return { connector: CONNECTOR, type: 'issue', id: numberId(fullName, number) }
}

export function pullRef(fullName: string, number: number | string): RecordRef {
  return { connector: CONNECTOR, type: 'pull_request', id: numberId(fullName, number) }
}

/** The anchor of each comment type in a GitHub URL. */
export const ANCHORS = {
  issue_comment: 'issuecomment-',
  pull_request_review: 'pullrequestreview-',
  pull_request_review_comment: 'discussion_r',
} as const

export type CommentType = keyof typeof ANCHORS

/**
 * The ref of a comment: `owner/repo#issuecomment-123` or `owner/repo#discussion_r123`, the
 * repo and the anchor of the comment URL.
 * A review is `owner/repo#12-pullrequestreview-123`, with the number of its pull request: the
 * API reads a review through its pull request only, so `fetch` needs that number.
 */
export function commentRef(
  type: CommentType,
  fullName: string,
  id: number | string,
  pullNumber?: number | string,
): RecordRef {
  if (type === 'pull_request_review') {
    if (pullNumber === undefined)
      throw new TypeError('GitHub mapping: a review ref needs its pull request number.')
    return {
      connector: CONNECTOR,
      type,
      id: `${repoId(fullName)}#${pullNumber}-${ANCHORS[type]}${id}`,
    }
  }
  return { connector: CONNECTOR, type, id: `${repoId(fullName)}#${ANCHORS[type]}${id}` }
}

export function userRef(login: string): RecordRef {
  return { connector: CONNECTOR, type: 'user', id: login.toLowerCase() }
}

/** Splits `owner/repo#rest`. */
export function parseId(id: string): { repo: string; rest: string } | undefined {
  const match = /^([^/#\s]+\/[^/#\s]+)#(.+)$/.exec(id)
  return match ? { repo: match[1]!, rest: match[2]! } : undefined
}

// ───────────────────────────── Helpers ─────────────────────────────

const API_REPO = /\/repos\/([^/]+\/[^/]+)(?:\/(?:issues|pulls)\/(\d+))?/
const WEB_ITEM = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/(issues|pull)\/(\d+)/

/** `owner/repo` from an API URL such as `https://api.github.com/repos/o/r/issues/1`. */
export function repoOfApiUrl(url: string | undefined): string | undefined {
  return isString(url) ? API_REPO.exec(url)?.[1] : undefined
}

function numberOfApiUrl(url: string | undefined): string | undefined {
  return isString(url) ? API_REPO.exec(url)?.[2] : undefined
}

function need(value: string | undefined, what: string): string {
  if (!isNonEmptyString(value)) throw new TypeError(`GitHub mapping: ${what} is missing.`)
  return value
}

/** The text, or nothing for an empty one or another type. */
function filled(value: unknown): string | undefined {
  return isNonEmptyString(value) ? value : undefined
}

function text(...parts: readonly (string | null | undefined)[]): string {
  return parts.filter(isNonEmptyString).join('\n\n')
}

function author(user: GithubUser | null | undefined): { author: RecordRef } | undefined {
  return isPlainObject(user) && isNonEmptyString(user.login)
    ? { author: userRef(user.login) }
    : undefined
}

function labelNames(labels: GithubIssue['labels']): string[] {
  const names: string[] = []
  for (const label of isArray(labels) ? labels : []) {
    const name = isString(label) ? label : label?.name
    if (isNonEmptyString(name)) names.push(name)
  }
  return names
}

const json = (value: unknown): Json => value as Json

// ───────────────────────────── Records ─────────────────────────────

export function repoRecord(repo: GithubRepo): MirrorRecord {
  const updatedAt = repo.updated_at ?? repo.pushed_at
  return {
    connector: CONNECTOR,
    type: 'repo',
    id: repoId(repo.full_name),
    data: json(repo),
    title: repo.full_name,
    text: text(repo.full_name, repo.description),
    ...given('url', repo.html_url),
    ...given('updatedAt', updatedAt),
    scope: repo.full_name,
    shared: {
      type: 'repo',
      name: repo.name,
      fullName: repo.full_name,
      ...given('description', filled(repo.description)),
      ...(repo.private === undefined ? {} : { private: repo.private }),
      ...given('defaultBranch', repo.default_branch),
    },
  }
}

function workItem(
  item: GithubIssue,
  repo: string,
  kind: 'issue' | 'pull-request',
  state: Pick<WorkItem, 'state' | 'stateLabel'>,
): WorkItem {
  const assignees = (item.assignees ?? []).filter(user => isNonEmptyString(user?.login))
  const labels = labelNames(item.labels)
  return {
    type: 'work-item',
    title: item.title,
    ...given('body', filled(item.body)),
    key: `#${item.number}`,
    ...state,
    kind,
    ...author(item.user),
    ...(assignees.length > 0 ? { assignees: assignees.map(user => userRef(user.login)) } : {}),
    repo: repoRef(repo),
    ...(labels.length > 0 ? { labels } : {}),
    ...given('createdAt', item.created_at),
    ...given('closedAt', item.closed_at),
  }
}

function itemRecord(
  type: 'issue' | 'pull_request',
  item: GithubIssue,
  repo: string,
  shared: WorkItem,
): MirrorRecord {
  return {
    connector: CONNECTOR,
    type,
    id: numberId(repo, item.number),
    data: json(item),
    title: item.title,
    text: text(item.title, item.body),
    ...given('url', item.html_url),
    ...given('updatedAt', item.updated_at),
    scope: repo,
    shared,
  }
}

/** `true` when an item of the issues API is a pull request. */
export function isPullRequest(item: GithubIssue): boolean {
  return isPlainObject(item.pull_request)
}

/**
 * An issue. `repo` is the full name: give it when you know it (a webhook has it). Without it,
 * the function reads it from `repository_url`.
 * State: open → `open`. Closed as `not_planned` or `duplicate` → `cancelled`. Else `done`.
 */
export function issueRecord(issue: GithubIssue, repo?: string): MirrorRecord {
  const name = need(repo ?? repoOfApiUrl(issue.repository_url), 'the repository of the issue')
  const reason = issue.state_reason
  const closed = reason === 'not_planned' || reason === 'duplicate' ? 'cancelled' : 'done'
  const state = issue.state === 'open' ? 'open' : closed
  const stateLabel = isNonEmptyString(reason) ? `${issue.state} (${reason})` : issue.state
  return itemRecord('issue', issue, name, workItem(issue, name, 'issue', { state, stateLabel }))
}

function isMerged(pull: GithubPull): boolean {
  const at = [pull.merged_at, pull.pull_request?.merged_at]
  return pull.merged === true || at.some(isNonEmptyString)
}

function pullState(pull: GithubPull): Pick<WorkItem, 'state' | 'stateLabel'> {
  if (pull.state === 'open') {
    return { state: 'open', stateLabel: pull.draft === true ? 'draft' : 'open' }
  }
  return isMerged(pull)
    ? { state: 'done', stateLabel: 'merged' }
    : { state: 'cancelled', stateLabel: 'closed' }
}

/**
 * A pull request, from the pulls API, from a webhook, or from the issues API (an item with a
 * `pull_request` key). State: open → `open` (label `open` or `draft`). Merged → `done`.
 * Closed and not merged → `cancelled`.
 */
export function pullRecord(pull: GithubPull, repo?: string): MirrorRecord {
  const name = need(
    repo ?? pull.base?.repo?.full_name ?? repoOfApiUrl(pull.repository_url),
    'the repository of the pull request',
  )
  return itemRecord(
    'pull_request',
    pull,
    name,
    workItem(pull, name, 'pull-request', pullState(pull)),
  )
}

/** What a comment does not say itself. */
interface MessagePlace {
  readonly ref: RecordRef
  readonly repo: string
  readonly thread: RecordRef
  readonly title: string
  readonly sentAt: string | null | undefined
}

function messageRecord(comment: GithubComment, place: MessagePlace): MirrorRecord {
  const { ref, repo, thread, title, sentAt } = place
  const body = comment.body ?? ''
  return {
    ...ref,
    data: json(comment),
    title,
    text: body,
    ...given('url', comment.html_url),
    ...given('updatedAt', comment.updated_at ?? sentAt),
    scope: repo,
    shared: {
      type: 'message',
      body,
      ...author(comment.user),
      thread,
      ...given('sentAt', sentAt),
    },
  }
}

interface Parent {
  readonly repo: string
  readonly number: string
  /** `true` when the URL of the comment is on a pull request. */
  readonly onPull: boolean
}

/**
 * The parent of a comment: from the caller, else from the API URL of the parent, else from the
 * URL of the comment.
 */
function parentOf(
  comment: GithubComment,
  parent: { repo?: string; number?: number } | undefined,
  key: 'issue_url' | 'pull_request_url',
  names: { readonly repo: string; readonly number: string },
): Parent {
  const web = isString(comment.html_url) ? WEB_ITEM.exec(comment.html_url) : null
  const apiUrl = comment[key]
  const known = parent?.number
  const number = isNumber(known) ? String(known) : (numberOfApiUrl(apiUrl) ?? web?.[3])
  return {
    repo: need(parent?.repo ?? repoOfApiUrl(apiUrl) ?? web?.[1], names.repo),
    number: need(number, names.number),
    onPull: web?.[2] === 'pull',
  }
}

/**
 * A comment in the conversation of an issue or a pull request. The thread is that issue or
 * pull request. `html_url` says which one it is: `/pull/7#…` or `/issues/7#…`.
 */
export function issueCommentRecord(
  comment: GithubComment,
  parent?: { repo?: string; number?: number; pull?: boolean },
): MirrorRecord {
  const { repo, number, onPull } = parentOf(comment, parent, 'issue_url', {
    repo: 'the repository of the comment',
    number: 'the issue number of the comment',
  })
  return messageRecord(comment, {
    ref: commentRef('issue_comment', repo, comment.id),
    repo,
    thread: (parent?.pull ?? onPull) ? pullRef(repo, number) : issueRef(repo, number),
    title: `Comment on ${repo}#${number}`,
    sentAt: comment.created_at,
  })
}

const REVIEW_NAMES = {
  repo: 'the repository of the review',
  number: 'the pull request number of the review',
}

/** A review of a pull request. The thread is the pull request. The body can be empty. */
export function reviewRecord(
  review: GithubReview,
  parent?: { repo?: string; number?: number },
): MirrorRecord {
  const { repo, number } = parentOf(review, parent, 'pull_request_url', REVIEW_NAMES)
  const state = isNonEmptyString(review.state) ? ` (${review.state.toLowerCase()})` : ''
  return messageRecord(review, {
    ref: commentRef('pull_request_review', repo, review.id, number),
    repo,
    thread: pullRef(repo, number),
    title: `Review${state} on ${repo}#${number}`,
    sentAt: review.submitted_at,
  })
}

/** A line comment on the diff of a pull request. The thread is the pull request. */
export function reviewCommentRecord(
  comment: GithubComment,
  parent?: { repo?: string; number?: number },
): MirrorRecord {
  const { repo, number } = parentOf(comment, parent, 'pull_request_url', REVIEW_NAMES)
  return messageRecord(comment, {
    ref: commentRef('pull_request_review_comment', repo, comment.id),
    repo,
    thread: pullRef(repo, number),
    title: `Review comment on ${repo}#${number}`,
    sentAt: comment.created_at,
  })
}

/** A user, a bot or an organization member. It has no scope: a login is not private. */
export function userRecord(user: GithubUser): MirrorRecord {
  return {
    ...userRef(user.login),
    data: json(user),
    title: isNonEmptyString(user.name) ? `${user.name} (${user.login})` : user.login,
    text: text(user.login, user.name),
    ...given('url', user.html_url),
    ...given('updatedAt', user.updated_at),
    shared: {
      type: 'person',
      name: isNonEmptyString(user.name) ? user.name : user.login,
      handle: user.login,
      ...given('email', filled(user.email)),
      ...given('avatarUrl', user.avatar_url),
      ...(user.type === undefined ? {} : { bot: user.type === 'Bot' }),
    },
  }
}
