// The native Notion objects that the mirror holds, and the pure functions that turn each one
// into a `MirrorRecord`. The interfaces name only the fields that this file reads. Their
// shapes come from the response types of `@notionhq/client` (`PageObjectResponse`,
// `DataSourceObjectResponse`, `DatabaseObjectResponse`, `CommentObjectResponse`,
// `UserObjectResponse`, `BlockObjectResponse`).

import type { Json, MirrorRecord, NativeType, RecordRef, WorkItem } from '@biscuit-ts/core'
import {
  isArray,
  isBoolean,
  isNonEmptyString,
  isNumber,
  isPlainObject,
  isString,
} from '@sindresorhus/is'
import { NOTION } from './constants.js'
import { dashed } from './ids.js'

export interface NotionRichText {
  readonly plain_text: string
  readonly href?: string | null
}

/** A parent of a page, a block, a database or a comment. `type` names the key that holds the id. */
export interface NotionParent {
  readonly type: string
  readonly page_id?: string
  readonly database_id?: string
  readonly data_source_id?: string
  readonly block_id?: string
  readonly agent_id?: string
  readonly workspace?: boolean
}

export interface NotionUserRef {
  readonly id: string
  readonly object?: 'user'
}

export interface NotionPropertyValue {
  readonly id?: string
  readonly type: string
  readonly [key: string]: unknown
}

export interface NotionPage {
  readonly object: 'page'
  readonly id: string
  readonly created_time: string
  readonly last_edited_time: string
  readonly in_trash?: boolean
  /** The name of `in_trash` before API version 2026-03-11. */
  readonly archived?: boolean
  readonly url: string
  readonly parent: NotionParent
  readonly properties: Readonly<Record<string, NotionPropertyValue>>
  readonly created_by?: NotionUserRef
  readonly last_edited_by?: NotionUserRef
}

export interface NotionStatusConfig {
  readonly options?: readonly { readonly id: string; readonly name: string }[]
  readonly groups?: readonly {
    readonly id: string
    readonly name: string
    readonly option_ids: readonly string[]
  }[]
}

export interface NotionPropertyConfig {
  readonly id?: string
  readonly name?: string
  readonly type: string
  readonly status?: NotionStatusConfig
}

export interface NotionDataSource {
  readonly object: 'data_source'
  readonly id: string
  readonly title: readonly NotionRichText[]
  readonly description?: readonly NotionRichText[]
  /** The database that holds the data source. */
  readonly parent: NotionParent
  /** The parent of that database. */
  readonly database_parent?: NotionParent
  readonly in_trash?: boolean
  readonly archived?: boolean
  readonly created_time: string
  readonly last_edited_time: string
  readonly properties: Readonly<Record<string, NotionPropertyConfig>>
  readonly url?: string
}

export interface NotionDatabase {
  readonly object: 'database'
  readonly id: string
  readonly title: readonly NotionRichText[]
  readonly description?: readonly NotionRichText[]
  readonly parent: NotionParent
  readonly in_trash?: boolean
  readonly archived?: boolean
  readonly created_time: string
  readonly last_edited_time: string
  readonly data_sources?: readonly { readonly id: string; readonly name?: string }[]
  readonly url?: string
}

export interface NotionComment {
  readonly object: 'comment'
  readonly id: string
  readonly parent: NotionParent
  readonly discussion_id: string
  readonly created_time: string
  readonly last_edited_time: string
  readonly created_by?: NotionUserRef
  readonly rich_text: readonly NotionRichText[]
}

export interface NotionUser {
  readonly object: 'user'
  readonly id: string
  readonly type?: 'person' | 'bot'
  readonly name?: string | null
  readonly avatar_url?: string | null
  readonly person?: { readonly email?: string }
  readonly bot?: Readonly<Record<string, unknown>>
}

export interface NotionBlock {
  readonly object: 'block'
  readonly id: string
  readonly type: string
  readonly has_children?: boolean
  readonly in_trash?: boolean
  readonly [key: string]: unknown
}

/** The scope of a record with no parent page or database. */
export const WORKSPACE_SCOPE = 'workspace'

export const types: readonly NativeType[] = [
  { name: 'page', title: 'Page' },
  { name: 'task', title: 'Task (a page with a status, as a work item)', shared: 'work-item' },
  { name: 'database', title: 'Database' },
  { name: 'data_source', title: 'Data source' },
  { name: 'comment', title: 'Comment', shared: 'message' },
  { name: 'discussion', title: 'Discussion (the thread of a comment)', shared: 'thread' },
  { name: 'user', title: 'User', shared: 'person' },
]

