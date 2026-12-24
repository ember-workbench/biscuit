import is from '@sindresorhus/is'
import type { Change, Json, MirrorRecord, NativeType, RecordRef, WorkItem } from '@biscuit-ts/core'

// The native records of the mirror. Linear sends two shapes of each object: the GraphQL shape
// (`team { id }`, `labels { nodes }`) and the webhook shape (`teamId`, `labels: []`). Each
// `to…` function here reads both and returns one stable shape. So a record is the same
// whether a poll or a webhook wrote it.

export const CONNECTOR = 'linear'

/** The `scope` of a record that each member of the workspace can see. */
export const WORKSPACE_SCOPE = 'workspace'

export interface LinearUserRef {
  id: string
  name?: string
  email?: string
  avatarUrl?: string
  url?: string
}
export interface LinearTeamRef {
  id: string
  key?: string
  name?: string
}
export interface LinearStateRef {
  id: string
  name?: string
  /** `triage`, `backlog`, `unstarted`, `started`, `completed` or `canceled`. */
  type?: string
  color?: string
}
export interface LinearLabelRef {
  id: string
  name: string
  color?: string
}

export interface LinearIssue {
  /** The UUID. The record id is `identifier`. */
  id: string
  /** For example `ENG-42`. */
  identifier: string
  number?: number
  title: string
  description?: string
  url?: string
  priority?: number
  priorityLabel?: string
  estimate?: number
  dueDate?: string
  createdAt?: string
  updatedAt?: string
  archivedAt?: string
  startedAt?: string
  completedAt?: string
  canceledAt?: string
  trashed: boolean
  previousIdentifiers: string[]
  state: LinearStateRef
  team: LinearTeamRef
  assignee?: LinearUserRef
  creator?: LinearUserRef
  parentId?: string
  project?: { id: string; name?: string; url?: string }
  cycle?: { id: string; number?: number; name?: string; startsAt?: string; endsAt?: string }
  labels: LinearLabelRef[]
}

export interface LinearComment {
  id: string
  body: string
  url?: string
  createdAt?: string
  updatedAt?: string
  editedAt?: string
  archivedAt?: string
  resolvedAt?: string
  parentId?: string
  user?: LinearUserRef
  /** Set for a comment on an issue. A comment on a project update or a document has none. */
  issue?: { id: string; identifier?: string; title?: string; url?: string; team?: LinearTeamRef }
  projectId?: string
  projectUpdateId?: string
  initiativeUpdateId?: string
  documentContentId?: string
}

export interface LinearProject {
  id: string
  name: string
  description?: string
  content?: string
  url?: string
  slugId?: string
  priority?: number
  health?: string
  startDate?: string
  targetDate?: string
  createdAt?: string
  updatedAt?: string
  archivedAt?: string
  startedAt?: string
  completedAt?: string
  canceledAt?: string
  trashed: boolean
  /** `type` is `backlog`, `planned`, `started`, `paused`, `completed` or `canceled`. */
  status?: LinearStateRef
  lead?: LinearUserRef
  teamIds: string[]
}

export interface LinearTeam {
  id: string
  key: string
  name: string
  displayName?: string
  description?: string
  color?: string
  icon?: string
  /** The `TeamVisibility` value of the schema. */
  visibility?: string
  timezone?: string
  createdAt?: string
  updatedAt?: string
  archivedAt?: string
  parentId?: string
}

export interface LinearUser {
  id: string
  name: string
  displayName?: string
  email?: string
  avatarUrl?: string
  url?: string
  description?: string
  timezone?: string
  active?: boolean
  admin?: boolean
  guest?: boolean
  app?: boolean
  owner?: boolean
  createdAt?: string
  updatedAt?: string
  archivedAt?: string
}

export interface LinearCycle {
  id: string
  number?: number
  name?: string
  description?: string
  startsAt?: string
  endsAt?: string
  completedAt?: string
  createdAt?: string
  updatedAt?: string
  archivedAt?: string
  teamId?: string
}

export interface LinearLabel {
  id: string
  name: string
  color?: string
  description?: string
  isGroup?: boolean
  parentId?: string
  /** No team: a label of the workspace. */
  teamId?: string
  createdAt?: string
  updatedAt?: string
  archivedAt?: string
}

