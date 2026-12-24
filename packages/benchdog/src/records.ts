// The native types of Benchdog and the pure functions that map them to `MirrorRecord`s.
//
// `scope` is the environment: Benchdog gives a user one role for each environment, so the
// environment decides who can see a flag, a segment, an audit entry or an approval.
//
// No type maps onto a shared type. See the README, "The mirror".
import { isArray, isBoolean, isNumber, isPlainObject, isString } from '@sindresorhus/is'
import type { Change, Json, MirrorRecord, NativeType, RecordRef } from '@biscuit-ts/core'

export const CONNECTOR = 'benchdog'

export const types: readonly NativeType[] = [
  { name: 'environment', title: 'Environment' },
  { name: 'flag', title: 'Flag in an environment' },
  { name: 'segment', title: 'Segment in an environment' },
  { name: 'audit_entry', title: 'Audit entry' },
  { name: 'approval', title: 'Approval request of Benchdog' },
]

export interface RecordOptions {
  /** The URL of the dashboard, for the `url` of a flag. From `connection.meta.dashboardUrl`. */
  readonly dashboardUrl?: string
  /** The time of the change, when an audit entry gives it. */
  readonly updatedAt?: string
}

type Obj = Readonly<Record<string, unknown>>

/** The id of a flag or a segment in the mirror: `<environment>/<key>`. */
export function scopedId(environment: string, key: string): string {
  return `${environment}/${key}`
}

export function ref(type: string, id: string): RecordRef {
  return { connector: CONNECTOR, type, id }
}

function iso(value: unknown): string | undefined {
  if (!isString(value)) return undefined
  const time = Date.parse(value)
  return Number.isNaN(time) ? undefined : new Date(time).toISOString()
}

/** The dashboard URL of a flag: the route `/flags/:key`, as a hash route. */
export function flagUrl(dashboardUrl: string, key: string): string {
  return `${dashboardUrl.replace(/\/+$/, '')}/#/flags/${encodeURIComponent(key)}`
}

/** The state, the type, the owner and the tags of a flag, in words. */
function* flagWords({ enabled, type, owner, tags }: Obj): Generator<string> {
  if (isBoolean(enabled)) yield enabled ? 'enabled' : 'disabled'
  if (isString(type)) yield `type ${type}`
  if (isString(owner)) yield `owner ${owner}`
  if (isArray(tags) && tags.length > 0) yield `tags ${tags.join(', ')}`
}

/** Who gets a flag, in words. */
function* gateWords(gates: Obj): Generator<string> {
  const { percentageOfActors, percentageOfTime, groups } = gates
  if (isNumber(percentageOfActors)) yield `${percentageOfActors}% of actors`
  if (isNumber(percentageOfTime)) yield `${percentageOfTime}% of time`
  if (isArray(groups) && groups.length > 0) yield `groups ${groups.join(', ')}`
}

/** A short line for search: the state of the flag in words. */
function flagText(environment: string, flag: Obj): string {
  const gates = isPlainObject(flag.gates) ? flag.gates : {}
  const head = `Flag ${String(flag.key)} in ${environment}`
  return [head, ...flagWords(flag), ...gateWords(gates)].join('. ')
}

/** One flag of one environment. `flag` is the flag as `GET /environments/{env}/flags` gives it. */
export function flagToRecord(
  environment: string,
  flag: Obj,
  options: RecordOptions = {},
): MirrorRecord {
  const key = String(flag.key)
  return {
    connector: CONNECTOR,
    type: 'flag',
    id: scopedId(environment, key),
    data: { environment, ...(flag as Record<string, Json>) },
    title: key,
    text: flagText(environment, flag),
    scope: environment,
    ...(options.dashboardUrl ? { url: flagUrl(options.dashboardUrl, key) } : {}),
    ...(options.updatedAt ? { updatedAt: options.updatedAt } : {}),
  }
}

/** One segment of one environment: a name and an expression. */
export function segmentToRecord(
  environment: string,
  name: string,
  expression: unknown,
  options: RecordOptions = {},
): MirrorRecord {
  return {
    connector: CONNECTOR,
    type: 'segment',
    id: scopedId(environment, name),
    data: { environment, name, expression: expression as Json },
    title: name,
    text: `Segment ${name} in ${environment}: ${JSON.stringify(expression)}`,
    scope: environment,
    ...(options.updatedAt ? { updatedAt: options.updatedAt } : {}),
  }
}

/** Each flag and each segment of a flag set (`GET /environments/{env}/flags`). */
export function flagSetToRecords(
  environment: string,
  flagSet: unknown,
  options: RecordOptions = {},
): MirrorRecord[] {
  if (!isPlainObject(flagSet)) return []
  const records: MirrorRecord[] = []
  const flags = isPlainObject(flagSet.flags) ? flagSet.flags : {}
  for (const [key, flag] of Object.entries(flags)) {
    if (isPlainObject(flag)) records.push(flagToRecord(environment, { ...flag, key }, options))
  }
  const segments = isPlainObject(flagSet.segments) ? flagSet.segments : {}
  for (const [name, expression] of Object.entries(segments)) {
    records.push(segmentToRecord(environment, name, expression, options))
  }
  return records
}