export function ref(type: string, id: string): RecordRef {
  return { connector: NOTION, type, id: dashed(id) }
}

// ───────────────────────────── Text ─────────────────────────────

/** The plain text of a rich text array. Any other value gives an empty text. */
export function plainText(value: unknown): string {
  if (!isArray(value)) return ''
  return value
    .map(item => (isPlainObject(item) && isString(item['plain_text']) ? item['plain_text'] : ''))
    .join('')
}

/** The links of a rich text array, so that the link pass finds a linked page. */
function hrefs(value: unknown): string[] {
  if (!isArray(value)) return []
  return value.flatMap(item =>
    isPlainObject(item) && isNonEmptyString(item['href']) ? [item['href']] : [],
  )
}

/** Cuts a text to `max` characters. */
export function bounded(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text
}

/** The title of a page: the text of its property of type `title`. */
export function pageTitle(page: Pick<NotionPage, 'properties'>): string {
  for (const value of Object.values(page.properties ?? {})) {
    if (isPlainObject(value) && value.type === 'title') return plainText(value['title'])
  }
  return ''
}

/** A property value as text, for the types with a plain text form. `undefined` for the rest. */
export function propertyText(value: NotionPropertyValue): string | undefined {
  const inner = value[value.type]
  switch (value.type) {
    case 'rich_text':
      return plainText(inner) || undefined
    case 'number':
      return isNumber(inner) ? String(inner) : undefined
    case 'checkbox':
      return isBoolean(inner) ? String(inner) : undefined
    case 'url':
    case 'email':
    case 'phone_number':
      return isNonEmptyString(inner) ? inner : undefined
    case 'select':
    case 'status':
      return isPlainObject(inner) && isNonEmptyString(inner['name']) ? inner['name'] : undefined
    case 'multi_select': {
      if (!isArray(inner)) return undefined
      const names = inner.flatMap(option =>
        isPlainObject(option) && isNonEmptyString(option['name']) ? [option['name']] : [],
      )
      return names.length > 0 ? names.join(', ') : undefined
    }
    case 'date': {
      if (!isPlainObject(inner) || !isNonEmptyString(inner['start'])) return undefined
      return isNonEmptyString(inner['end']) ? `${inner['start']} → ${inner['end']}` : inner['start']
    }
    case 'unique_id':
      return uniqueId(inner)
    default:
      return undefined
  }
}

function uniqueId(inner: unknown): string | undefined {
  if (!isPlainObject(inner) || !isNumber(inner['number'])) return undefined
  const prefix = inner['prefix']
  return isNonEmptyString(prefix) ? `${prefix}-${inner['number']}` : String(inner['number'])
}

/**
 * The plain text of one block: its rich text, its caption, the cells of a table row, the title
 * of a child page or database, an equation and the URL of an embed or a bookmark.
 */
export function blockText(block: NotionBlock): string {
  const inner = block[block.type]
  if (!isPlainObject(inner)) return ''
  const parts: string[] = []
  const rich = plainText(inner['rich_text'])
  if (rich !== '') parts.push(rich, ...hrefs(inner['rich_text']))
  if (isArray(inner['cells'])) {
    const cells = inner['cells'].map(plainText).filter(cell => cell !== '')
    if (cells.length > 0) parts.push(cells.join(' | '))
  }
  for (const key of ['title', 'expression', 'url']) {
    const value = inner[key]
    if (isNonEmptyString(value)) parts.push(value)
  }
  const caption = plainText(inner['caption'])
  if (caption !== '') parts.push(caption)
  return parts.join(' ')
}

// ───────────────────────────── Scope ─────────────────────────────

/**
 * The scope of a record: the id of its parent page, database or block, or `workspace`.
 * A page of a data source has the database as its scope: a database is what a person shares.
 */
export function scopeOf(parent: NotionParent | undefined): string {
  if (!parent) return WORKSPACE_SCOPE
  const id =
    parent.database_id ??
    parent.page_id ??
    parent.data_source_id ??
    parent.block_id ??
    parent.agent_id
  return isNonEmptyString(id) ? dashed(id) : WORKSPACE_SCOPE
}

function trashed(value: { in_trash?: boolean; archived?: boolean }): boolean {
  return value.in_trash === true || (value.in_trash === undefined && value.archived === true)
}

// ───────────────────────────── Records ─────────────────────────────

/** The three status groups of Notion (`StatusOptionGroup` in the SDK). */
const STATUS_GROUPS: Readonly<Record<string, WorkItem['state']>> = {
  'to-do': 'open',
  'in progress': 'in-progress',
  complete: 'done',
}

