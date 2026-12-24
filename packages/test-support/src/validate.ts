// Checks of the shapes that a connector gives the runtime: records and changes.
import {
  isArray,
  isBoolean,
  isFunction,
  isInfinite,
  isNan,
  isPlainObject,
  isString,
} from '@sindresorhus/is'
import type { Connector, SharedType } from '@biscuit-ts/core'

const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/
const SHARED_TYPES = new Set<string>(['person', 'message', 'thread', 'work-item', 'repo', 'event'])
const WORK_STATES = new Set(['open', 'in-progress', 'done', 'cancelled'])
const EVENT_STATUSES = new Set(['confirmed', 'tentative', 'cancelled'])
const TRANSPARENCIES = new Set(['busy', 'free'])
const ATTENDEE_RESPONSES = new Set(['needs-action', 'accepted', 'declined', 'tentative'])
const ATTENDEE_ROLES = new Set(['required', 'optional', 'resource'])
const DATE = /^\d{4}-\d{2}-\d{2}$/
const FLOATING = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?$/
/** The shared types whose records must have `text` by default. */
export const SEARCHABLE_SHARED: readonly SharedType[] = ['message', 'work-item']

export function isIsoDate(value: unknown): value is string {
  return isString(value) && ISO_DATE.test(value) && !Number.isNaN(Date.parse(value))
}

/** The form of a time of an event: a time with a zone, a date, or a floating time. */
function eventTimeForm(value: unknown): 'time' | 'date' | 'floating' | undefined {
  if (!isString(value)) return undefined
  if (isIsoDate(value)) return 'time'
  if (DATE.test(value)) return Number.isNaN(Date.parse(value)) ? undefined : 'date'
  return FLOATING.test(value) && !Number.isNaN(Date.parse(`${value}Z`)) ? 'floating' : undefined
}

function isRef(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    isString(value.connector) &&
    value.connector !== '' &&
    isString(value.type) &&
    value.type !== '' &&
    isString(value.id) &&
    value.id !== ''
  )
}

function isJson(value: unknown): boolean {
  try {
    const text = JSON.stringify(value)
    if (text === undefined) return false
    // A value that changes in JSON (a Date, `undefined` in a list) is not plain JSON.
    return JSON.stringify(JSON.parse(text)) === text && !changesInJson(value)
  } catch {
    return false
  }
}

/** `true` for a value that JSON drops or writes as another value. A key with no value is good. */
function changesInJson(value: unknown): boolean {
  if (isArray(value)) return value.some(item => item === undefined || changesInJson(item))
  if (isPlainObject(value)) return Object.values(value).some(changesInJson)
  if (value instanceof Date || value instanceof Map || value instanceof Set) return true
  return isFunction(value) || isNan(value) || isInfinite(value)
}

type Shared = Readonly<Record<string, unknown>>

const json = (value: unknown): string => JSON.stringify(value)

/** A field that must have a text. */
function textProblem(shared: Shared, key: string): string[] {
  return isString(shared[key]) && shared[key] !== '' ? [] : [`\`shared.${key}\` is missing`]
}

/** A field that can have an ISO time. */
function dateProblem(shared: Shared, key: string): string[] {
  const value = shared[key]
  if (value === undefined || isIsoDate(value)) return []
  return [`\`shared.${key}\` must be an ISO time, got ${json(value)}`]
}

/** A field that can have a record ref. */
function refProblem(shared: Shared, key: string): string[] {
  const value = shared[key]
  return value === undefined || isRef(value) ? [] : [`\`shared.${key}\` must be a record ref`]
}

/** A field that must have one of the words. */
function wordProblem(shared: Shared, key: string, words: Set<string>, message: string): string[] {
  const value = shared[key]
  return isString(value) && words.has(value) ? [] : [message]
}

function messageProblems(shared: Shared): string[] {
  return [
    ...(isString(shared.body) ? [] : ['`shared.body` is missing']),
    ...dateProblem(shared, 'sentAt'),
    ...refProblem(shared, 'author'),
    ...refProblem(shared, 'thread'),
  ]
}

