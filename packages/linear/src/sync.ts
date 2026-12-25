import {
  BiscuitError,
  type Change,
  type Json,
  type MirrorRecord,
  type RecordRef,
  type SyncContext,
  type SyncPage,
  type SyncResource,
} from '@biscuit-ts/core'
import is from '@sindresorhus/is'
import { DOCUMENTS } from './documents.js'
import { gql } from './graphql.js'
import {
  commentRecord,
  cycleRecord,
  issueChanges,
  issueRecord,
  labelRecord,
  projectRecord,
  teamRecord,
  toComment,
  toCycle,
  toIssue,
  toLabel,
  toProject,
  toTeam,
  toUser,
  toWorkflowState,
  userRecord,
  workflowStateRecord,
  type LinearType,
} from './records.js'
import { UNVERIFIED } from './unverified.js'

/** The settings of the connector, in `createBiscuit({ settings: { linear: … } })`. */
export interface LinearSettings {
  /**
   * How far back the first sync of issues and comments goes, in days, by the time of the last
   * change. Default 90. `0` means no limit.
   */
  backfillDays?: number
  /** Records in one page, from 1 to 100. Default 50. Linear limits the complexity of a query. */
  pageSize?: number
  /** `true`: the first sync also reads archived records. Default `false`. */
  includeArchived?: boolean
}

export const DEFAULT_BACKFILL_DAYS = 90
export const DEFAULT_PAGE_SIZE = 50
export const MAX_PAGE_SIZE = 100

/** The state of one pass. The worker stores it as text between the pages. */
interface Cursor {
  /** Only records with `updatedAt` after this time. */
  since?: string
  /** The Relay cursor of the next page. */
  after?: string
  /** The newest `updatedAt` of this pass. It becomes `since` of the next poll. */
  max?: string
  /** `true` in the first sync. */
  backfill?: boolean
}

function readCursor(cursor: string | undefined): Cursor | undefined {
  if (cursor === undefined) return undefined
  try {
    const value: unknown = JSON.parse(cursor)
    if (is.plainObject(value)) {
      return {
        ...(is.string(value['since']) ? { since: value['since'] } : {}),
        ...(is.string(value['after']) ? { after: value['after'] } : {}),
        ...(is.string(value['max']) ? { max: value['max'] } : {}),
        ...(value['backfill'] === true ? { backfill: true } : {}),
      }
    }
  } catch {
    // Falls through to the error.
  }
  throw new BiscuitError('INVALID_INPUT', 'The Linear sync cursor is not valid.')
}

function setting(settings: Readonly<Record<string, Json>>, key: keyof LinearSettings): unknown {
  return settings[key]
}

function pageSize(settings: Readonly<Record<string, Json>>): number {
  const value = setting(settings, 'pageSize')
  if (!is.number(value) || !Number.isFinite(value)) return DEFAULT_PAGE_SIZE
  return Math.min(MAX_PAGE_SIZE, Math.max(1, Math.floor(value)))
}

function backfillStart(settings: Readonly<Record<string, Json>>): string | undefined {
  const value = setting(settings, 'backfillDays')
  const days = is.number(value) && Number.isFinite(value) ? value : DEFAULT_BACKFILL_DAYS
  if (days <= 0) return undefined
  const start = new Date(Date.now() - days * 86_400_000)
  // Linear has nothing from before 1970, and it cannot read a year before 0. `NaN` is no date.
  return start.getTime() > 0 ? start.toISOString() : undefined
}

function later(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return Date.parse(b) > Date.parse(a) ? b : a
}

interface Connection {
  nodes?: unknown
  pageInfo?: { hasNextPage?: unknown; endCursor?: unknown }
}

interface ResourceOptions {
  readonly name: string
  readonly type: LinearType
  /** The list query: its document and its root field. */
  readonly list: { readonly document: string; readonly field: string }
  /** The query of one record by id. */
  readonly get: { readonly document: string; readonly field: string }
  /** `true`: the first sync reads only the last `backfillDays` days. */
  readonly bounded?: boolean
  readonly pollSeconds?: number
  /** More variables of the list query. */
  readonly variables?: Readonly<Record<string, unknown>>
  changes(node: unknown): Change[]
  record(node: unknown): MirrorRecord
}

function firstState(settings: Readonly<Record<string, Json>>, bounded: boolean): Cursor {
  const since = bounded ? backfillStart(settings) : undefined
  return { backfill: true, ...(since ? { since } : {}) }
}

/** The variables that each list query has. */
function listVariables(
  settings: Readonly<Record<string, Json>>,
  { backfill, after, since }: Cursor,
): Readonly<Record<string, unknown>> {
  return {
    first: pageSize(settings),
    orderBy: 'updatedAt',
    // A poll reads archived records too: an archive is a change of a record in the mirror.
    includeArchived: !backfill || setting(settings, 'includeArchived') === true,
    ...(after ? { after } : {}),
    ...(since ? { filter: { updatedAt: { gt: since } } } : {}),
  }
}

/** The newest `updatedAt` of the changes and of the pages before. */
function newest(changes: readonly Change[], before: string | undefined): string | undefined {
  let max = before
  for (const change of changes) {
    if (change.op === 'upsert') max = later(max, change.record.updatedAt)
  }
  return max
}

/** The Relay cursor of the next page, when there is one. */
function nextCursor(page: Connection | undefined): string | undefined {
  const info = page?.pageInfo
  return info?.hasNextPage === true && is.nonEmptyString(info.endCursor)
    ? info.endCursor
    : undefined
}

/**
 * One stream of Linear records. Each pass reads `updatedAt > since`, newest first, page by
 * page. The cursor holds the place, so a pass that stops goes on from the same page.
 */