export interface LinearWorkflowState {
  id: string
  name: string
  type?: string
  color?: string
  description?: string
  position?: number
  teamId?: string
  createdAt?: string
  updatedAt?: string
  archivedAt?: string
}

/** The native types of the mirror. */
export const types: readonly NativeType[] = [
  { name: 'issue', title: 'Issue', shared: 'work-item' },
  { name: 'comment', title: 'Comment', shared: 'message' },
  { name: 'project', title: 'Project', shared: 'work-item' },
  { name: 'team', title: 'Team' },
  { name: 'user', title: 'User', shared: 'person' },
  { name: 'cycle', title: 'Cycle' },
  { name: 'issue_label', title: 'Issue label' },
  { name: 'workflow_state', title: 'Workflow state' },
]

export type LinearType =
  'issue' | 'comment' | 'project' | 'team' | 'user' | 'cycle' | 'issue_label' | 'workflow_state'

// ───────────────────────────── Readers ─────────────────────────────

type Raw = Readonly<Record<string, unknown>>

function object(value: unknown): Raw | undefined {
  return is.plainObject(value) ? value : undefined
}
function text(value: unknown): string | undefined {
  return is.string(value) && value !== '' ? value : undefined
}
function number(value: unknown): number | undefined {
  return is.number(value) && Number.isFinite(value) ? value : undefined
}
function boolean(value: unknown): boolean | undefined {
  return is.boolean(value) ? value : undefined
}
/** A list, or the `nodes` of a GraphQL connection. */
function list(value: unknown): unknown[] {
  if (is.array(value)) return value
  const nodes = object(value)?.['nodes']
  return is.array(nodes) ? nodes : []
}
function strings(value: unknown): string[] {
  return list(value).filter((item): item is string => is.string(item))
}
/** Drops each `undefined` value, so the result is JSON. */
function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T
}
function fail(type: string): never {
  throw new TypeError(`Linear ${type}: the object has no id.`)
}

/** The id of a linked object: `team { id }` of GraphQL, or `teamId` of a webhook. */
function linkedId(raw: Raw, name: string): string | undefined {
  return text(object(raw[name])?.['id']) ?? text(raw[`${name}Id`])
}

function userRef(value: unknown, id?: unknown): LinearUserRef | undefined {
  const raw = object(value)
  const userId = text(raw?.['id']) ?? text(id)
  if (!userId) return undefined
  return compact({
    id: userId,
    name: text(raw?.['name']),
    email: text(raw?.['email']),
    avatarUrl: text(raw?.['avatarUrl']),
    url: text(raw?.['url']),
  })
}
function teamRef(value: unknown, id?: unknown): LinearTeamRef | undefined {
  const raw = object(value)
  const teamId = text(raw?.['id']) ?? text(id)
  if (!teamId) return undefined
  return compact({ id: teamId, key: text(raw?.['key']), name: text(raw?.['name']) })
}
function stateRef(value: unknown, id?: unknown): LinearStateRef | undefined {
  const raw = object(value)
  const stateId = text(raw?.['id']) ?? text(id)
  if (!stateId) return undefined
  return compact({
    id: stateId,
    name: text(raw?.['name']),
    type: text(raw?.['type']),
    color: text(raw?.['color']),
  })
}
const times = <K extends string>(raw: Raw, ...keys: K[]): { [P in K]?: string } =>
  Object.fromEntries(keys.map(key => [key, text(raw[key])])) as { [P in K]?: string }

function projectRef(raw: Raw): LinearIssue['project'] {
  const id = linkedId(raw, 'project')
  if (!id) return undefined
  const project = object(raw['project'])
  return compact({ id, name: text(project?.['name']), url: text(project?.['url']) })
}
function cycleRef(raw: Raw): LinearIssue['cycle'] {
  const id = linkedId(raw, 'cycle')
  if (!id) return undefined
  const cycle = object(raw['cycle'])
  return compact({
    id,
    number: number(cycle?.['number']),
    name: text(cycle?.['name']),
    startsAt: text(cycle?.['startsAt']),
    endsAt: text(cycle?.['endsAt']),
  })
}
/** The label, or nothing for one with no id or no name. */
function labelRefs(value: unknown): LinearLabelRef[] {
  const label = object(value)
  const id = text(label?.['id'])
  const name = text(label?.['name'])
  return id && name ? [compact({ id, name, color: text(label?.['color']) })] : []
}
/** The issue of a comment. */
function issueRef(raw: Raw): LinearComment['issue'] {
  const id = linkedId(raw, 'issue')
  if (!id) return undefined
  const issue = object(raw['issue'])
  return compact({
    id,
    identifier: text(issue?.['identifier']),
    title: text(issue?.['title']),
    url: text(issue?.['url']),
    team: teamRef(issue?.['team'], issue?.['teamId']),
  })
}