/** `true` for a value with the fields of an audit entry that the connector needs. */
export function isAuditEntry(value: unknown): value is Obj & {
  seq: number
  environment: string
  action: string
} {
  return (
    isPlainObject(value) &&
    Number.isInteger(value.seq) &&
    isString(value.environment) &&
    value.environment !== '' &&
    isString(value.action)
  )
}

/** The flag or the segment that an entry names. */
function targetOf({ flag, segment }: Obj): string {
  if (isString(flag)) return flag
  return isString(segment) ? segment : ''
}

function reasonText({ reason }: Obj): string {
  return isString(reason) && reason !== '' ? `. Reason: ${reason}` : ''
}

/** One line for a person: who, what, where, why. The same words as `describeEntry` of Benchdog. */
export function describeEntry(entry: Obj): string {
  const actor = isPlainObject(entry.actor) ? entry.actor : {}
  const who = isString(actor.name) ? actor.name : String(actor.id ?? 'unknown')
  const what = targetOf(entry)
  return `${who}: ${String(entry.action)} ${what} in ${String(entry.environment)}${reasonText(entry)}`
}

/** One entry of the audit hash chain. The id is `<environment>/<seq>`. */
export function auditEntryToRecord(entry: Obj): MirrorRecord {
  const environment = String(entry.environment)
  const what = targetOf(entry)
  const at = iso(entry.at)
  return {
    connector: CONNECTOR,
    type: 'audit_entry',
    id: scopedId(environment, String(entry.seq)),
    data: entry as Json,
    title: `${String(entry.action)} ${what}`.trim(),
    text: describeEntry(entry),
    scope: environment,
    ...(at ? { updatedAt: at } : {}),
  }
}

/** The operation and the target that an approval asks for. */
function wantedChange(change: Obj): [operation: string, target: string] {
  const { operation, kind, key, name } = change
  const flag = isPlainObject(change.flag) ? change.flag.key : undefined
  const target = [key, flag, name].find(isString) ?? ''
  return [isString(operation) ? operation : String(kind ?? 'change'), target]
}

/**
 * An approval request of Benchdog. The OpenAPI document says `change` is
 * `{ operation, key, body }`. The code stores `{ kind, flag | key | name }`. Both are read.
 */
export function approvalToRecord(approval: Obj): MirrorRecord {
  const environment = String(approval.environment)
  const [operation, target] = wantedChange(isPlainObject(approval.change) ? approval.change : {})
  const at = iso(approval.requestedAt)
  return {
    connector: CONNECTOR,
    type: 'approval',
    id: String(approval.id),
    data: approval as Json,
    title: `${operation} ${target}`.trim(),
    text: `${String(approval.requestedBy)} asks for ${operation} ${target} in ${environment} (${String(approval.state)})${reasonText(approval)}`,
    scope: environment,
    ...(at ? { updatedAt: at } : {}),
  }
}

/** An environment. Its scope is its own name. */
export function environmentToRecord(environment: Obj): MirrorRecord {
  const name = String(environment.name)
  return {
    connector: CONNECTOR,
    type: 'environment',
    id: name,
    data: environment as Json,
    title: name,
    text: `Environment ${name}${environment.protected === true ? ' (protected: a change needs an approval)' : ''}`,
    scope: name,
  }
}

/** The change of a flag: the new flag, a delete, or a new read. */
function flagChange(entry: Obj, environment: string, key: string, options: RecordOptions): Change {
  if (isPlainObject(entry.after)) {
    return { op: 'upsert', record: flagToRecord(environment, { ...entry.after, key }, options) }
  }
  const gone = entry.action === 'flag.delete' || isPlainObject(entry.before)
  return { op: gone ? 'delete' : 'refetch', ref: ref('flag', scopedId(environment, key)) }
}

/** The change of a segment: the new expression, or a delete. */
function segmentChange(
  { after }: Obj,
  environment: string,
  name: string,
  options: RecordOptions,
): Change {
  if (!isPlainObject(after) || !('expression' in after)) {
    return { op: 'delete', ref: ref('segment', scopedId(environment, name)) }
  }
  return {
    op: 'upsert',
    record: segmentToRecord(environment, name, after.expression, options),
  }
}

/**
 * The changes of the mirror that one audit entry gives: the affected flag or segment.
 *
 * - An entry with `after` holds the new flag (or `{ expression }` of a segment): an upsert.
 * - `flag.delete` and `segment.delete`, or an entry with `before` and no `after`: a delete.
 * - Any other entry that names a flag: a `refetch`, so the worker reads the flag again.
 */
export function entryChanges(entry: unknown, options: RecordOptions = {}): Change[] {
  if (!isAuditEntry(entry)) return []
  const { environment, flag, segment } = entry
  const updatedAt = iso(entry.at)
  const recordOptions = { ...options, ...(updatedAt ? { updatedAt } : {}) }
  if (isString(flag) && flag !== '') return [flagChange(entry, environment, flag, recordOptions)]
  if (!isString(segment) || segment === '') return []
  return [segmentChange(entry, environment, segment, recordOptions)]
}
