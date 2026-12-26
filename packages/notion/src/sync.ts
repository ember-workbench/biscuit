// The sync of the Notion mirror.
//
// - `pages`: `POST /search` for pages, newest edit first. For each changed page it reads the
//   text of its blocks (bounded) and its comments.
// - `data_sources`: `POST /search` for data sources, and the database of each one.
// - `users`: `GET /users`.
//
// Search has no `since` filter. So an incremental poll reads the newest edits first and stops
// at the first result that is older than the last edit time it saw.

import {
  BiscuitError,
  isBiscuitError,
  type Change,
  type HttpClient,
  type Json,
  type MirrorRecord,
  type RecordRef,
  type SyncContext,
  type SyncPage,
  type SyncResource,
} from '@biscuit-ts/core'
import { isBoolean, isNonEmptyString, isNumber, isPlainObject, isString } from '@sindresorhus/is'
import { DEFAULTS } from './constants.js'
import { notionHttp } from './http.js'
import { dashed } from './ids.js'
import { isoAt } from './time.js'
import {
  blockText,
  commentPageId,
  commentRecord,
  databaseRecord,
  dataSourceRecord,
  discussionRecord,
  pageRecord,
  ref,
  scopeOf,
  taskRecord,
  userRecord,
  type NotionBlock,
  type NotionComment,
  type NotionDatabase,
  type NotionDataSource,
  type NotionPage,
  type NotionUser,
} from './records.js'

interface List<T> {
  readonly results?: readonly T[]
  readonly next_cursor?: string | null
  readonly has_more?: boolean
}

/** The stored cursor of a search resource, as JSON text. */
interface SearchState {
  /** `start_cursor` of the next search request of this pass. */
  readonly c?: string
  /** The newest edit time of the last finished pass. A poll stops at an older result. */
  readonly since?: string
  /** The newest edit time that this pass saw. */
  readonly top?: string
  /** The backfill stops at a result that is older than this time. */
  readonly floor?: string
  /** `true`: the integration cannot read comments. The pass does not try again. */
  readonly nc?: boolean
}

export interface SyncOptions {
  /** The clock, for the backfill limit. Default: `Date`. */
  readonly now?: () => Date
}

interface Limits {
  readonly pageSize: number
  readonly backfillDays: number
  readonly maxBlockDepth: number
  readonly maxBlockRequests: number
  readonly maxTextLength: number
  readonly comments: boolean
}

function numberSetting(
  settings: Readonly<Record<string, Json>>,
  key: string,
  fallback: number,
): number {
  const value = settings[key]
  return isNumber(value) && Number.isFinite(value) && value >= 0 ? value : fallback
}

function limitsOf(settings: Readonly<Record<string, Json>>): Limits {
  const comments = settings['syncComments']
  return {
    pageSize: Math.min(
      100,
      Math.max(1, Math.floor(numberSetting(settings, 'syncPageSize', DEFAULTS.syncPageSize))),
    ),
    backfillDays: numberSetting(settings, 'backfillDays', DEFAULTS.backfillDays),
    maxBlockDepth: numberSetting(settings, 'maxBlockDepth', DEFAULTS.maxBlockDepth),
    maxBlockRequests: numberSetting(settings, 'maxBlockRequests', DEFAULTS.maxBlockRequests),
    maxTextLength: numberSetting(settings, 'maxTextLength', DEFAULTS.maxTextLength),
    comments: isBoolean(comments) ? comments : true,
  }
}

function parseState<T extends object>(cursor: string | undefined): T {
  if (cursor === undefined || cursor === '') return {} as T
  try {
    const value: unknown = JSON.parse(cursor)
    if (isPlainObject(value)) return value as T
  } catch {
    // Falls through.
  }
  throw new BiscuitError('INVALID_INPUT', 'The Notion sync cursor is not valid.')
}

/** `true` for a response that says the integration cannot see or do this: 403 or 404. */
function noAccess(error: unknown): boolean {
  return isBiscuitError(error, 'UPSTREAM') && (error.status === 403 || error.status === 404)
}

const id = (value: string): string => encodeURIComponent(value)

/** The part of a request with the abort signal, when there is one. */
const withSignal = (signal: AbortSignal | undefined): { signal?: AbortSignal } =>
  signal ? { signal } : {}

/** The cursor of the next page of a list. `undefined`: this page is the last one. */
function nextOf<T>(list: List<T> | undefined): string | undefined {
  const next = list?.next_cursor
  return list?.has_more === true && isNonEmptyString(next) ? next : undefined
}

