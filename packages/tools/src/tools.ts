import {
  BiscuitError,
  validateInput,
  type ActionMeta,
  type Biscuit,
  type Caller,
  type Connection,
  type Query,
  type RecordRef,
  type Risk,
  type StoredRecord,
} from '@biscuit-ts/core'
import is from '@sindresorhus/is'
import { createToolNames, type ToolNames } from './names.js'
import {
  contentResult,
  DEFAULT_MAX_RESULT_BYTES,
  errorFields,
  errorResult,
  pendingResult,
  plainResult,
  type ResultOptions,
  type ToolResult,
} from './result.js'
import { clip, compactSchema, objectSchema, type ObjectSchema } from './schema.js'

export interface ToolAnnotations {
  /** The tool changes nothing. */
  readonly readOnly: boolean
  /** The tool can delete data, or its change cannot be undone. */
  readonly destructive: boolean
  /** The tool talks to a service outside Biscuit. */
  readonly openWorld: boolean
}

export interface ToolCallOptions {
  /** Replaces the caller of `createTools` for this call. Host code sets it, never the model. */
  readonly caller?: Caller
  readonly signal?: AbortSignal
  /** The connection to use, for a tool of one action. */
  readonly connectionId?: string
}

export interface BiscuitTool {
  /** Matches `^[a-zA-Z0-9_-]{1,64}$`. */
  readonly name: string
  readonly title: string
  readonly description: string
  readonly inputSchema: ObjectSchema
  readonly risk: Risk
  readonly annotations: ToolAnnotations
  /** The action name, for a tool of one action. */
  readonly action?: string
  /** Never throws. A failure is a result with `isError: true`. */
  execute(input: unknown, callOptions?: ToolCallOptions): Promise<ToolResult>
}

export type CallerSource = Caller | (() => Caller | Promise<Caller>)

export interface CreateToolsOptions {
  /** Who the agent acts for. Required: there is no default caller. */
  readonly caller: CallerSource
  /**
   * The actions that become one tool each: exact names, globs such as `github.issues.*`, or
   * a function. Default: none.
   */
  readonly actions?: readonly string[] | ((meta: ActionMeta) => boolean)
  /** Adds `biscuit_find_actions` and `biscuit_run_action`. Default `true`. */
  readonly discovery?: boolean
  /** Adds the tools that read the mirror and `biscuit_list_connections`. Default `true`. */
  readonly mirror?: boolean
  /** The longest result text, in bytes. Default 100000. `0` turns the limit off. */
  readonly maxResultBytes?: number
  /**
   * Replaces each string under a key that names a credential (`token`, `access_token`,
   * `client_secret`, `password`, …) in the output of a service. Default `true`.
   */
  readonly redactSecrets?: boolean
}

export const META_TOOL_NAMES = [
  'biscuit_find_actions',
  'biscuit_run_action',
  'biscuit_query',
  'biscuit_search',
  'biscuit_get_record',
  'biscuit_links',
  'biscuit_list_connections',
] as const

const MAX_DESCRIPTION = 1024
const RISKS: readonly Risk[] = ['read', 'write', 'destructive', 'public']

/** The annotations of a risk label, for an action of a service. */
export function annotationsOf(risk: Risk): ToolAnnotations {
  return { readOnly: risk === 'read', destructive: risk === 'destructive', openWorld: true }
}

const RISK_NOTE: Record<Exclude<Risk, 'read'>, string> = {
  write: 'Risk: write. It changes data.',
  destructive: 'Risk: destructive. It deletes data, or the change cannot be undone.',
  public: 'Risk: public. Other people see the result.',
}
const WRITE_NOTE = 'The host app can refuse the call or hold it until a person approves it.'

function describe(action: ActionMeta): string {
  const parts = [action.deprecated ? 'Deprecated.' : '', action.description.trim()]
  if (action.risk !== 'read') parts.push(RISK_NOTE[action.risk], WRITE_NOTE)
  return clip(parts.filter(part => part !== '').join(' '), MAX_DESCRIPTION)
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')
  return new RegExp(`^${escaped}$`)
}

