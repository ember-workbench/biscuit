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

function sharedProblems(shared: unknown): string[] {
  if (!isPlainObject(shared) || !isString(shared.type) || !SHARED_TYPES.has(shared.type)) {
    return ['`shared.type` must be person, message, thread, work-item, repo or event']
  }
  const out: string[] = []
  const text = (key: string): void => {
    if (!isString(shared[key]) || shared[key] === '') {
      out.push(`\`shared.${key}\` is missing`)
    }
  }
  const date = (key: string): void => {
    if (shared[key] !== undefined && !isIsoDate(shared[key])) {
      out.push(`\`shared.${key}\` must be an ISO time, got ${JSON.stringify(shared[key])}`)
    }
  }
  const ref = (key: string): void => {
    if (shared[key] !== undefined && !isRef(shared[key])) {
      out.push(`\`shared.${key}\` must be a record ref`)
    }
  }
  if (shared.type === 'person') text('name')
  if (shared.type === 'message') {
    if (!isString(shared.body)) out.push('`shared.body` is missing')
    date('sentAt')
    ref('author')
    ref('thread')
  }
  if (shared.type === 'thread') {
    date('startedAt')
    ref('author')
  }
  if (shared.type === 'work-item') {
    text('title')
    text('kind')
    if (!isString(shared.state) || !WORK_STATES.has(shared.state)) {
      out.push('`shared.state` must be open, in-progress, done or cancelled')
    }
    date('createdAt')
    date('closedAt')
    ref('author')
    ref('repo')
    if (
      shared.assignees !== undefined &&
      !(isArray(shared.assignees) && shared.assignees.every(isRef))
    ) {
      out.push('`shared.assignees` must be a list of record refs')
    }
  }
  if (shared.type === 'repo') text('name')
  if (shared.type === 'event') out.push(...eventProblems(shared))
  return out
}

function eventProblems(shared: Record<string, unknown>): string[] {
  const out: string[] = []
  const form = (key: string): string | undefined => {
    const found = eventTimeForm(shared[key])
    if (!found) {
      out.push(
        `\`shared.${key}\` must be an ISO time, a date or a floating time, got ${JSON.stringify(shared[key])}`,
      )
    }
    return found
  }
  const start = form('start')
  const end = form('end')
  if (start && end && start !== end)
    out.push('`shared.start` and `shared.end` must have the same form')
  if (start && end && (shared.allDay === true) !== (start === 'date' && end === 'date')) {
    out.push('`shared.allDay` is true only when `shared.start` is a date')
  }
  if (shared.occurrenceId !== undefined) form('occurrenceId')
  if (!isString(shared.status) || !EVENT_STATUSES.has(shared.status)) {
    out.push('`shared.status` must be confirmed, tentative or cancelled')
  }
  if (shared.transparency !== 'busy' && shared.transparency !== 'free') {
    out.push('`shared.transparency` must be busy or free')
  }
  for (const key of ['calendar', 'series']) {
    if (shared[key] !== undefined && !isRef(shared[key])) {
      out.push(`\`shared.${key}\` must be a record ref`)
    }
  }
  const isParty = (value: unknown): value is Record<string, unknown> =>
    isPlainObject(value) && (value.person === undefined || isRef(value.person))
  if (shared.organizer !== undefined && !isParty(shared.organizer)) {
    out.push('`shared.organizer.person` must be a record ref')
  }
  const isAttendee = (value: unknown): boolean =>
    isParty(value) &&
    isString(value.response) &&
    ATTENDEE_RESPONSES.has(value.response) &&
    (value.role === undefined || (isString(value.role) && ATTENDEE_ROLES.has(value.role)))
  if (
    shared.attendees !== undefined &&
    !(isArray(shared.attendees) && shared.attendees.every(isAttendee))
  ) {
    out.push('`shared.attendees` must be a list of attendees, each with a `response`')
  }
  const { recurrence } = shared
  if (recurrence !== undefined) {
    if (!isPlainObject(recurrence)) return [...out, '`shared.recurrence` must be an object']
    if (
      recurrence.rule !== undefined &&
      !(isString(recurrence.rule) && recurrence.rule.startsWith('FREQ='))
    ) {
      out.push('`shared.recurrence.rule` must be an RFC 5545 rule that starts with `FREQ=`')
    }
    for (const key of ['dates', 'exceptions']) {
      const list = recurrence[key]
      if (list !== undefined && !(isArray(list) && list.every(eventTimeForm))) {
        out.push(`\`shared.recurrence.${key}\` must be a list of times in the form of \`start\``)
      }
    }
  }
  return out
}

