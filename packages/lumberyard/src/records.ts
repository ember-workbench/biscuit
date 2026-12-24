// The native types of Lumberyard and the pure functions that map its JSON:API resources to
// `MirrorRecord`s.
import { isArray, isPlainObject, isString } from '@sindresorhus/is'
import type { Json, MirrorRecord, NativeType, RecordRef, WorkItem } from '@biscuit-ts/core'

export const CONNECTOR = 'lumberyard'

export const types: readonly NativeType[] = [
  { name: 'thread', title: 'Comment thread on a page', shared: 'thread' },
  { name: 'comment', title: 'Comment', shared: 'message' },
  { name: 'document', title: 'Note', shared: 'work-item' },
  { name: 'user', title: 'User', shared: 'person' },
]

/** A JSON:API resource: `{ type, id, attributes, relationships }`. */
export interface Resource {
  readonly type: string
  readonly id: string
  readonly attributes: Readonly<Record<string, unknown>>
  readonly relationships: Readonly<Record<string, unknown>>
}

export interface RecordOptions {
  /** The origin of the Lumberyard app. From `connection.meta.baseUrl`. */
  readonly appUrl?: string
  /** The slug of the team. From `connection.meta.org`. */
  readonly org?: string
}

export function ref(type: string, id: string): RecordRef {
  return { connector: CONNECTOR, type, id }
}

/** Reads a JSON:API resource, or `undefined` for another value. */
export function resource(value: unknown): Resource | undefined {
  if (!isPlainObject(value) || !isString(value.type) || !isString(value.id) || value.id === '') {
    return undefined
  }
  return {
    type: value.type,
    id: value.id,
    attributes: isPlainObject(value.attributes) ? value.attributes : {},
    relationships: isPlainObject(value.relationships) ? value.relationships : {},
  }
}

/** The resources of `data` and `included` of a JSON:API document. */
export function resources(document: unknown): { data: Resource[]; included: Resource[] } {
  if (!isPlainObject(document)) return { data: [], included: [] }
  const list = (value: unknown): Resource[] =>
    (isArray(value) ? value : value === undefined || value === null ? [] : [value]).flatMap(
      item => {
        const found = resource(item)
        return found ? [found] : []
      },
    )
  return { data: list(document.data), included: list(document.included) }
}

/** The id of a to-one relationship, or `undefined`. */
function related(item: Resource, name: string): string | undefined {
  const link = item.relationships[name]
  const data = isPlainObject(link) ? link.data : undefined
  return isPlainObject(data) && isString(data.id) && data.id !== '' ? data.id : undefined
}

function iso(value: unknown): string | undefined {
  if (!isString(value)) return undefined
  const time = Date.parse(value)
  return Number.isNaN(time) ? undefined : new Date(time).toISOString()
}

function latest(...values: unknown[]): string | undefined {
  const times = values.flatMap(value => iso(value) ?? [])
  return times.sort().at(-1)
}