function pickDirect(
  all: readonly ActionMeta[],
  filter: CreateToolsOptions['actions'],
): readonly ActionMeta[] {
  if (filter === undefined) return []
  if (is.function(filter)) return all.filter(meta => filter(meta))
  const patterns = filter.map(pattern => ({ pattern, test: globToRegExp(pattern), hits: 0 }))
  const picked = all.filter(meta => {
    let hit = false
    for (const entry of patterns) {
      if (entry.test.test(meta.name)) {
        entry.hits += 1
        hit = true
      }
    }
    return hit
  })
  const unused = patterns.filter(entry => entry.hits === 0).map(entry => entry.pattern)
  if (unused.length > 0) {
    throw new BiscuitError('CONFIG', `No action matches: ${unused.join(', ')}`)
  }
  return picked
}

const REF_PROPERTIES = {
  connector: { type: 'string', description: 'The connector id, for example "github".' },
  type: { type: 'string', description: 'The native type, for example "pull_request".' },
  id: { type: 'string', description: 'The id of the record in the service.' },
} as const

const REF_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['connector', 'type', 'id'],
  properties: REF_PROPERTIES,
} as const

const TYPES_NOTE =
  'Each record has a native type of its service (for example "pull_request" of github, ' +
  '"message" of slack). Some records also map onto a shared type, which is the same for ' +
  'each service: "person", "message", "thread", "work-item", "repo", "event". Set "type" to a ' +
  'native type name. To use a shared type, set "type" to the shared type and "shared" to true.'

const SCHEMAS = {
  biscuit_find_actions: {
    type: 'object',
    additionalProperties: false,
    required: ['query'],
    properties: {
      query: {
        type: 'string',
        description: 'Words to find in the name, the title or the description of an action.',
      },
      connector: { type: 'string', description: 'Limit to one connector, for example "github".' },
      risk: { enum: RISKS, description: 'Limit to one risk label.' },
      limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Default 10.' },
    },
  },
  biscuit_run_action: {
    type: 'object',
    additionalProperties: false,
    required: ['action'],
    properties: {
      action: {
        type: 'string',
        description:
          'The action name from biscuit_find_actions, for example "github.issues.create".',
      },
      input: { type: 'object', description: 'The input of the action. It must match its schema.' },
      connectionId: {
        type: 'string',
        description: 'The connection to use, from biscuit_list_connections. Optional.',
      },
    },
  },
  biscuit_query: {
    type: 'object',
    additionalProperties: false,
    properties: {
      connectors: {
        type: 'array',
        items: { type: 'string' },
        description: 'Limit to these connector ids.',
      },
      type: {
        type: 'string',
        description: 'A native type name. With "shared": true, a shared type name.',
      },
      shared: {
        type: 'boolean',
        description:
          'true: "type" and "where" use the shared record. With no "type": each record that has a shared type.',
      },
      where: {
        type: 'object',
        description:
          'Equality filters. Each key is a dot path in the native data of the record (with "shared": true, in the shared record). Example: {"state": "open"}.',
      },
      search: { type: 'string', description: 'Words for full-text search.' },
      ids: { type: 'array', items: { type: 'string' }, description: 'Only these record ids.' },
      linkedTo: { ...REF_SCHEMA, description: 'Only records with a link to this record.' },
      updatedSince: { type: 'string', description: 'An ISO time. Only records changed since.' },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Default 20.' },
      cursor: { type: 'string', description: 'The cursor of the page before, for the next page.' },
      order: { enum: ['updated-desc', 'updated-asc', 'relevance'] },
    },
  },
  biscuit_search: {
    type: 'object',
    additionalProperties: false,
    required: ['text'],
    properties: {
      text: { type: 'string', minLength: 1, description: 'The words to search for.' },
      connectors: {
        type: 'array',
        items: { type: 'string' },
        description: 'Limit to these connector ids.',
      },
      type: {
        type: 'string',
        description: 'A native type name. With "shared": true, a shared type name.',
      },
      shared: { type: 'boolean', description: 'true: "type" is a shared type.' },
      limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Default 10.' },
    },
  },
  biscuit_get_record: REF_SCHEMA,
  biscuit_links: REF_SCHEMA,
  biscuit_list_connections: { type: 'object', additionalProperties: false, properties: {} },
} as const satisfies Record<(typeof META_TOOL_NAMES)[number], ObjectSchema>

const READ_LOCAL: ToolAnnotations = { readOnly: true, destructive: false, openWorld: false }

function record(stored: StoredRecord): Record<string, unknown> {
  // The tenant is left out: the caller knows it, and the model does not need it.
  const { tenant: _tenant, syncedAt: _syncedAt, deleted: _deleted, ...rest } = stored
  return rest
}

/** The keys that have a value. */
function defined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T
}