/** The results of a list. An answer with no list has none. */
const resultsOf = <T>(list: List<T> | undefined): T[] => [...(list?.results ?? [])]

/** The query of one page of a list. */
const pageQuery = (cursor: string | undefined): { page_size: number; start_cursor?: string } => ({
  page_size: 100,
  ...(cursor ? { start_cursor: cursor } : {}),
})

// ───────────────────────────── Page content ─────────────────────────────

async function childBlocks(
  http: HttpClient,
  blockId: string,
  cursor: string | undefined,
  signal: AbortSignal | undefined,
): Promise<List<NotionBlock> | undefined> {
  const response = await http.request<List<NotionBlock> | undefined>({
    url: `/blocks/${id(blockId)}/children`,
    query: pageQuery(cursor),
    ...withSignal(signal),
  })
  return response.data
}

const isBlock = (block: NotionBlock): boolean => isPlainObject(block) && isString(block.type)

/** `true` for a block with blocks in it. A child page or a child database is its own record. */
const isOpen = (block: NotionBlock): boolean =>
  block.has_children === true && !block.type.startsWith('child_')

/**
 * The plain text of the blocks of a page. It reads `GET /blocks/{id}/children`, down to
 * `maxBlockDepth` levels. It stops at `maxBlockRequests` requests or `maxTextLength`
 * characters. A child page or a child database is not opened: it is its own record.
 */
export async function readContent(
  http: HttpClient,
  pageId: string,
  limits: Pick<Limits, 'maxBlockDepth' | 'maxBlockRequests' | 'maxTextLength'>,
  signal?: AbortSignal,
): Promise<string> {
  const lines: string[] = []
  let length = 0
  let requests = 0
  const full = (): boolean => length >= limits.maxTextLength || requests >= limits.maxBlockRequests

  const add = (text: string): void => {
    if (text === '') return
    lines.push(text)
    length += text.length + 1
  }

  const read = async (blockId: string, depth: number): Promise<void> => {
    let cursor: string | undefined
    do {
      if (full()) return
      requests += 1
      const list = await childBlocks(http, blockId, cursor, signal)
      for (const block of resultsOf(list).filter(isBlock)) {
        add(blockText(block))
        if (isOpen(block) && depth + 1 < limits.maxBlockDepth) await read(block.id, depth + 1)
        if (full()) return
      }
      cursor = nextOf(list)
    } while (cursor !== undefined)
  }

  if (limits.maxBlockDepth > 0 && limits.maxBlockRequests > 0) await read(pageId, 0)
  return lines.join('\n').slice(0, limits.maxTextLength)
}

// ───────────────────────────── Comments ─────────────────────────────

const MAX_COMMENT_PAGES = 5

const isComment = (comment: NotionComment): boolean =>
  isPlainObject(comment) && isString(comment.discussion_id)

async function listComments(
  context: SyncContext,
  http: HttpClient,
  blockId: string,
): Promise<NotionComment[]> {
  const comments: NotionComment[] = []
  let cursor: string | undefined
  for (let page = 0; page < MAX_COMMENT_PAGES; page++) {
    const { data } = await http.request<List<NotionComment> | undefined>({
      url: '/comments',
      query: { block_id: blockId, ...pageQuery(cursor) },
      ...withSignal(context.signal),
    })
    comments.push(...resultsOf(data).filter(isComment))
    cursor = nextOf(data)
    if (cursor === undefined) break
  }
  return comments
}

/** The records of the comments of one page: each comment, and one thread for each discussion. */
export function commentRecords(
  comments: readonly NotionComment[],
  page: { readonly id: string; readonly scope?: string },
): MirrorRecord[] {
  const context = { pageId: dashed(page.id), ...(page.scope ? { scope: page.scope } : {}) }
  const records = comments.map(comment => commentRecord(comment, context))
  const threads = new Map<string, NotionComment[]>()
  for (const comment of comments) {
    threads.set(comment.discussion_id, [...(threads.get(comment.discussion_id) ?? []), comment])
  }
  for (const list of threads.values()) {
    const record = discussionRecord(list, context)
    if (record) records.push(record)
  }
  return records
}

// ───────────────────────────── Lookups ─────────────────────────────

class Lookups {
  private readonly dataSources = new Map<string, Promise<NotionDataSource | undefined>>()
  private readonly context: SyncContext
  private readonly http: HttpClient

  constructor(context: SyncContext, http: HttpClient) {
    this.context = context
    this.http = http
  }