/** Reads an issue of the GraphQL API or of a webhook. */
export function toIssue(value: unknown): LinearIssue {
  const raw = object(value) ?? {}
  const id = text(raw['id']) ?? fail('issue')
  const identifier = text(raw['identifier']) ?? fail('issue')
  return compact({
    id,
    identifier,
    number: number(raw['number']),
    title: text(raw['title']) ?? '',
    description: text(raw['description']),
    url: text(raw['url']),
    priority: number(raw['priority']),
    priorityLabel: text(raw['priorityLabel']),
    estimate: number(raw['estimate']),
    dueDate: text(raw['dueDate']),
    ...times(raw, 'createdAt', 'updatedAt', 'archivedAt', 'startedAt', 'completedAt', 'canceledAt'),
    trashed: boolean(raw['trashed']) ?? false,
    previousIdentifiers: strings(raw['previousIdentifiers']),
    state: stateRef(raw['state'], raw['stateId']) ?? { id: '' },
    team: teamRef(raw['team'], raw['teamId']) ?? { id: '' },
    assignee: userRef(raw['assignee'], raw['assigneeId']),
    creator: userRef(raw['creator'], raw['creatorId']),
    parentId: linkedId(raw, 'parent'),
    project: projectRef(raw),
    cycle: cycleRef(raw),
    labels: list(raw['labels']).flatMap(labelRefs),
  })
}

/** Reads a comment. `url` is the URL of the webhook envelope: a webhook comment has none. */
export function toComment(value: unknown, url?: string): LinearComment {
  const raw = object(value) ?? {}
  return compact({
    id: text(raw['id']) ?? fail('comment'),
    body: text(raw['body']) ?? '',
    url: text(raw['url']) ?? text(url),
    ...times(raw, 'createdAt', 'updatedAt', 'editedAt', 'archivedAt', 'resolvedAt'),
    parentId: linkedId(raw, 'parent'),
    user: userRef(raw['user'], raw['userId']),
    issue: issueRef(raw),
    projectId: text(raw['projectId']),
    projectUpdateId: text(raw['projectUpdateId']),
    initiativeUpdateId: text(raw['initiativeUpdateId']),
    documentContentId: text(raw['documentContentId']),
  })
}

export function toProject(value: unknown): LinearProject {
  const raw = object(value) ?? {}
  const teams = list(raw['teams']).flatMap(team => text(object(team)?.['id']) ?? [])
  return compact({
    id: text(raw['id']) ?? fail('project'),
    name: text(raw['name']) ?? '',
    description: text(raw['description']),
    content: text(raw['content']),
    url: text(raw['url']),
    slugId: text(raw['slugId']),
    priority: number(raw['priority']),
    health: text(raw['health']),
    startDate: text(raw['startDate']),
    targetDate: text(raw['targetDate']),
    ...times(raw, 'createdAt', 'updatedAt', 'archivedAt', 'startedAt', 'completedAt', 'canceledAt'),
    trashed: boolean(raw['trashed']) ?? false,
    status: stateRef(raw['status'], raw['statusId']),
    lead: userRef(raw['lead'], raw['leadId']),
    teamIds: [...new Set([...teams, ...strings(raw['teamIds'])])].sort(),
  })
}

export function toTeam(value: unknown): LinearTeam {
  const raw = object(value) ?? {}
  return compact({
    id: text(raw['id']) ?? fail('team'),
    key: text(raw['key']) ?? '',
    name: text(raw['name']) ?? '',
    displayName: text(raw['displayName']),
    description: text(raw['description']),
    color: text(raw['color']),
    icon: text(raw['icon']),
    visibility: text(raw['visibility']),
    timezone: text(raw['timezone']),
    ...times(raw, 'createdAt', 'updatedAt', 'archivedAt'),
    parentId: linkedId(raw, 'parent'),
  })
}