const clipped = (text: string | undefined, max: number): string | undefined =>
  text === undefined ? undefined : clip(text, max)

function hit(stored: StoredRecord): Record<string, unknown> {
  return defined({
    connector: stored.connector,
    type: stored.type,
    id: stored.id,
    sharedType: stored.shared?.type,
    title: clipped(stored.title, 200),
    url: stored.url,
    snippet: clipped(stored.text, 300),
    updatedAt: stored.updatedAt,
    score: stored.score,
  })
}

function words(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(word => word !== '')
}

/** The points of one word: 4 for a word of the name, 2 for a part of it, more for the texts. */
function pointsOf(meta: ActionMeta, term: string, nameWords: ReadonlySet<string>): number {
  let points = 0
  if (nameWords.has(term)) points += 4
  else if (meta.name.toLowerCase().includes(term)) points += 2
  if (meta.title.toLowerCase().includes(term)) points += 2
  if (meta.description.toLowerCase().includes(term)) points += 1
  return points
}

/** Ranks actions for a query. An action must hold one word of the query, at least. */
export function rankActions(actions: readonly ActionMeta[], query: string): ActionMeta[] {
  const terms = [...new Set(words(query))]
  if (terms.length === 0) return [...actions]
  const exact = query.trim().toLowerCase()
  const scored = actions.map(meta => {
    const nameWords = new Set(words(meta.name))
    const points = terms.map(term => pointsOf(meta, term, nameWords))
    const bonus = (meta.name.toLowerCase() === exact ? 100 : 0) - (meta.deprecated ? 1 : 0)
    return {
      meta,
      matched: points.filter(value => value > 0).length,
      score: points.reduce((sum, value) => sum + value, bonus),
    }
  })
  return scored
    .filter(({ matched, score }) => matched > 0 || score > 0)
    .sort(
      (a, b) =>
        b.matched - a.matched || b.score - a.score || a.meta.name.localeCompare(b.meta.name, 'en'),
    )
    .map(entry => entry.meta)
}

function asObject(input: unknown): Record<string, unknown> {
  return is.plainObject(input) ? input : {}
}

async function guard(run: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await run()
  } catch (error) {
    return errorResult(error)
  }
}

/** What each tool needs. */
interface ToolContext {
  readonly biscuit: Biscuit
  readonly results: ResultOptions
  readonly names: ToolNames
  /** The actions that have a tool of their own. */
  readonly direct: readonly ActionMeta[]
  callerOf(callOptions?: ToolCallOptions): Promise<Caller>
}

/** The caller of a call: the one that the call names, else the one of `createTools`. */
async function resolveCaller(source: CallerSource): Promise<Caller> {
  const caller = is.function(source) ? await source() : source
  if (!is.plainObject(caller) || !is.nonEmptyString(caller.tenant)) {
    throw new BiscuitError('REFUSED', 'The call has no caller with a tenant.')
  }
  return caller
}

async function runAction(
  context: ToolContext,
  action: string,
  input: unknown,
  callOptions?: ToolCallOptions,
): Promise<ToolResult> {
  const { biscuit, results } = context
  const { connectionId, signal } = callOptions ?? {}
  const caller = await context.callerOf(callOptions)
  const result = await biscuit.run(action, input ?? {}, caller, defined({ connectionId, signal }))
  if (result.status === 'pending') return pendingResult(result.approval)
  return contentResult(result.output, results, {
    fields: { action, ...(result.rateLimit ? { rateLimit: result.rateLimit } : {}) },
    ...(is.array(result.output) ? { list: '' } : {}),
  })
}

/** The tool of one action. */
const actionTool = (context: ToolContext, meta: ActionMeta): BiscuitTool => ({
  name: context.names.toolName(meta.name),
  title: meta.title,
  description: describe(meta),
  inputSchema: objectSchema(meta.input),
  risk: meta.risk,
  annotations: annotationsOf(meta.risk),
  action: meta.name,
  execute: (input, callOptions) => guard(() => runAction(context, meta.name, input, callOptions)),
})

/** A tool of Biscuit itself, which reads local data unless it says something else. */
interface MetaTool {
  readonly name: (typeof META_TOOL_NAMES)[number]
  readonly title: string
  readonly description: string
  readonly risk?: Risk
  readonly annotations?: ToolAnnotations
  run(input: Record<string, unknown>, callOptions?: ToolCallOptions): Promise<ToolResult>
}