export interface RecordCheckOptions {
  /** The native types that the record can have. Default: each type of the connector. */
  readonly types?: readonly string[]
  /** The native types whose records need `text`. Default: types that map onto message or work-item. */
  readonly searchableTypes?: readonly string[]
}

/** Returns what is wrong with a `MirrorRecord` of a connector. Empty: all good. */
export function recordProblems(
  record: unknown,
  connector: Pick<Connector, 'id' | 'types'>,
  options: RecordCheckOptions = {},
): string[] {
  if (!isPlainObject(record)) return ['the record is not an object']
  const out: string[] = []
  if (record.connector !== connector.id) {
    out.push(`\`connector\` must be "${connector.id}", got ${JSON.stringify(record.connector)}`)
  }
  if (!isString(record.id) || record.id === '') out.push('`id` must be a string that is not empty')
  const native = connector.types.find(type => type.name === record.type)
  if (!isString(record.type) || !native) {
    out.push(`\`type\` ${JSON.stringify(record.type)} is not in \`connector.types\``)
  } else if (options.types && !options.types.includes(record.type)) {
    out.push(`\`type\` "${record.type}" is not one of ${options.types.join(', ')}`)
  }
  if (record.data === undefined || !isJson(record.data)) out.push('`data` must be plain JSON')
  for (const key of ['text', 'title', 'scope'] as const) {
    if (record[key] !== undefined && !isString(record[key])) out.push(`\`${key}\` must be a string`)
  }
  if (record.url !== undefined) {
    if (
      !isString(record.url) ||
      !/^https?:\/\/\S+$/.test(record.url) ||
      !URL.canParse(record.url)
    ) {
      out.push('`url` must be an absolute http or https URL')
    }
  }
  if (record.updatedAt !== undefined && !isIsoDate(record.updatedAt)) {
    out.push(`\`updatedAt\` must be an ISO time, got ${JSON.stringify(record.updatedAt)}`)
  }
  if (record.deleted !== undefined && !isBoolean(record.deleted)) {
    out.push('`deleted` must be a boolean')
  }
  if (record.deleted === true) return out

  if (record.shared !== undefined) out.push(...sharedProblems(record.shared))
  if (native) {
    const sharedType = isPlainObject(record.shared) ? record.shared.type : undefined
    if (native.shared !== undefined && sharedType !== native.shared) {
      out.push(
        `the type "${native.name}" declares \`shared: '${native.shared}'\`, ` +
          `but the record has ${sharedType === undefined ? 'no shared record' : `shared type "${String(sharedType)}"`}`,
      )
    }
    if (native.shared === undefined && record.shared !== undefined) {
      out.push(`the type "${native.name}" declares no shared type, but the record has one`)
    }
    const searchable =
      options.searchableTypes?.includes(native.name) ??
      (native.shared !== undefined && SEARCHABLE_SHARED.includes(native.shared))
    if (searchable && (!isString(record.text) || record.text.trim() === '')) {
      out.push(`\`text\` is missing: the type "${native.name}" is searchable`)
    }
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
    const { ref } = change
    if (!isRef(ref)) return [`a ${change.op} change needs a \`ref\` with connector, type and id`]
    const out: string[] = []
    const target = ref as { connector: string; type: string }
    if (target.connector !== connector.id) out.push(`\`ref.connector\` must be "${connector.id}"`)
    if (!connector.types.some(type => type.name === target.type)) {
      out.push(`\`ref.type\` "${target.type}" is not in \`connector.types\``)
    }
    return out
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
  if (value instanceof Headers) return [...value].map(([key, item]) => `${key}: ${item}`).join('\n')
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
