// The names that the server and the browser must agree on: room names, resource types and
// resource ids. This file has no import, so a browser bundle can use it:
//
//   import { roomName, resourceType } from '@biscuit-ts/dovetail/names'
//
// `@biscuit-ts/millwork` and the Ember addon use the same functions for their schemas.

/** Each Biscuit room name starts with this. */
export const ROOM_PREFIX = 'biscuit/'
/** The last part of the room of the records that have no scope. */
export const ALL_SCOPES = 'all'
/** Each Biscuit resource type starts with this. */
export const TYPE_PREFIX = 'biscuit-'

export interface RoomParts {
  readonly tenant: string
  readonly connector: string
  /** `undefined`: the room of the records with no scope. */
  readonly scope?: string
}

/** The parts of a record that the names need. A `MirrorRecord` and a `RecordRef` fit. */
export interface RecordName {
  readonly connector: string
  readonly type: string
  readonly id: string
}

const SHARED_TYPES = ['person', 'message', 'thread', 'work-item', 'repo', 'event'] as const
export type SharedTypeName = (typeof SHARED_TYPES)[number]

/**
 * The optional fields of each shared type, by name. The default shared resource of `liveMirror`
 * sends `null` for each one that a record does not have. A client that merges a pushed resource
 * (WarpDrive) then clears the field, and does not keep a stale value.
 *
 * Keep it equal to the shared types of `@biscuit-ts/core` (`Person`, `Message`, `Thread`,
 * `WorkItem`, `Repo`, `CalendarEvent`). A required field is not in the list: it is always sent.
 */
export const SHARED_OPTIONAL_FIELDS: Readonly<Record<SharedTypeName, readonly string[]>> = {
  person: ['handle', 'email', 'avatarUrl', 'bot'],
  message: ['author', 'thread', 'sentAt'],
  thread: ['title', 'container', 'author', 'startedAt', 'resolved'],
  'work-item': [
    'body',
    'key',
    'stateLabel',
    'author',
    'assignees',
    'repo',
    'labels',
    'createdAt',
    'closedAt',
  ],
  repo: ['fullName', 'description', 'private', 'defaultBranch'],
  event: [
    'title',
    'description',
    'allDay',
    'timeZone',
    'location',
    'meetingUrl',
    'organizer',
    'attendees',
    'calendar',
    'uid',
    'recurrence',
    'series',
    'occurrenceId',
  ],
}

/** The fields of each shared type that each record has. */
export const SHARED_REQUIRED_FIELDS: Readonly<Record<SharedTypeName, readonly string[]>> = {
  person: ['name'],
  message: ['body'],
  thread: [],
  'work-item': ['title', 'state', 'kind'],
  repo: ['name'],
  event: ['start', 'end', 'status', 'transparency'],
}

function encodePart(part: string): string {
  // `encodeURIComponent` keeps these, and the room name uses `/` and `:` as separators only.
  return encodeURIComponent(part).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16)}`)
}

function decodePart(part: string): string | undefined {
  try {
    const text = decodeURIComponent(part)
    // Only the one spelling that `roomName` writes is valid, so one room has one name.
    return encodePart(text) === part || (text === ALL_SCOPES && part === '%61ll') ? text : undefined
  } catch {
    return undefined
  }
}

function scopePart(scope: string | undefined): string {
  if (scope === undefined || scope === '') return ALL_SCOPES
  // A scope with the name "all" must not be the room of the records with no scope.
  return scope === ALL_SCOPES ? '%61ll' : encodePart(scope)
}

/**
 * The room of a tenant, a connector and a scope: `biscuit/<tenant>/<connector>:<scope>`.
 * With no scope the last part is `all`. Each part is URL-encoded.
 */
export function roomName(tenant: string, connector: string, scope?: string): string {
  if (tenant === '' || connector === '') {
    throw new Error('A Biscuit room needs a tenant and a connector.')
  }
  return `${ROOM_PREFIX}${encodePart(tenant)}/${encodePart(connector)}:${scopePart(scope)}`
}

export function isBiscuitRoom(room: string): boolean {
  return room.startsWith(ROOM_PREFIX)
}

/** Reads a room name. `undefined` for a name that `roomName` did not write. */
export function parseRoomName(room: string): RoomParts | undefined {
  if (!isBiscuitRoom(room)) return undefined
  const match = /^([^/:]+)\/([^/:]+):([^/:]+)$/.exec(room.slice(ROOM_PREFIX.length))
  if (!match) return undefined
  const [tenant, connector, scope] = match.slice(1).map(part => decodePart(part))
  if (tenant === undefined || connector === undefined) return undefined
  if (match[3] === ALL_SCOPES) return { tenant, connector }
  return scope === undefined ? undefined : { tenant, connector, scope }
}

/** Lower case words with `-` between them: `pull_request` and `pullRequest` give `pull-request`. */
export function dasherize(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

/**
 * The JSON:API and WarpDrive type of a native record:
 * `biscuit-<connector>-<type>`, for example `biscuit-github-pull-request`.
 */
export function resourceType(connector: string, type: string): string {
  return `${TYPE_PREFIX}${dasherize(connector)}-${dasherize(type)}`
}

/** The type of a shared record: `biscuit-work-item`, `biscuit-person`, … */
export function sharedResourceType(shared: SharedTypeName): string {
  return `${TYPE_PREFIX}${shared}`
}

/** Each shared resource type. */
export const SHARED_RESOURCE_TYPES: readonly string[] = SHARED_TYPES.map(sharedResourceType)

/** The id of a native resource: the id of the record in the service. */
export function resourceId(record: RecordName): string {
  return record.id
}

/**
 * The id of a shared resource. Records of two connectors can have the same id, so the id has
 * the connector and the native type: `github:pull_request:42`.
 */
export function sharedResourceId(record: RecordName): string {
  return `${record.connector}:${record.type}:${record.id}`
}

/** Reads the id of a shared resource. */
export function parseSharedResourceId(id: string): RecordName | undefined {
  const match = /^([^:]+):([^:]+):(.+)$/s.exec(id)
  return match ? { connector: match[1] ?? '', type: match[2] ?? '', id: match[3] ?? '' } : undefined
}

/**
 * JSON:API has no attribute with the name `id` or `type`. A native field with one of these
 * names gets this name in the attributes.
 */
export const RENAMED_ATTRIBUTES: Readonly<Record<string, string>> = {
  id: 'nativeId',
  type: 'nativeType',
}

/** The name of a native field in the attributes of a resource. */
export function attributeName(field: string): string {
  return Object.hasOwn(RENAMED_ATTRIBUTES, field) ? (RENAMED_ATTRIBUTES[field] as string) : field
}