function metaTool(tool: MetaTool): BiscuitTool {
  const { name, title, description, risk = 'read', annotations = READ_LOCAL } = tool
  const inputSchema: ObjectSchema = SCHEMAS[name]
  const shape = { name, connector: 'biscuit', title, description, risk, input: inputSchema }
  return {
    name,
    title,
    description,
    inputSchema,
    risk,
    annotations,
    execute: (input, callOptions) =>
      guard(() => {
        validateInput(shape, input ?? {})
        return tool.run(asObject(input), callOptions)
      }),
  }
}

function findActionsTool({ biscuit, results, names, direct }: ToolContext): BiscuitTool {
  const directNames = new Map(direct.map(action => [action.name, names.toolName(action.name)]))
  const found = (action: ActionMeta): Record<string, unknown> => ({
    action: action.name,
    title: action.title,
    description: clip(action.description.trim(), 300),
    risk: action.risk,
    ...(action.deprecated ? { deprecated: true } : {}),
    ...(directNames.has(action.name) ? { tool: directNames.get(action.name) } : {}),
    input: compactSchema(action.input),
  })
  return metaTool({
    name: 'biscuit_find_actions',
    title: 'Find actions',
    description:
      'Finds actions of the connected services (GitHub, Slack and others) by words. ' +
      'Returns the name, the description, the risk label and a short input schema of each. ' +
      'Run a result with biscuit_run_action.',
    async run(input) {
      const connector = input['connector'] as string | undefined
      const risk = input['risk'] as Risk | undefined
      const limit = (input['limit'] as number | undefined) ?? 10
      const ranked = rankActions(
        biscuit.actions(defined({ connector, risk })),
        String(input['query']),
      )
      return plainResult(
        { total: ranked.length, actions: ranked.slice(0, limit).map(found) },
        { ...results, hint: 'Use a smaller limit or more exact words.' },
      )
    },
  })
}

function runActionTool(context: ToolContext): BiscuitTool {
  return metaTool({
    name: 'biscuit_run_action',
    title: 'Run an action',
    description:
      'Runs one action by its name, with an input that matches its schema. Find the name and ' +
      'the schema with biscuit_find_actions. ' +
      WRITE_NOTE +
      ' A result with the status "pending_approval" means that nothing ran: do not try again.',
    risk: 'destructive',
    annotations: { readOnly: false, destructive: true, openWorld: true },
    async run(input, callOptions) {
      const given = String(input['action'])
      const action = context.names.actionName(given) ?? given
      const connectionId =
        (input['connectionId'] as string | undefined) ?? callOptions?.connectionId
      return runAction(context, action, input['input'], { ...callOptions, connectionId })
    },
  })
}

const QUERY_HINT = 'Use a smaller limit or a narrower query.'

function queryTool({ biscuit, results, callerOf }: ToolContext): BiscuitTool {
  return metaTool({
    name: 'biscuit_query',
    title: 'Query the mirror',
    description:
      'Lists and filters the records that Biscuit mirrors from the connected services. ' +
      TYPES_NOTE +
      ' The result holds the full records and a cursor when there is a next page.',
    async run(input, callOptions) {
      const caller = await callerOf(callOptions)
      const query = { limit: 20, ...input } as Query
      const { records, cursor } = await biscuit.query(query, caller)
      return contentResult(
        defined({ records: records.map(record), cursor }),
        { ...results, hint: QUERY_HINT },
        { list: 'records' },
      )
    },
  })
}

/** The query of a search. The schema of the tool checked each value. */
function searchQuery(input: Record<string, unknown>): Query {
  const { text, limit, connectors, type, shared } = input as {
    text: string
    limit?: number
    connectors?: string[]
    type?: string
    shared?: boolean
  }
  return {
    search: String(text),
    order: 'relevance',
    limit: limit ?? 10,
    ...defined({ connectors, type }),
    ...(shared === true ? { shared: true } : {}),
  }
}

function searchTool({ biscuit, results, callerOf }: ToolContext): BiscuitTool {
  return metaTool({
    name: 'biscuit_search',
    title: 'Search the mirror',
    description:
      'Searches the mirrored records of each connected service by text, ranked. ' +
      'Returns the reference, the title, the URL and a short part of the text of each hit. ' +
      'Read a full record with biscuit_get_record. ' +
      TYPES_NOTE,
    async run(input, callOptions) {
      const caller = await callerOf(callOptions)
      const page = await biscuit.query(searchQuery(input), caller)
      return contentResult(
        { hits: page.records.map(hit) },
        { ...results, hint: QUERY_HINT },
        { list: 'hits' },
      )
    },
  })
}