function workItemProblems(shared: Shared): string[] {
  const { assignees } = shared
  const state = '`shared.state` must be open, in-progress, done or cancelled'
  const known = assignees === undefined || (isArray(assignees) && assignees.every(isRef))
  return [
    ...textProblem(shared, 'title'),
    ...textProblem(shared, 'kind'),
    ...wordProblem(shared, 'state', WORK_STATES, state),
    ...dateProblem(shared, 'createdAt'),
    ...dateProblem(shared, 'closedAt'),
    ...refProblem(shared, 'author'),
    ...refProblem(shared, 'repo'),
    ...(known ? [] : ['`shared.assignees` must be a list of record refs']),
  ]
}

function sharedProblems(shared: unknown): string[] {
  if (!isPlainObject(shared) || !isString(shared.type) || !SHARED_TYPES.has(shared.type)) {
    return ['`shared.type` must be person, message, thread, work-item, repo or event']
  }
  switch (shared.type) {
    case 'message':
      return messageProblems(shared)
    case 'thread':
      return [...dateProblem(shared, 'startedAt'), ...refProblem(shared, 'author')]
    case 'work-item':
      return workItemProblems(shared)
    case 'event':
      return eventProblems(shared)
    default:
      // A person or a repo.
      return textProblem(shared, 'name')
  }
}

function eventTimeProblem(shared: Shared, key: string): string[] {
  if (eventTimeForm(shared[key])) return []
  return [
    `\`shared.${key}\` must be an ISO time, a date or a floating time, got ${json(shared[key])}`,
  ]
}

/** The start and the end have one form, and an event with dates is an event of whole days. */
function eventSpanProblems(shared: Shared): string[] {
  const start = eventTimeForm(shared.start)
  const end = eventTimeForm(shared.end)
  const out = [...eventTimeProblem(shared, 'start'), ...eventTimeProblem(shared, 'end')]
  if (!start || !end) return out
  if (start !== end) out.push('`shared.start` and `shared.end` must have the same form')
  if ((shared.allDay === true) !== (start === 'date' && end === 'date')) {
    out.push('`shared.allDay` is true only when `shared.start` is a date')
  }
  return out
}

function isParty(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value) && (value.person === undefined || isRef(value.person))
}

function isAttendee(value: unknown): boolean {
  if (!isParty(value)) return false
  const { response, role } = value
  if (!isString(response) || !ATTENDEE_RESPONSES.has(response)) return false
  return role === undefined || (isString(role) && ATTENDEE_ROLES.has(role))
}

/** The organizer and the attendees. */
function partyProblems({ organizer, attendees }: Shared): string[] {
  const out: string[] = []
  if (organizer !== undefined && !isParty(organizer)) {
    out.push('`shared.organizer.person` must be a record ref')
  }
  if (attendees !== undefined && !(isArray(attendees) && attendees.every(isAttendee))) {
    out.push('`shared.attendees` must be a list of attendees, each with a `response`')
  }
  return out
}

/** `true` for no rule, and for a rule that starts with its frequency. */
function isRule(rule: unknown): boolean {
  return rule === undefined || (isString(rule) && rule.startsWith('FREQ='))
}

/** `true` for no list, and for a list of times. */
function areEventTimes(list: unknown): boolean {
  if (list === undefined) return true
  return isArray(list) && list.every(item => eventTimeForm(item) !== undefined)
}

function recurrenceProblems(recurrence: unknown): string[] {
  if (recurrence === undefined) return []
  if (!isPlainObject(recurrence)) return ['`shared.recurrence` must be an object']
  const out: string[] = []
  if (!isRule(recurrence.rule)) {
    out.push('`shared.recurrence.rule` must be an RFC 5545 rule that starts with `FREQ=`')
  }
  for (const key of ['dates', 'exceptions']) {
    if (!areEventTimes(recurrence[key])) {
      out.push(`\`shared.recurrence.${key}\` must be a list of times in the form of \`start\``)
    }
  }
  return out
}