function resource(options: ResourceOptions): SyncResource {
  return {
    name: options.name,
    types: [options.type],
    ...(options.pollSeconds === undefined ? {} : { pollSeconds: options.pollSeconds }),

    async pull(context: SyncContext, cursor: string | undefined): Promise<SyncPage> {
      const { settings } = context
      const state = readCursor(cursor) ?? firstState(settings, options.bounded === true)
      const page = await gql<Connection>(context, options.list.document, options.list.field, {
        ...options.variables,
        ...listVariables(settings, state),
      })
      const nodes = is.array(page?.nodes) ? page.nodes : []
      const changes = nodes.flatMap(node => options.changes(node))
      const max = newest(changes, state.max)
      const next = nextCursor(page)
      if (next !== undefined && next !== state.after) {
        const more: Cursor = { ...state, after: next, ...(max ? { max } : {}) }
        return { changes, cursor: JSON.stringify(more), done: false }
      }
      // The pass is done. The next poll reads what changed after the newest record of this pass.
      const since = later(state.since, max)
      const poll = JSON.stringify(since ? { since } : {})
      return { changes, cursor: poll, done: true, nextPoll: poll }
    },

    async fetch(context: SyncContext, target: RecordRef): Promise<MirrorRecord | undefined> {
      try {
        const node = await gql(context, options.get.document, options.get.field, { id: target.id })
        return is.plainObject(node) ? options.record(node) : undefined
      } catch (error) {
        // Linear answers a missing record with a GraphQL error: the record is gone.
        if (error instanceof BiscuitError && error.code === 'UPSTREAM' && isNotFound(error)) {
          return undefined
        }
        throw error
      }
    },
  }
}

function isNotFound(error: BiscuitError): boolean {
  const details = error.details
  const errors = is.plainObject(details) && is.array(details['errors']) ? details['errors'] : []
  return errors.some(
    item => is.plainObject(item) && UNVERIFIED.notFoundMessage.test(String(item['message'])),
  )
}

const upsert =
  (record: (node: unknown) => MirrorRecord) =>
  (node: unknown): Change[] => [{ op: 'upsert', record: record(node) }]

const records = {
  team: (node: unknown) => teamRecord(toTeam(node)),
  user: (node: unknown) => userRecord(toUser(node)),
  state: (node: unknown) => workflowStateRecord(toWorkflowState(node)),
  label: (node: unknown) => labelRecord(toLabel(node)),
  cycle: (node: unknown) => cycleRecord(toCycle(node)),
  project: (node: unknown) => projectRecord(toProject(node)),
  issue: (node: unknown) => issueRecord(toIssue(node)),
  comment: (node: unknown) => commentRecord(toComment(node)),
}

/** A webhook does not cover teams and workflow states. They change seldom. */
const SLOW_POLL_SECONDS = 900

/**
 * The streams of the mirror. Order: the small lists first, then projects, issues and comments.
 * Issues and comments read the last `backfillDays` days in the first sync (default 90).
 */
export const sync: readonly SyncResource[] = [
  resource({
    name: 'teams',
    type: 'team',
    list: { document: DOCUMENTS.teams, field: 'teams' },
    get: { document: DOCUMENTS.team, field: 'team' },
    pollSeconds: SLOW_POLL_SECONDS,
    changes: upsert(records.team),
    record: records.team,
  }),
  resource({
    name: 'users',
    type: 'user',
    list: { document: DOCUMENTS.users, field: 'users' },
    get: { document: DOCUMENTS.user, field: 'user' },
    variables: { includeDisabled: true },
    pollSeconds: SLOW_POLL_SECONDS,
    changes: upsert(records.user),
    record: records.user,
  }),
  resource({
    name: 'workflow-states',
    type: 'workflow_state',
    list: { document: DOCUMENTS.workflowStates, field: 'workflowStates' },
    get: { document: DOCUMENTS.workflowState, field: 'workflowState' },
    pollSeconds: SLOW_POLL_SECONDS,
    changes: upsert(records.state),
    record: records.state,
  }),
  resource({
    name: 'labels',
    type: 'issue_label',
    list: { document: DOCUMENTS.issueLabels, field: 'issueLabels' },
    get: { document: DOCUMENTS.issueLabel, field: 'issueLabel' },
    pollSeconds: SLOW_POLL_SECONDS,
    changes: upsert(records.label),
    record: records.label,
  }),
  resource({
    name: 'cycles',
    type: 'cycle',
    list: { document: DOCUMENTS.cycles, field: 'cycles' },
    get: { document: DOCUMENTS.cycle, field: 'cycle' },
    pollSeconds: SLOW_POLL_SECONDS,
    changes: upsert(records.cycle),
    record: records.cycle,
  }),
  resource({
    name: 'projects',
    type: 'project',
    list: { document: DOCUMENTS.projects, field: 'projects' },
    get: { document: DOCUMENTS.project, field: 'project' },
    changes: upsert(records.project),
    record: records.project,
  }),
  resource({
    name: 'issues',
    type: 'issue',
    list: { document: DOCUMENTS.issues, field: 'issues' },
    get: { document: DOCUMENTS.issue, field: 'issue' },
    bounded: true,
    changes: node => issueChanges(toIssue(node)),
    record: records.issue,
  }),
  resource({
    name: 'comments',
    type: 'comment',
    list: { document: DOCUMENTS.comments, field: 'comments' },
    get: { document: DOCUMENTS.comment, field: 'comment' },
    bounded: true,
    changes: upsert(records.comment),
    record: records.comment,
  }),
]