/**
 * The work item of a page, or `undefined`.
 * A page is a work item only when all of this holds:
 * - it has a property of type `status` with a value;
 * - the schema of its data source is known, and puts that option in a status group;
 * - the group is one of the three groups of Notion: To-do, In progress, Complete.
 * The page object alone has the option name and not the group, so without the data source
 * there is no honest state. Then the page maps to no shared type.
 */
export function workItemOf(
  page: NotionPage,
  dataSource: Pick<NotionDataSource, 'properties'> | undefined,
): WorkItem | undefined {
  if (!dataSource) return undefined
  for (const [name, value] of Object.entries(page.properties ?? {})) {
    if (!isPlainObject(value) || value.type !== 'status') continue
    const status = value['status']
    if (!isPlainObject(status) || !isString(status['id'])) continue
    const optionId = status['id']
    const config =
      Object.values(dataSource.properties ?? {}).find(
        property =>
          property.type === 'status' && property.id !== undefined && property.id === value.id,
      ) ?? dataSource.properties?.[name]
    const group = config?.status?.groups?.find(candidate => candidate.option_ids.includes(optionId))
    const groupName = group?.name.trim().toLowerCase() ?? ''
    const state = Object.hasOwn(STATUS_GROUPS, groupName) ? STATUS_GROUPS[groupName] : undefined
    if (!state) continue
    let key: string | undefined
    for (const other of Object.values(page.properties)) {
      if (isPlainObject(other) && other.type === 'unique_id') key ??= uniqueId(other['unique_id'])
    }
    return {
      type: 'work-item',
      title: pageTitle(page),
      state,
      ...(isNonEmptyString(status['name']) ? { stateLabel: status['name'] } : {}),
      kind: 'page',
      ...(key ? { key } : {}),
      ...(page.created_by?.id ? { author: ref('user', page.created_by.id) } : {}),
      createdAt: page.created_time,
    }
  }
  return undefined
}

export interface PageRecordOptions {
  /** The plain text of the blocks of the page. */
  readonly content?: string
  /** The data source of the page, for the work-item mapping. */
  readonly dataSource?: Pick<NotionDataSource, 'properties'>
  /** The longest `text`. Default 20000. */
  readonly maxTextLength?: number
}

export function pageRecord(page: NotionPage, options: PageRecordOptions = {}): MirrorRecord {
  const title = pageTitle(page)
  const lines: string[] = []
  for (const [name, value] of Object.entries(page.properties ?? {})) {
    if (!isPlainObject(value) || value.type === 'title') continue
    const text = propertyText(value)
    if (text !== undefined) lines.push(`${name}: ${text}`)
  }
  const text = [title, lines.join('\n'), options.content ?? '']
    .filter(part => part !== '')
    .join('\n\n')
  return {
    connector: NOTION,
    type: 'page',
    id: dashed(page.id),
    data: page as unknown as Json,
    url: page.url,
    title,
    text: bounded(text, options.maxTextLength ?? 20_000),
    updatedAt: page.last_edited_time,
    scope: scopeOf(page.parent),
    ...(trashed(page) ? { deleted: true } : {}),
  }
}

/**
 * The task record of a page, or `undefined` when the page is no work item (see `workItemOf`).
 * A native type maps onto one shared type or onto none. Only some pages are work items. So a
 * page that is one gets a second record of the type `task`, with the id of the page. It is
 * made from the page: Notion has no task object.
 */
export function taskRecord(
  page: NotionPage,
  options: PageRecordOptions = {},
): MirrorRecord | undefined {
  const shared = workItemOf(page, options.dataSource)
  if (!shared || trashed(page)) return undefined
  const base = pageRecord(page, options)
  const status = Object.values(page.properties).find(
    value => isPlainObject(value) && value.type === 'status' && isPlainObject(value['status']),
  )
  return {
    connector: NOTION,
    type: 'task',
    id: base.id,
    data: {
      page_id: base.id,
      ...(isNonEmptyString(page.parent.data_source_id)
        ? { data_source_id: dashed(page.parent.data_source_id) }
        : {}),
      status: (status?.['status'] ?? null) as Json,
    },
    ...(base.url ? { url: base.url } : {}),
    title: base.title ?? '',
    text: base.text && base.text.trim() !== '' ? base.text : (shared.stateLabel ?? shared.state),
    ...(base.updatedAt ? { updatedAt: base.updatedAt } : {}),
    ...(base.scope ? { scope: base.scope } : {}),
    shared,
  }
}