function getRecordTool({ biscuit, results, callerOf }: ToolContext): BiscuitTool {
  return metaTool({
    name: 'biscuit_get_record',
    title: 'Get a record',
    description: 'Reads one mirrored record by its connector, native type and id.',
    async run(input, callOptions) {
      const caller = await callerOf(callOptions)
      const stored = await biscuit.get(input as unknown as RecordRef, caller)
      if (stored === undefined) {
        return errorFields('NOT_FOUND', 'No such record, or the caller cannot see it.')
      }
      const hint = 'The record is too long to show in full.'
      return contentResult(record(stored), { ...results, hint })
    },
  })
}

function linksTool({ biscuit, results, callerOf }: ToolContext): BiscuitTool {
  return metaTool({
    name: 'biscuit_links',
    title: 'Get the links of a record',
    description:
      'Lists the links between one mirrored record and other records, in each service. ' +
      'A link has a relation such as "mentions" or "same-person".',
    async run(input, callOptions) {
      const caller = await callerOf(callOptions)
      const links = await biscuit.links(input as unknown as RecordRef, caller)
      return contentResult({ links }, results, { list: 'links' })
    },
  })
}

/** `true` for a connection that the caller can use: an install, or a grant of the caller. */
function isUsable(connection: Connection, { userId }: Caller): boolean {
  if (connection.status === 'removed') return false
  return connection.kind === 'install' || (userId !== undefined && connection.userId === userId)
}

function listConnectionsTool({ biscuit, results, callerOf }: ToolContext): BiscuitTool {
  // Only these fields. The scopes, the meta and each credential stay in the server.
  const shown = (connection: Connection): Record<string, unknown> => ({
    id: connection.id,
    connector: connection.connector,
    kind: connection.kind,
    accountLabel: connection.accountLabel ?? connection.account,
    status: connection.status,
  })
  return metaTool({
    name: 'biscuit_list_connections',
    title: 'List connections',
    description:
      'Lists the connections that the caller can use: the id, the connector, the kind ' +
      '("user": the grant of the caller; "install": a bot or an app install), the account ' +
      'label and the status.',
    async run(_input, callOptions) {
      const caller = await callerOf(callOptions)
      const all = await biscuit.connections.list(caller)
      const connections = all.filter(connection => isUsable(connection, caller)).map(shown)
      return contentResult({ connections }, results, { list: 'connections' })
    },
  })
}

const DISCOVERY_TOOLS = [findActionsTool, runActionTool]
const MIRROR_TOOLS = [queryTool, searchTool, getRecordTool, linksTool, listConnectionsTool]

/**
 * Turns the actions and the mirror of a `Biscuit` into tools for an agent.
 * Each tool runs through `biscuit.run`, `biscuit.query`, `biscuit.get` or `biscuit.links`,
 * so the policy of the host app decides each call. No tool approves an approval, reads
 * credentials or takes a tenant as input.
 */
export function createTools(biscuit: Biscuit, options: CreateToolsOptions): BiscuitTool[] {
  // A JavaScript caller can leave it out: fail at the start, not at the first call.
  if ((options as Partial<CreateToolsOptions> | undefined)?.caller === undefined) {
    throw new BiscuitError('CONFIG', 'createTools needs a caller. There is no default caller.')
  }
  const results: ResultOptions = {
    maxResultBytes: options.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES,
    redact: options.redactSecrets ?? true,
  }
  const all = biscuit.actions()
  const names = createToolNames(
    all.map(meta => meta.name),
    { reserved: META_TOOL_NAMES },
  )
  const direct = pickDirect(all, options.actions)
  const callerOf = (callOptions?: ToolCallOptions): Promise<Caller> =>
    resolveCaller(callOptions?.caller ?? options.caller)
  const context: ToolContext = { biscuit, results, names, direct, callerOf }
  const makers = [
    ...((options.discovery ?? true) ? DISCOVERY_TOOLS : []),
    ...((options.mirror ?? true) ? MIRROR_TOOLS : []),
  ]
  return [...direct.map(meta => actionTool(context, meta)), ...makers.map(make => make(context))]
}

/** The names of the tools, with the way back to the action names. */
export function toolNamesOf(biscuit: Biscuit): ToolNames {
  return createToolNames(
    biscuit.actions().map(action => action.name),
    { reserved: META_TOOL_NAMES },
  )
}