function eventProblems(shared: Shared): string[] {
  const status = '`shared.status` must be confirmed, tentative or cancelled'
  const transparency = '`shared.transparency` must be busy or free'
  return [
    ...eventSpanProblems(shared),
    ...(shared.occurrenceId === undefined ? [] : eventTimeProblem(shared, 'occurrenceId')),
    ...wordProblem(shared, 'status', EVENT_STATUSES, status),
    ...wordProblem(shared, 'transparency', TRANSPARENCIES, transparency),
    ...refProblem(shared, 'calendar'),
    ...refProblem(shared, 'series'),
    ...partyProblems(shared),
    ...recurrenceProblems(shared.recurrence),
  ]
}

export interface RecordCheckOptions {
  /** The native types that the record can have. Default: each type of the connector. */
  readonly types?: readonly string[]
  /** The native types whose records need `text`. Default: types that map onto message or work-item. */
  readonly searchableTypes?: readonly string[]
}

type Fields = Readonly<Record<string, unknown>>
type Types = Connector['types']

/** The connector, the id and the type of a record. */
function identityProblems(
  record: Fields,
  connector: Pick<Connector, 'id' | 'types'>,
  { types }: RecordCheckOptions,
): string[] {
  const { id, type } = record
  const out: string[] = []
  if (record.connector !== connector.id) {
    out.push(`\`connector\` must be "${connector.id}", got ${json(record.connector)}`)
  }
  if (!isString(id) || id === '') out.push('`id` must be a string that is not empty')
  return [...out, ...typeProblems(type, connector, types)]
}

/** The type must be one of the connector, and one of the types that the caller expects. */
function typeProblems(
  type: unknown,
  connector: Pick<Connector, 'types'>,
  types: readonly string[] | undefined,
): string[] {
  if (!isString(type) || !nativeType(connector.types, type)) {
    return [`\`type\` ${json(type)} is not in \`connector.types\``]
  }
  if (!types || types.includes(type)) return []
  return [`\`type\` "${type}" is not one of ${types.join(', ')}`]
}

function nativeType(types: Types, name: unknown): Types[number] | undefined {
  return types.find(type => type.name === name)
}

function isWebUrl(url: unknown): boolean {
  return isString(url) && /^https?:\/\/\S+$/.test(url) && URL.canParse(url)
}

/** The data of a record, and its texts. */
function contentProblems(record: Fields): string[] {
  const { data } = record
  const out = data === undefined || !isJson(data) ? ['`data` must be plain JSON'] : []
  for (const key of ['text', 'title', 'scope']) {
    if (record[key] !== undefined && !isString(record[key])) out.push(`\`${key}\` must be a string`)
  }
  return out
}

/** The fields that each record can have. */
function fieldProblems(record: Fields): string[] {
  const { url, updatedAt, deleted } = record
  const out = contentProblems(record)
  if (url !== undefined && !isWebUrl(url)) {
    out.push('`url` must be an absolute http or https URL')
  }
  if (updatedAt !== undefined && !isIsoDate(updatedAt)) {
    out.push(`\`updatedAt\` must be an ISO time, got ${json(updatedAt)}`)
  }
  if (deleted !== undefined && !isBoolean(deleted)) out.push('`deleted` must be a boolean')
  return out
}

/** The shared record must be the one that the native type declares. */
function declaredProblems({ name, shared }: Types[number], record: Fields): string[] {
  const type = isPlainObject(record.shared) ? record.shared.type : undefined
  const out: string[] = []
  if (shared !== undefined && type !== shared) {
    const got = type === undefined ? 'no shared record' : `shared type "${String(type)}"`
    out.push(`the type "${name}" declares \`shared: '${shared}'\`, but the record has ${got}`)
  }
  if (shared === undefined && record.shared !== undefined) {
    out.push(`the type "${name}" declares no shared type, but the record has one`)
  }
  return out
}

/** `true` when a search must find the records of this type. */
function isSearchable({ name, shared }: Types[number], options: RecordCheckOptions): boolean {
  return (
    options.searchableTypes?.includes(name) ??
    (shared !== undefined && SEARCHABLE_SHARED.includes(shared))
  )
}