export function toUser(value: unknown): LinearUser {
  const raw = object(value) ?? {}
  return compact({
    id: text(raw['id']) ?? fail('user'),
    name: text(raw['name']) ?? '',
    displayName: text(raw['displayName']),
    email: text(raw['email']),
    avatarUrl: text(raw['avatarUrl']),
    url: text(raw['url']),
    description: text(raw['description']),
    timezone: text(raw['timezone']),
    active: boolean(raw['active']),
    admin: boolean(raw['admin']),
    guest: boolean(raw['guest']),
    app: boolean(raw['app']),
    owner: boolean(raw['owner']),
    ...times(raw, 'createdAt', 'updatedAt', 'archivedAt'),
  })
}

export function toCycle(value: unknown): LinearCycle {
  const raw = object(value) ?? {}
  return compact({
    id: text(raw['id']) ?? fail('cycle'),
    number: number(raw['number']),
    name: text(raw['name']),
    description: text(raw['description']),
    ...times(raw, 'startsAt', 'endsAt', 'completedAt', 'createdAt', 'updatedAt', 'archivedAt'),
    teamId: linkedId(raw, 'team'),
  })
}

export function toLabel(value: unknown): LinearLabel {
  const raw = object(value) ?? {}
  return compact({
    id: text(raw['id']) ?? fail('label'),
    name: text(raw['name']) ?? '',
    color: text(raw['color']),
    description: text(raw['description']),
    isGroup: boolean(raw['isGroup']),
    parentId: linkedId(raw, 'parent'),
    teamId: linkedId(raw, 'team'),
    ...times(raw, 'createdAt', 'updatedAt', 'archivedAt'),
  })
}

export function toWorkflowState(value: unknown): LinearWorkflowState {
  const raw = object(value) ?? {}
  return compact({
    id: text(raw['id']) ?? fail('workflow state'),
    name: text(raw['name']) ?? '',
    type: text(raw['type']),
    color: text(raw['color']),
    description: text(raw['description']),
    position: number(raw['position']),
    teamId: linkedId(raw, 'team'),
    ...times(raw, 'createdAt', 'updatedAt', 'archivedAt'),
  })
}

// ───────────────────────────── Records ─────────────────────────────

export function ref(type: LinearType, id: string): RecordRef {
  return { connector: CONNECTOR, type, id }
}

function record(
  type: LinearType,
  id: string,
  data: object,
  rest: Omit<MirrorRecord, 'connector' | 'type' | 'id' | 'data'>,
): MirrorRecord {
  return compact({ connector: CONNECTOR, type, id, data: data as Json, ...rest })
}

/**
 * The shared state of an issue, from the `type` of its workflow state:
 * `started` → in-progress, `completed` → done, `canceled` (and `duplicate`) → cancelled,
 * each other type (`triage`, `backlog`, `unstarted`) → open.
 */
export function issueState(type: string | undefined): WorkItem['state'] {
  if (type === 'started') return 'in-progress'
  if (type === 'completed') return 'done'
  if (type === 'canceled' || type === 'cancelled' || type === 'duplicate') return 'cancelled'
  return 'open'
}

/** The shared state of a project, from the `type` of its status. `paused` and `planned` are open. */
export function projectState(type: string | undefined): WorkItem['state'] {
  return issueState(type)
}

/**
 * The record of an issue. **The record id is the identifier (`ENG-42`), not the UUID.**
 * A URL in some text holds the identifier, so the link pass can point at the record.
 * `data.id` holds the UUID. `scope` is the team id.
 */
export function issueRecord(issue: LinearIssue): MirrorRecord {
  const assignees = issue.assignee ? [ref('user', issue.assignee.id)] : undefined
  const closedAt = issue.completedAt ?? issue.canceledAt
  return record('issue', issue.identifier, issue, {
    title: issue.title,
    text: [`${issue.identifier} ${issue.title}`, issue.description].filter(Boolean).join('\n\n'),
    url: issue.url,
    updatedAt: issue.updatedAt,
    scope: issue.team.id || undefined,
    deleted: issue.trashed ? true : undefined,
    shared: compact({
      type: 'work-item' as const,
      kind: 'issue',
      title: issue.title,
      body: issue.description,
      key: issue.identifier,
      state: issueState(issue.state.type),
      stateLabel: issue.state.name,
      author: issue.creator ? ref('user', issue.creator.id) : undefined,
      assignees,
      labels: issue.labels.map(label => label.name),
      createdAt: issue.createdAt,
      closedAt,
    }),
  })
}