  /** The data source of a page: from the mirror, or else from the API. One read for each pull. */
  dataSource(dataSourceId: string): Promise<NotionDataSource | undefined> {
    const key = dashed(dataSourceId)
    let found = this.dataSources.get(key)
    if (!found) {
      found = this.load(key)
      this.dataSources.set(key, found)
    }
    return found
  }

  private async load(key: string): Promise<NotionDataSource | undefined> {
    const stored = await this.context.record(ref('data_source', key))
    if (stored && isPlainObject(stored.data) && isPlainObject(stored.data['properties'])) {
      return stored.data as unknown as NotionDataSource
    }
    try {
      const response = await this.http.request<NotionDataSource>({
        url: `/data_sources/${id(key)}`,
        ...withSignal(this.context.signal),
      })
      return isPlainObject(response.data) ? response.data : undefined
    } catch (error) {
      if (noAccess(error)) return undefined
      throw error
    }
  }
}

/** What a read of one pull needs. */
interface Reader {
  readonly context: SyncContext
  readonly http: HttpClient
  readonly limits: Limits
}

function readerOf(context: SyncContext): Reader {
  return { context, http: notionHttp(context), limits: limitsOf(context.settings) }
}

/** The page record and, for a page that is a work item, its task record. */
async function pageRecords(
  { context, http, limits }: Reader,
  page: NotionPage,
  lookups: Lookups,
): Promise<{ page: MirrorRecord; task: MirrorRecord | undefined }> {
  const content = await readContent(http, page.id, limits, context.signal)
  const dataSourceId = page.parent?.data_source_id
  const dataSource = isNonEmptyString(dataSourceId)
    ? await lookups.dataSource(dataSourceId)
    : undefined
  const options = {
    content,
    maxTextLength: limits.maxTextLength,
    ...(dataSource ? { dataSource } : {}),
  }
  return { page: pageRecord(page, options), task: taskRecord(page, options) }
}

// ───────────────────────────── Search resources ─────────────────────────────

type SearchResult = (NotionPage | NotionDataSource) & { readonly last_edited_time?: string }

interface Search<T extends SearchResult> {
  readonly object: 'page' | 'data_source'
  readonly now: (() => Date) | undefined
  /** The changes of one result. `noComments`: the integration cannot read comments. */
  each(
    result: T,
    reader: Reader,
    state: SearchState,
  ): Promise<{ changes: readonly Change[]; noComments?: boolean }>
}

/** The state of a pass. A backfill gets its oldest time in the first pull. */
function startState(
  cursor: string | undefined,
  { backfillDays }: Limits,
  now: () => Date,
): SearchState {
  const state = parseState<SearchState>(cursor)
  if (state.since !== undefined || state.floor !== undefined || backfillDays <= 0) return state
  const floor = isoAt(now().getTime() - backfillDays * 86_400_000)
  // Before the first date that JavaScript has, there is nothing to leave out.
  return floor ? { ...state, floor } : state
}

/** `true` for a result that a pass does not need: it and each one after it are too old. */
function isOld(edited: string, { since, floor }: SearchState): boolean {
  const limit = since === undefined ? floor : since
  return limit !== undefined && Date.parse(edited) < Date.parse(limit)
}

const newer = (top: string | undefined, edited: string): string =>
  top === undefined || Date.parse(edited) > Date.parse(top) ? edited : top

/** One page of a search, newest edit first. */
async function searchPage<T>(
  { context, http, limits }: Reader,
  object: string,
  cursor: string | undefined,
): Promise<List<T> | undefined> {
  const response = await http.request<List<T> | undefined>({
    method: 'POST',
    url: '/search',
    json: {
      filter: { property: 'object', value: object },
      sort: { timestamp: 'last_edited_time', direction: 'descending' },
      page_size: limits.pageSize,
      ...(cursor ? { start_cursor: cursor } : {}),
    },
    ...withSignal(context.signal),
  })
  return response.data
}

/** What a pass has after the results of one page. */
interface Progress {
  readonly changes: Change[]
  readonly state: SearchState
  /** `true`: a result was too old, so no later page has news. */
  readonly reachedOld: boolean
}

/** Reads the results of one page, up to the first one that is too old. */
async function readResults<T extends SearchResult>(
  results: readonly T[],
  start: SearchState,
  reader: Reader,
  search: Search<T>,
): Promise<Progress> {
  const changes: Change[] = []
  let state = start
  for (const result of results) {
    // A partial object has an id only. The integration cannot read the rest.
    if (!isPlainObject(result) || !isString(result.last_edited_time)) continue
    if (isOld(result.last_edited_time, state)) return { changes, state, reachedOld: true }
    state = { ...state, top: newer(state.top, result.last_edited_time) }
    const out = await search.each(result, reader, state)
    changes.push(...out.changes)
    if (out.noComments) state = { ...state, nc: true }
  }
  return { changes, state, reachedOld: false }
}

