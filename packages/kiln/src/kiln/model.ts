// The pull request of the Kiln list, and the reader of one node of the list query.
//
// Ported from Kiln (https://github.com/ember-workbench/kiln, MIT, Copyright (c) 2026 Joe Gaudet),
// commit 2c7522b8ea9f12ee60bbe781a57e30ac74998810:
// - packages/stacks/src/model.ts (`PullRequest`)
// - packages/stacks/src/from-github.ts (`fromListNodes`, `toPullRequest`)
// - packages/github/src/enums.ts (the wire values of GitHub)
// - packages/github/src/answers.ts (`ListNodeValue`: which fields a node must have)
// Changes: Kiln uses enum classes of @real-enums/core and value classes of @millwork-ts/core.
// This port uses string unions and plain checks. `PullRequest` also keeps `updatedAt`, which
// the mirror needs.
import { isBoolean, isNumber, isPlainObject, isString } from '@sindresorhus/is'

export const REVIEW_DECISIONS = ['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED'] as const
export const STATUS_STATES = ['ERROR', 'EXPECTED', 'FAILURE', 'PENDING', 'SUCCESS'] as const
export const MERGEABLE_STATES = ['CONFLICTING', 'MERGEABLE', 'UNKNOWN'] as const
export const MERGE_STATE_STATUSES = [
  'BEHIND',
  'BLOCKED',
  'CLEAN',
  'DIRTY',
  'DRAFT',
  'HAS_HOOKS',
  'UNKNOWN',
  'UNSTABLE',
] as const

/** PullRequestReviewDecision of GitHub: what the review rules of the base branch say. */
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number]
/** StatusState of GitHub: the state of the check rollup of a commit. */
export type StatusState = (typeof STATUS_STATES)[number]
/** MergeableState of GitHub: whether the pull request has conflicts. */
export type MergeableState = (typeof MERGEABLE_STATES)[number]
/** MergeStateStatus of GitHub: whether GitHub can merge the pull request now. */
export type MergeStateStatus = (typeof MERGE_STATE_STATUSES)[number]

/** One node of the list query, as GitHub gives it. */
export interface ListNode {
  readonly id: string
  readonly number: number
  readonly title: string
  readonly body: string
  readonly url: string
  readonly isDraft: boolean
  readonly state: string
  readonly updatedAt: string
  readonly author: { readonly login: string } | null
  readonly repository: { readonly nameWithOwner: string }
  readonly baseRefName: string
  readonly headRefName: string
  readonly headRefOid: string
  readonly isCrossRepository: boolean
  readonly reviewDecision: string | null
  readonly mergeable: string
  readonly mergeStateStatus: string
  /** Undefined when GitHub sent no stack fields. */
  readonly stack?: {
    readonly number: number
    readonly size: number
    readonly baseRefName: string
  } | null
  readonly stackEntry?: { readonly position: number } | null
  readonly statusCheckRollup: { readonly state: string } | null
}

/** The pull request of the list, as the groups read it. */
export interface PullRequest {
  /** The node id of GitHub. */
  readonly id: string
  /** owner/name */
  readonly repo: string
  readonly number: number
  readonly title: string
  /** The description, in Markdown. */
  readonly body: string
  readonly url: string
  readonly author: string | null
  readonly isDraft: boolean
  /** The base branch. */
  readonly base: string
  /** The head branch. */
  readonly head: string
  readonly isCrossRepository: boolean
  readonly reviewDecision: ReviewDecision | null
  /** The state of statusCheckRollup, or null with no checks. */
  readonly checks: StatusState | null
  readonly mergeable: MergeableState
  readonly mergeStateStatus: MergeStateStatus
  /**
   * The GitHub stack: null when the pull request is in no stack. Undefined when GitHub sent no
   * stack fields; then the groups come from the branches.
   */
  readonly stack?: {
    readonly number: number
    readonly size: number
    readonly position: number
    readonly base: string
  } | null
  /** The commits that the head is behind the base. Null when it is not known. */
  readonly behindBy: number | null
  /** Not in Kiln: the time of the last change, for the mirror. */
  readonly updatedAt?: string
}

function oneOf<T extends string>(values: readonly T[], value: unknown): T | undefined {
  return values.find(item => item === value)
}

const isFiniteNumber = (value: unknown): value is number =>
  isNumber(value) && Number.isFinite(value)

/** The mark of a field that is there and that Kiln cannot read. */
const BAD = Symbol('bad')

/** Reads an object. Null and missing stay as they are. */
function optionalObject<T>(
  raw: unknown,
  read: (value: Record<string, unknown>) => T | undefined,
): T | null | undefined | typeof BAD {
  if (raw === undefined || raw === null) return raw
  if (!isPlainObject(raw)) return BAD
  return read(raw) ?? BAD
}

const TEXTS = [
  'id',
  'title',
  'body',
  'url',
  'state',
  'updatedAt',
  'baseRefName',
  'headRefName',
  'headRefOid',
  'mergeable',
  'mergeStateStatus',
] as const

type Raw = Record<string, unknown>

/** The fields that each node must have. */
type Required = Raw & {
  number: number
  isDraft: boolean
  isCrossRepository: boolean
  repository: { nameWithOwner: string }
} & Record<(typeof TEXTS)[number], string>