export function dataSourceRecord(dataSource: NotionDataSource): MirrorRecord {
  const title = plainText(dataSource.title)
  const description = plainText(dataSource.description)
  const columns = Object.entries(dataSource.properties ?? {})
    .map(([name, config]) => `${name} (${config.type})`)
    .join(', ')
  return {
    connector: NOTION,
    type: 'data_source',
    id: dashed(dataSource.id),
    data: dataSource as unknown as Json,
    ...(dataSource.url ? { url: dataSource.url } : {}),
    title,
    text: [title, description, columns].filter(part => part !== '').join('\n'),
    updatedAt: dataSource.last_edited_time,
    scope: scopeOf(dataSource.parent),
    ...(trashed(dataSource) ? { deleted: true } : {}),
  }
}

export function databaseRecord(database: NotionDatabase): MirrorRecord {
  const title = plainText(database.title)
  const description = plainText(database.description)
  return {
    connector: NOTION,
    type: 'database',
    id: dashed(database.id),
    data: database as unknown as Json,
    ...(database.url ? { url: database.url } : {}),
    title,
    text: [title, description].filter(part => part !== '').join('\n'),
    updatedAt: database.last_edited_time,
    scope: scopeOf(database.parent),
    ...(trashed(database) ? { deleted: true } : {}),
  }
}

export interface CommentContext {
  /** The page that holds the comment, when it is known. */
  readonly pageId?: string
  /** The scope of that page. A comment is visible to the people who see its page. */
  readonly scope?: string
}

/** The id of the page of a comment, when its parent is the page itself. */
export function commentPageId(comment: Pick<NotionComment, 'parent'>): string | undefined {
  return isNonEmptyString(comment.parent?.page_id) ? dashed(comment.parent.page_id) : undefined
}

export function commentRecord(comment: NotionComment, context: CommentContext = {}): MirrorRecord {
  const body = plainText(comment.rich_text)
  const links = hrefs(comment.rich_text)
  return {
    connector: NOTION,
    type: 'comment',
    id: dashed(comment.id),
    data: comment as unknown as Json,
    // A comment with attachments only has no text. A message record needs one.
    text: [body, ...links].join(' ').trim() || '(no text)',
    updatedAt: comment.last_edited_time,
    ...(context.scope ? { scope: context.scope } : {}),
    shared: {
      type: 'message',
      body,
      ...(comment.created_by?.id ? { author: ref('user', comment.created_by.id) } : {}),
      thread: ref('discussion', comment.discussion_id),
      sentAt: comment.created_time,
    },
  }
}

/**
 * The thread of some comments. Notion has no discussion object: the record is made from the
 * comments that share one `discussion_id`. The first comment gives the author and the start.
 */
export function discussionRecord(
  comments: readonly NotionComment[],
  context: CommentContext = {},
): MirrorRecord | undefined {
  const sorted = [...comments].sort((a, b) => a.created_time.localeCompare(b.created_time))
  const first = sorted[0]
  const last = sorted.at(-1)
  if (!first || !last) return undefined
  const pageId = context.pageId ?? commentPageId(first)
  const updatedAt = sorted
    .map(comment => comment.last_edited_time)
    .reduce((a, b) => (a > b ? a : b), first.last_edited_time)
  return {
    connector: NOTION,
    type: 'discussion',
    id: dashed(first.discussion_id),
    data: {
      id: dashed(first.discussion_id),
      parent: first.parent as unknown as Json,
      ...(pageId ? { page_id: pageId } : {}),
      comment_ids: sorted.map(comment => dashed(comment.id)),
    },
    title: bounded(plainText(first.rich_text), 120),
    updatedAt,
    ...(context.scope ? { scope: context.scope } : {}),
    shared: {
      type: 'thread',
      ...(pageId ? { container: pageId } : {}),
      ...(first.created_by?.id ? { author: ref('user', first.created_by.id) } : {}),
      startedAt: first.created_time,
    },
  }
}

export function userRecord(user: NotionUser): MirrorRecord {
  const name = isNonEmptyString(user.name) ? user.name : dashed(user.id)
  const email = user.person?.email
  return {
    connector: NOTION,
    type: 'user',
    id: dashed(user.id),
    data: user as unknown as Json,
    title: name,
    text: name,
    scope: WORKSPACE_SCOPE,
    shared: {
      type: 'person',
      name,
      ...(isNonEmptyString(email) ? { email } : {}),
      ...(isNonEmptyString(user.avatar_url) ? { avatarUrl: user.avatar_url } : {}),
      ...(user.type === 'bot' ? { bot: true } : {}),
    },
  }
}