/**
 * The changes of one issue: the upsert, and a delete for each earlier identifier.
 * An issue gets a new identifier when it moves to another team.
 */
export function issueChanges(issue: LinearIssue): Change[] {
  return [
    { op: 'upsert', record: issueRecord(issue) },
    ...issue.previousIdentifiers
      .filter(identifier => identifier !== issue.identifier)
      .map((identifier): Change => ({ op: 'delete', ref: ref('issue', identifier) })),
  ]
}

/** The record of a comment. The thread is the issue. `scope` is the team of the issue. */
export function commentRecord(comment: LinearComment): MirrorRecord {
  const issue = comment.issue
  const thread = issue?.identifier ? ref('issue', issue.identifier) : undefined
  return record('comment', comment.id, comment, {
    title: issue?.identifier ? `Comment on ${issue.identifier}` : 'Comment',
    text: comment.body,
    url: comment.url,
    updatedAt: comment.updatedAt,
    scope: issue?.team?.id,
    shared: compact({
      type: 'message' as const,
      body: comment.body,
      author: comment.user ? ref('user', comment.user.id) : undefined,
      thread,
      sentAt: comment.createdAt,
    }),
  })
}

/**
 * The scope of a project. A project of one team has the scope of the team. A project of two
 * or more teams has the ids in order with a comma: no single team decides who can see it.
 */
export function projectScope(project: LinearProject): string | undefined {
  return project.teamIds.length === 0 ? undefined : project.teamIds.join(',')
}

/** The record of a project: a work item of kind `project`. */
export function projectRecord(project: LinearProject): MirrorRecord {
  const body = project.content ?? project.description
  return record('project', project.id, project, {
    title: project.name,
    text: [project.name, project.description, project.content].filter(Boolean).join('\n\n'),
    url: project.url,
    updatedAt: project.updatedAt,
    scope: projectScope(project),
    deleted: project.trashed ? true : undefined,
    shared: compact({
      type: 'work-item' as const,
      kind: 'project',
      title: project.name,
      body,
      state: projectState(project.status?.type),
      stateLabel: project.status?.name,
      assignees: project.lead ? [ref('user', project.lead.id)] : undefined,
      createdAt: project.createdAt,
      closedAt: project.completedAt ?? project.canceledAt,
    }),
  })
}

export function teamRecord(team: LinearTeam): MirrorRecord {
  return record('team', team.id, team, {
    title: team.name,
    text: [`${team.key} ${team.name}`, team.description].filter(Boolean).join('\n\n'),
    updatedAt: team.updatedAt,
    scope: team.id,
  })
}

/** The record of a user: a person. Each member of the workspace can see it. */
export function userRecord(user: LinearUser): MirrorRecord {
  return record('user', user.id, user, {
    title: user.name,
    text: [user.name, user.displayName, user.description].filter(Boolean).join('\n'),
    url: user.url,
    updatedAt: user.updatedAt,
    scope: WORKSPACE_SCOPE,
    shared: compact({
      type: 'person' as const,
      name: user.name,
      handle: user.displayName,
      email: user.email,
      avatarUrl: user.avatarUrl,
      bot: user.app,
    }),
  })
}

export function cycleRecord(cycle: LinearCycle): MirrorRecord {
  const title = cycle.name ?? (cycle.number === undefined ? 'Cycle' : `Cycle ${cycle.number}`)
  return record('cycle', cycle.id, cycle, {
    title,
    text: [title, cycle.description].filter(Boolean).join('\n\n'),
    updatedAt: cycle.updatedAt,
    scope: cycle.teamId,
  })
}

export function labelRecord(label: LinearLabel): MirrorRecord {
  return record('issue_label', label.id, label, {
    title: label.name,
    text: [label.name, label.description].filter(Boolean).join('\n\n'),
    updatedAt: label.updatedAt,
    scope: label.teamId ?? WORKSPACE_SCOPE,
  })
}

export function workflowStateRecord(state: LinearWorkflowState): MirrorRecord {
  return record('workflow_state', state.id, state, {
    title: state.name,
    text: [state.name, state.description].filter(Boolean).join('\n\n'),
    updatedAt: state.updatedAt,
    scope: state.teamId,
  })
}