/** A record that a search must find needs a text. */
function searchProblems(
  native: Types[number],
  { text }: Fields,
  options: RecordCheckOptions,
): string[] {
  if ((isString(text) && text.trim() !== '') || !isSearchable(native, options)) return []
  return [`\`text\` is missing: the type "${native.name}" is searchable`]
}

/** Returns what is wrong with a `MirrorRecord` of a connector. Empty: all good. */
export function recordProblems(
  record: unknown,
  connector: Pick<Connector, 'id' | 'types'>,
  options: RecordCheckOptions = {},
): string[] {
  if (!isPlainObject(record)) return ['the record is not an object']
  const out = [...identityProblems(record, connector, options), ...fieldProblems(record)]
  if (record.deleted === true) return out

  if (record.shared !== undefined) out.push(...sharedProblems(record.shared))
  const native = nativeType(connector.types, record.type)
  if (!native) return out
  return [...out, ...declaredProblems(native, record), ...searchProblems(native, record, options)]
}

/** The ref of a `delete` or a `refetch` change. */
function targetProblems(
  op: string,
  ref: unknown,
  connector: Pick<Connector, 'id' | 'types'>,
): string[] {
  if (!isRef(ref)) return [`a ${op} change needs a \`ref\` with connector, type and id`]
  const out: string[] = []
  const target = ref as { connector: string; type: string }
  if (target.connector !== connector.id) out.push(`\`ref.connector\` must be "${connector.id}"`)
  if (!nativeType(connector.types, target.type)) {
    out.push(`\`ref.type\` "${target.type}" is not in \`connector.types\``)
  }
  return out
}

/** Returns what is wrong with a `Change` of a connector. Empty: all good. */
export function changeProblems(
  change: unknown,
  connector: Pick<Connector, 'id' | 'types'>,
  options: RecordCheckOptions = {},
): string[] {
  if (!isPlainObject(change)) return ['the change is not an object']
  if (change.op === 'upsert') return recordProblems(change.record, connector, options)
  if (change.op === 'delete' || change.op === 'refetch') {
    return targetProblems(change.op, change.ref, connector)
  }
  return [`\`op\` must be upsert, delete or refetch, got ${JSON.stringify(change.op)}`]
}

/** A short name of a record or a change, for a failure message. */
export function describeChange(change: unknown): string {
  if (!isPlainObject(change)) return 'change'
  const target = (change.op === 'upsert' ? change.record : change.ref) as
    { type?: unknown; id?: unknown } | undefined
  return `${String(change.op)} ${String(target?.type)}/${String(target?.id)}`
}

const headerText = (headers: Headers): string =>
  [...headers].map(([key, item]) => `${key}: ${item}`).join('\n')

/** The text of a value and of an error, for a scan for secrets. */
export function scanText(value: unknown, depth = 0): string {
  if (depth > 6) return ''
  if (value instanceof Error) {
    const error = value as Error & { details?: unknown }
    return [
      error.name,
      error.message,
      error.stack ?? '',
      scanText(error.details, depth + 1),
      scanText(error.cause, depth + 1),
      scanText({ ...error }, depth + 1),
    ].join('\n')
  }
  if (isString(value)) return value
  if (value instanceof Headers) return headerText(value)
  try {
    return (
      JSON.stringify(value, (_key, item: unknown) =>
        item instanceof Error || item instanceof Headers ? scanText(item, depth + 1) : item,
      ) ?? ''
    )
  } catch {
    return String(value)
  }
}

/** `true` when the value, or an error, holds one of the secrets. */
export function holdsSecret(value: unknown, secrets: readonly string[]): boolean {
  const text = scanText(value)
  return secrets.some(secret => textHolds(text, secret))
}

/**
 * `true` when the text holds the secret. JSON writes a line break or a quote in another way, and
 * an error in a value is JSON in JSON, so each of these forms counts.
 */
export function textHolds(text: string, secret: string): boolean {
  if (secret === '') return false
  let form = secret
  for (let level = 0; level < 4; level += 1) {
    if (text.includes(form)) return true
    form = JSON.stringify(form).slice(1, -1)
  }
  return false
}