async function searchPull<T extends SearchResult>(
  context: SyncContext,
  cursor: string | undefined,
  search: Search<T>,
): Promise<SyncPage> {
  const reader = readerOf(context)
  const start = startState(cursor, reader.limits, search.now ?? (() => new Date()))
  const list = await searchPage<T>(reader, search.object, start.c)
  const { changes, state, reachedOld } = await readResults(resultsOf(list), start, reader, search)
  const next = nextOf(list)
  if (reachedOld || next === undefined) {
    const since = state.top ?? state.since
    return { changes, done: true, nextPoll: JSON.stringify(since ? { since } : {}) }
  }
  return { changes, done: false, cursor: JSON.stringify({ ...state, c: next }) }
}

const upsert = (record: MirrorRecord): Change => ({ op: 'upsert', record })

/** The comments of a page. `undefined`: the integration cannot read comments. */
async function commentChanges(
  { context, http }: Reader,
  page: NotionPage,
  { scope }: MirrorRecord,
): Promise<Change[] | undefined> {
  try {
    const comments = await listComments(context, http, page.id)
    return commentRecords(comments, { id: page.id, ...(scope ? { scope } : {}) }).map(upsert)
  } catch (error) {
    // No "read comments" capability: Notion answers 403. The pages still sync.
    if (isBiscuitError(error, 'UPSTREAM') && error.status === 403) return undefined
    throw error
  }
}

/** The page and its task. A row that lost its status, or its group, is no task any more. */
function pageChanges(
  page: NotionPage,
  records: { page: MirrorRecord; task: MirrorRecord | undefined },
): Change[] {
  if (records.task) return [upsert(records.page), upsert(records.task)]
  if (!page.parent?.data_source_id) return [upsert(records.page)]
  return [upsert(records.page), { op: 'delete', ref: ref('task', page.id) }]
}

function pagesResource(options: SyncOptions): SyncResource {
  return {
    name: 'pages',
    types: ['page', 'task', 'comment', 'discussion'],
    pollSeconds: 300,
    async pull(context, cursor) {
      const lookups = new Lookups(context, notionHttp(context))
      return searchPull<NotionPage>(context, cursor, {
        object: 'page',
        now: options.now,
        async each(page, reader, state) {
          const records = await pageRecords(reader, page, lookups)
          const changes = pageChanges(page, records)
          if (!reader.limits.comments || state.nc) return { changes }
          const comments = await commentChanges(reader, page, records.page)
          if (!comments) return { changes, noComments: true }
          return { changes: [...changes, ...comments] }
        },
      })
    },
    async fetch(context, target) {
      const http = notionHttp(context)
      if (target.type === 'page') return (await fetchPage(context, http, target.id))?.page
      if (target.type === 'task') return (await fetchPage(context, http, target.id))?.task
      if (target.type === 'comment') return fetchComment(context, http, target.id)
      // A discussion has no endpoint of its own.
      return context.record(target)
    },
  }
}

async function get<T>(context: SyncContext, http: HttpClient, url: string): Promise<T | undefined> {
  try {
    const response = await http.request<T>({
      url,
      ...withSignal(context.signal),
    })
    return isPlainObject(response.data) ? response.data : undefined
  } catch (error) {
    // Gone, or not shared with the integration any more: the mirror drops the record.
    if (noAccess(error)) return undefined
    throw error
  }
}

async function fetchPage(
  context: SyncContext,
  http: HttpClient,
  pageId: string,
): Promise<{ page: MirrorRecord; task: MirrorRecord | undefined } | undefined> {
  const page = await get<NotionPage>(context, http, `/pages/${id(pageId)}`)
  if (!page) return undefined
  return pageRecords(readerOf(context), page, new Lookups(context, http))
}

const MAX_PARENT_HOPS = 5

/** The page of a block: follows `parent.block_id` up, `MAX_PARENT_HOPS` blocks at most. */
async function pageOfBlock(
  context: SyncContext,
  http: HttpClient,
  blockId: string,
): Promise<string | undefined> {
  let current = blockId
  for (let hop = 0; hop < MAX_PARENT_HOPS; hop++) {
    const block = await get<NotionBlock & { parent?: { page_id?: string; block_id?: string } }>(
      context,
      http,
      `/blocks/${id(current)}`,
    )
    const parent = block?.parent
    if (!isPlainObject(parent)) return undefined
    if (isNonEmptyString(parent.page_id)) return dashed(parent.page_id)
    if (!isNonEmptyString(parent.block_id)) return undefined
    current = parent.block_id
  }
  return undefined
}