function hasRequired(raw: unknown): raw is Required {
  if (!isPlainObject(raw)) return false
  if (!TEXTS.every(key => isString(raw[key]))) return false
  if (!isFiniteNumber(raw['number'])) return false
  if (!isBoolean(raw['isDraft']) || !isBoolean(raw['isCrossRepository'])) return false
  const repository = raw['repository']
  return isPlainObject(repository) && isString(repository['nameWithOwner'])
}

function readStack(value: Raw): NonNullable<ListNode['stack']> | undefined {
  const { number, size, baseRefName } = value
  if (!isFiniteNumber(number) || !isFiniteNumber(size) || !isString(baseRefName)) return undefined
  return { number, size, baseRefName }
}

/** The fields that can be null or missing. */
interface OptionalFields {
  author: ListNode['author'] | undefined
  statusCheckRollup: ListNode['statusCheckRollup'] | undefined
  reviewDecision: string | null
  stack: ListNode['stack'] | undefined
  stackEntry: ListNode['stackEntry'] | undefined
}

/** Reads the optional fields. `BAD` marks a wrong one. */
function readOptional(raw: Raw): {
  [K in keyof OptionalFields]: OptionalFields[K] | typeof BAD
} {
  const reviewDecision = raw['reviewDecision'] ?? null
  return {
    author: optionalObject(raw['author'], ({ login }) => (isString(login) ? { login } : undefined)),
    statusCheckRollup: optionalObject(raw['statusCheckRollup'], ({ state }) =>
      isString(state) ? { state } : undefined,
    ),
    reviewDecision: reviewDecision === null || isString(reviewDecision) ? reviewDecision : BAD,
    stack: optionalObject(raw['stack'], readStack),
    stackEntry: optionalObject(raw['stackEntry'], ({ position }) =>
      isFiniteNumber(position) ? { position } : undefined,
    ),
  }
}

function isReadable(fields: object): fields is OptionalFields {
  return !Object.values(fields).includes(BAD)
}

/**
 * Reads one node of the search of the list query.
 * - `'empty'`: a search result that is not a pull request (an empty object).
 * - `undefined`: a node that Kiln cannot read. The caller counts it and leaves it out.
 */
export function readListNode(raw: unknown): ListNode | 'empty' | undefined {
  if (isPlainObject(raw) && Object.keys(raw).length === 0) return 'empty'
  if (!hasRequired(raw)) return undefined
  const fields = readOptional(raw)
  if (!isReadable(fields)) return undefined
  return listNode(raw, fields)
}

function listNode(raw: Required, fields: OptionalFields): ListNode {
  const { author, statusCheckRollup, reviewDecision, stack, stackEntry } = fields
  return {
    id: raw.id,
    number: raw.number,
    title: raw.title,
    body: raw.body,
    url: raw.url,
    isDraft: raw.isDraft,
    state: raw.state,
    updatedAt: raw.updatedAt,
    // `author` and `statusCheckRollup` are null or an object. Kiln reads a missing one as null.
    author: author ?? null,
    repository: { nameWithOwner: raw.repository.nameWithOwner },
    baseRefName: raw.baseRefName,
    headRefName: raw.headRefName,
    headRefOid: raw.headRefOid,
    isCrossRepository: raw.isCrossRepository,
    reviewDecision,
    mergeable: raw.mergeable,
    mergeStateStatus: raw.mergeStateStatus,
    ...(stack === undefined ? {} : { stack }),
    ...(stackEntry === undefined ? {} : { stackEntry }),
    statusCheckRollup: statusCheckRollup ?? null,
  }
}

/** The place in the GitHub stack. Undefined when GitHub sent no stack fields. */
function placeOf({ stack, stackEntry }: ListNode): Pick<PullRequest, 'stack'> {
  if (stack === null || stackEntry === null) return { stack: null }
  if (stack === undefined || stackEntry === undefined) return {}
  return {
    stack: {
      number: stack.number,
      size: stack.size,
      position: stackEntry.position,
      base: stack.baseRefName,
    },
  }
}

/** One node of GitHub as the model of the list, open or not. */
export function toPullRequest(node: ListNode, behindBy: number | null): PullRequest {
  return {
    id: node.id,
    repo: node.repository.nameWithOwner,
    number: node.number,
    title: node.title,
    body: node.body,
    url: node.url,
    author: node.author?.login ?? null,
    isDraft: node.isDraft,
    base: node.baseRefName,
    head: node.headRefName,
    isCrossRepository: node.isCrossRepository,
    // A value that GitHub adds later reads as null, or as UNKNOWN.
    reviewDecision: oneOf(REVIEW_DECISIONS, node.reviewDecision) ?? null,
    checks: oneOf(STATUS_STATES, node.statusCheckRollup?.state) ?? null,
    mergeable: oneOf(MERGEABLE_STATES, node.mergeable) ?? 'UNKNOWN',
    mergeStateStatus: oneOf(MERGE_STATE_STATUSES, node.mergeStateStatus) ?? 'UNKNOWN',
    behindBy,
    updatedAt: node.updatedAt,
    ...placeOf(node),
  }
}

/**
 * The open pull requests of a page of the list query, as the model of the list. `behindBy`
 * comes from the restack query, by node id. A closed pull request is left out.
 */
export function fromListNodes(
  nodes: readonly (ListNode | 'empty')[],
  behindBy: ReadonlyMap<string, number | null>,
): PullRequest[] {
  return nodes
    .filter((node): node is ListNode => node !== 'empty' && node.state === 'OPEN')
    .map(node => toPullRequest(node, behindBy.get(node.id) ?? null))
}
