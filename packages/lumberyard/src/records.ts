// The native types of Lumberyard and the pure functions that map its JSON:API resources to
// `MirrorRecord`s.
import { isArray, isPlainObject, isString } from '@sindresorhus/is'
import type {
  Json,
  MirrorRecord,
  NativeType,
  RecordRef,
  SharedRecord,
  WorkItem,
} from '@biscuit-ts/core'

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

function text(value: unknown, fallback = ''): string {
  return isString(value) ? value : fallback
}

function object(value: unknown): Readonly<Record<string, unknown>> {
  return isPlainObject(value) ? value : {}
}

type Filled<T> = { [K in keyof T]?: Exclude<T[K], '' | false> }

/** The keys whose value is truthy: a record has no key for a value that the service did not give. */
function filled<T extends object>(value: T): Filled<T> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item)) as Filled<T>
}

function userRef(id: string | undefined): RecordRef | undefined {
  return id === undefined ? undefined : ref('user', id)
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
  const login = text(user.attributes.login)
  const name = text(user.attributes.name)
  const avatarUrl = text(user.attributes.avatarUrl)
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
      ...filled({ handle: login, avatarUrl, bot: user.id.startsWith('agent:') }),
    },
  }
}

function changedAt(thread: Resource, comments: readonly Resource[]): string | undefined {
  return latest(
    thread.attributes.createdAt,
    thread.attributes.resolvedAt,
    ...comments.flatMap(comment => [comment.attributes.createdAt, comment.attributes.editedAt]),
  )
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
  const page = text(a.page)
  const exact = text(object(a.anchor).exact)
  const state = text(a.state, 'open')
  const author = related(thread, 'author')
  const title = exact ? `Comment on “${excerpt(exact)}”` : `Comment on ${page}`
  return {
    connector: CONNECTOR,
    type: 'thread',
    id: thread.id,
    data: {
      id: thread.id,
      ...(a as Record<string, Json>),
      author: author ?? null,
      resolvedBy: related(thread, 'resolvedBy') ?? null,
      comments: comments.map(comment => comment.id),
    },
    title,
    text: [exact, `Page ${page}`, `State ${state}`].filter(Boolean).join('\n'),
    scope: page,
    ...filled({ url: threadUrl(options, page, thread.id), updatedAt: changedAt(thread, comments) }),
    shared: {
      type: 'thread',
      title,
      container: page,
      ...filled({ author: userRef(author), startedAt: iso(a.createdAt) }),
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
  const body = text(a.body)
  const threadId = related(comment, 'thread')
  return {
    connector: CONNECTOR,
    type: 'comment',
    id: comment.id,
    data: {
      id: comment.id,
      ...(a as Record<string, Json>),
      thread: threadId ?? null,
      author: related(comment, 'author') ?? null,
      page: page ?? null,
    },
    text: body,
    ...filled({
      scope: page,
      url: page && threadId && threadUrl(options, page, threadId),
      updatedAt: latest(a.createdAt, a.editedAt),
      // Lumberyard keeps a deleted comment, with an empty body and `deleted: true`.
      deleted: a.deleted === true,
    }),
    shared: messageOf(comment, body),
  }
}

function messageOf(comment: Resource, body: string): SharedRecord {
  const threadId = related(comment, 'thread')
  return {
    type: 'message',
    body,
    ...filled({
      author: userRef(related(comment, 'author')),
      thread: threadId && ref('thread', threadId),
      sentAt: iso(comment.attributes.createdAt),
    }),
  }
}

/** The status of a note as the state of a work item. */
export const NOTE_STATES: Readonly<Record<string, WorkItem['state']>> = {
  draft: 'open',
  'in-review': 'in-progress',
  current: 'done',
  superseded: 'cancelled',
}

function noteState(status: string): WorkItem['state'] {
  return Object.hasOwn(NOTE_STATES, status) ? NOTE_STATES[status] : 'open'
}

function noteText(note: Resource, title: string, status: string): string {
  const { project, group, publish } = note.attributes
  const inGroup = text(group) && `, group ${text(group)}`
  const { prUrl } = object(publish)
  return [
    title,
    `Note in ${text(project)}${inGroup}`,
    `Status ${status}`,
    isString(prUrl) ? `Pull request ${prUrl}` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

/** A `document` resource: a note. The text of the note is not in it. The scope is the project. */
export function documentToRecord(document: Resource, options: RecordOptions = {}): MirrorRecord {
  const a = document.attributes
  const title = text(a.title) || 'Untitled note'
  const group = text(a.group)
  const status = text(a.status, 'draft')
  const owner = related(document, 'owner')
  return {
    connector: CONNECTOR,
    type: 'document',
    id: document.id,
    data: { id: document.id, ...(a as Record<string, Json>), owner: owner ?? null },
    title,
    text: noteText(document, title, status),
    ...filled({
      scope: text(a.project),
      url: noteUrl(options, document.id),
      updatedAt: latest(a.updatedAt, a.createdAt),
    }),
    shared: {
      type: 'work-item',
      title,
      kind: 'note',
      state: noteState(status),
      stateLabel: status,
      ...filled({
        author: userRef(owner),
        labels: group && [group],
        createdAt: iso(a.createdAt),
      }),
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