/** The scope of a page: from the mirror, or else from `GET /pages/{id}`. */
export async function scopeOfPage(
  context: SyncContext,
  http: HttpClient,
  pageId: string,
): Promise<string | undefined> {
  const stored = await context.record(ref('page', pageId))
  if (stored?.scope) return stored.scope
  const page = await get<NotionPage>(context, http, `/pages/${id(pageId)}`)
  return page ? scopeOf(page.parent) : undefined
}

/** The page of a comment: its parent, or the page that holds its block. */
async function pageOfComment(
  context: SyncContext,
  http: HttpClient,
  comment: NotionComment,
): Promise<string | undefined> {
  const pageId = commentPageId(comment)
  const blockId = comment.parent?.block_id
  if (pageId || !isNonEmptyString(blockId)) return pageId
  return pageOfBlock(context, http, blockId)
}

/** Reads one comment and gives it the scope of its page. */
export async function fetchComment(
  context: SyncContext,
  http: HttpClient,
  commentId: string,
  knownPageId?: string,
): Promise<MirrorRecord | undefined> {
  const comment = await get<NotionComment>(context, http, `/comments/${id(commentId)}`)
  if (!comment || !isString(comment.discussion_id)) return undefined
  const pageId = knownPageId ?? (await pageOfComment(context, http, comment))
  const scope = pageId ? await scopeOfPage(context, http, pageId) : undefined
  return commentRecord(comment, { ...(pageId ? { pageId } : {}), ...(scope ? { scope } : {}) })
}

function dataSourcesResource(options: SyncOptions): SyncResource {
  return {
    name: 'data_sources',
    types: ['data_source', 'database'],
    pollSeconds: 600,
    async pull(context, cursor) {
      const seen = new Set<string>()
      return searchPull<NotionDataSource>(context, cursor, {
        object: 'data_source',
        now: options.now,
        async each(dataSource, { http }) {
          const changes = [upsert(dataSourceRecord(dataSource))]
          const databaseId = dataSource.parent?.database_id
          if (!isNonEmptyString(databaseId) || seen.has(databaseId)) return { changes }
          seen.add(databaseId)
          const database = await get<NotionDatabase>(context, http, `/databases/${id(databaseId)}`)
          if (database) changes.push(upsert(databaseRecord(database)))
          return { changes }
        },
      })
    },
    async fetch(context, target) {
      const http = notionHttp(context)
      if (target.type === 'data_source') {
        const dataSource = await get<NotionDataSource>(
          context,
          http,
          `/data_sources/${id(target.id)}`,
        )
        return dataSource ? dataSourceRecord(dataSource) : undefined
      }
      const database = await get<NotionDatabase>(context, http, `/databases/${id(target.id)}`)
      return database ? databaseRecord(database) : undefined
    },
  }
}

// ───────────────────────────── Users ─────────────────────────────

const usersResource: SyncResource = {
  name: 'users',
  types: ['user'],
  // People change seldom, and each poll reads the whole list.
  pollSeconds: 3600,
  async pull(context, cursor) {
    const state = parseState<{ c?: string }>(cursor)
    const http = notionHttp(context)
    const { data } = await http.request<List<NotionUser> | undefined>({
      url: '/users',
      query: pageQuery(state.c),
      ...withSignal(context.signal),
    })
    const changes = resultsOf(data)
      .filter(user => isPlainObject(user) && isString(user.id))
      .map(user => upsert(userRecord(user)))
    const next = nextOf(data)
    if (next !== undefined) return { changes, done: false, cursor: JSON.stringify({ c: next }) }
    // The next poll starts again at the first page.
    return { changes, done: true, nextPoll: '{}' }
  },
  async fetch(context, target: RecordRef) {
    const user = await get<NotionUser>(context, notionHttp(context), `/users/${id(target.id)}`)
    return user ? userRecord(user) : undefined
  },
}

/** The sync resources. `options.now` sets the clock of the backfill limit, for a test. */
export function createSync(options: SyncOptions = {}): readonly SyncResource[] {
  return [pagesResource(options), dataSourcesResource(options), usersResource]
}

export const sync: readonly SyncResource[] = createSync()