function excerpt(value: string, max = 80): string {
  const line = value.replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/** The path of a page id in a URL: each part encoded, the slashes kept. */
function pagePath(page: string): string {
  return page.split('/').map(encodeURIComponent).join('/')
}

function appBase(options: RecordOptions): string | undefined {
  if (!options.appUrl) return undefined
  const base = options.appUrl.replace(/\/+$/, '')
  // With no team slug, Lumberyard redirects `/p/…` and `/notes/…` to the configured tenant.
  return options.org ? `${base}/${encodeURIComponent(options.org)}` : base
}

/** `https://<app>/<org>/p/<page id>?thread=<thread id>` */
export function threadUrl(
  options: RecordOptions,
  page: string,
  threadId: string,
): string | undefined {
  const base = appBase(options)
  return base ? `${base}/p/${pagePath(page)}?thread=${encodeURIComponent(threadId)}` : undefined
}

/** `https://<app>/<org>/notes/<document id>` */
export function noteUrl(options: RecordOptions, id: string): string | undefined {
  const base = appBase(options)
  return base ? `${base}/notes/${encodeURIComponent(id)}` : undefined
}

/** A `user` resource. An agent of an API token has the id `agent:<name>`. */
export function userToRecord(user: Resource): MirrorRecord {
  const login = isString(user.attributes.login) ? user.attributes.login : ''
  const name =
    isString(user.attributes.name) && user.attributes.name !== '' ? user.attributes.name : ''
  const avatarUrl = isString(user.attributes.avatarUrl) ? user.attributes.avatarUrl : ''
  const label = name || login || user.id
  return {
    connector: CONNECTOR,
    type: 'user',
    id: user.id,
    data: { id: user.id, login, name, avatarUrl },
    title: label,
    text: [name, login].filter(Boolean).join(' '),
    shared: {
      type: 'person',
      name: label,
      ...(login ? { handle: login } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
      ...(user.id.startsWith('agent:') ? { bot: true } : {}),
    },
  }
}

/**
 * A `comment-thread` resource. `comments` are the comments of the thread, for the time of the
 * last change. The scope is the page of the thread.
 */
export function threadToRecord(
  thread: Resource,
  comments: readonly Resource[] = [],
  options: RecordOptions = {},
): MirrorRecord {
  const a = thread.attributes
  const page = isString(a.page) ? a.page : ''
  const anchor = isPlainObject(a.anchor) ? a.anchor : {}
  const exact = isString(anchor.exact) ? anchor.exact : ''
  const state = isString(a.state) ? a.state : 'open'
  const author = related(thread, 'author')
  const resolvedBy = related(thread, 'resolvedBy')
  const startedAt = iso(a.createdAt)
  const updatedAt = latest(
    a.createdAt,
    a.resolvedAt,
    ...comments.flatMap(comment => [comment.attributes.createdAt, comment.attributes.editedAt]),
  )
  const title = exact ? `Comment on “${excerpt(exact)}”` : `Comment on ${page}`
  const url = threadUrl(options, page, thread.id)
  return {
    connector: CONNECTOR,
    type: 'thread',
    id: thread.id,
    data: {
      id: thread.id,
      ...(a as Record<string, Json>),
      author: author ?? null,
      resolvedBy: resolvedBy ?? null,
      comments: comments.map(comment => comment.id),
    },
    title,
    text: [exact, `Page ${page}`, `State ${state}`].filter(Boolean).join('\n'),
    scope: page,
    ...(url ? { url } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    shared: {
      type: 'thread',
      title,
      container: page,
      ...(author ? { author: ref('user', author) } : {}),
      ...(startedAt ? { startedAt } : {}),
      // `outdated` is an open thread whose text is gone from the page: it is not resolved.
      resolved: state === 'resolved',
    },
  }
}

/** A `comment` resource. `page` is the page of its thread: the scope and the link need it. */
export function commentToRecord(
  comment: Resource,
  page: string | undefined,
  options: RecordOptions = {},
): MirrorRecord {
  const a = comment.attributes
  const body = isString(a.body) ? a.body : ''
  const threadId = related(comment, 'thread')
  const author = related(comment, 'author')
  const sentAt = iso(a.createdAt)
  const updatedAt = latest(a.createdAt, a.editedAt)
  const url = page && threadId ? threadUrl(options, page, threadId) : undefined
  return {
    connector: CONNECTOR,
    type: 'comment',
    id: comment.id,
    data: {
      id: comment.id,
      ...(a as Record<string, Json>),
      thread: threadId ?? null,
      author: author ?? null,
      page: page ?? null,
    },
    text: body,
    ...(page ? { scope: page } : {}),
    ...(url ? { url } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    // Lumberyard keeps a deleted comment, with an empty body and `deleted: true`.
    ...(a.deleted === true ? { deleted: true } : {}),
    shared: {
      type: 'message',
      body,
      ...(author ? { author: ref('user', author) } : {}),
      ...(threadId ? { thread: ref('thread', threadId) } : {}),
      ...(sentAt ? { sentAt } : {}),
    },
  }
}

/** The status of a note as the state of a work item. */
export const NOTE_STATES: Readonly<Record<string, WorkItem['state']>> = {
  draft: 'open',
  'in-review': 'in-progress',
  current: 'done',
  superseded: 'cancelled',
}

/** A `document` resource: a note. The text of the note is not in it. The scope is the project. */
export function documentToRecord(document: Resource, options: RecordOptions = {}): MirrorRecord {
  const a = document.attributes
  const title = isString(a.title) && a.title !== '' ? a.title : 'Untitled note'
  const project = isString(a.project) ? a.project : ''
  const group = isString(a.group) ? a.group : ''
  const status = isString(a.status) ? a.status : 'draft'
  const publish = isPlainObject(a.publish) ? a.publish : {}
  const owner = related(document, 'owner')
  const createdAt = iso(a.createdAt)
  const updatedAt = latest(a.updatedAt, a.createdAt)
  const url = noteUrl(options, document.id)
  return {
    connector: CONNECTOR,
    type: 'document',
    id: document.id,
    data: { id: document.id, ...(a as Record<string, Json>), owner: owner ?? null },
    title,
    text: [
      title,
      `Note in ${project}${group ? `, group ${group}` : ''}`,
      `Status ${status}`,
      isString(publish.prUrl) ? `Pull request ${publish.prUrl}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
    ...(project ? { scope: project } : {}),
    ...(url ? { url } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    shared: {
      type: 'work-item',
      title,
      kind: 'note',
      state: Object.hasOwn(NOTE_STATES, status) ? NOTE_STATES[status] : 'open',
      stateLabel: status,
      ...(owner ? { author: ref('user', owner) } : {}),
      ...(group ? { labels: [group] } : {}),
      ...(createdAt ? { createdAt } : {}),
    },
  }
}

/** Each record of a `GET /api/threads` document: the users, the threads, then the comments. */
export function threadsToRecords(document: unknown, options: RecordOptions = {}): MirrorRecord[] {
  const { data, included } = resources(document)
  const threads = data.filter(item => item.type === 'comment-thread')
  const comments = included.filter(item => item.type === 'comment')
  const pages = new Map(threads.map(thread => [thread.id, String(thread.attributes.page ?? '')]))
  const byThread = new Map<string, Resource[]>()
  for (const comment of comments) {
    const id = related(comment, 'thread')
    if (id) byThread.set(id, [...(byThread.get(id) ?? []), comment])
  }
  return [
    ...included.filter(item => item.type === 'user').map(userToRecord),
    ...threads.map(thread => threadToRecord(thread, byThread.get(thread.id), options)),
    ...comments.map(comment => {
      const page = pages.get(related(comment, 'thread') ?? '')
      return commentToRecord(comment, page || undefined, options)
    }),
  ]
}

/** Each record of a `GET /api/documents` or `GET /api/documents/:id` document. */
export function documentsToRecords(document: unknown, options: RecordOptions = {}): MirrorRecord[] {
  const { data, included } = resources(document)
  return [
    ...included.filter(item => item.type === 'user').map(userToRecord),
    ...data.filter(item => item.type === 'document').map(item => documentToRecord(item, options)),
  ]
}
