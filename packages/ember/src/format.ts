// Pure functions that turn the data of Biscuit into text for people. No Ember import.
import { isArray, isPlainObject, isString } from '@sindresorhus/is'
import type { ConnectionKind, ConnectionStatus, Risk, SyncState } from '@biscuit-ts/core'
import { ConnectionState } from '@biscuit-ts/worker/lifecycle'

// ───────────────────────────── lifecycle ─────────────────────────────

/** A label for each status. The type makes a new status a compile error here. */
export const STATUS_LABELS: Readonly<Record<ConnectionStatus, string>> = {
  connecting: 'Connecting',
  backfill: 'Backfill',
  live: 'Live',
  degraded: 'Degraded',
  'needs-reauth': 'Needs reconnect',
  removed: 'Removed',
}

export const STATUS_HINTS: Readonly<Record<ConnectionStatus, string>> = {
  connecting: 'The grant is not complete yet.',
  backfill: 'The first copy of the history is in progress.',
  live: 'The mirror is current.',
  degraded: 'A sync failed several times. The worker tries again.',
  'needs-reauth': 'The service refused the grant. Connect again to continue.',
  removed: 'This connection is removed.',
}

export interface LifecycleStep {
  readonly status: ConnectionStatus
  readonly label: string
  readonly hint: string
}

/**
 * The states of the shared lifecycle machine, in its order. The list comes from
 * `ConnectionState` of `@biscuit-ts/worker/lifecycle`, so the panel cannot show a state that
 * the worker does not have. A state with no label here gets the label of the machine.
 */
export function lifecycleSteps(): readonly LifecycleStep[] {
  return (ConnectionState.values as ConnectionState[]).map(state => {
    const status = state.value as ConnectionStatus
    return {
      status,
      label: STATUS_LABELS[status] ?? state.label,
      hint: STATUS_HINTS[status] ?? '',
    }
  })
}

export function statusLabel(status: ConnectionStatus): string {
  return STATUS_LABELS[status] ?? ConnectionState.valueFor(status)?.label ?? status
}

export function kindLabel(kind: ConnectionKind): string {
  return kind === 'user' ? 'Person' : 'Bot or install'
}

// ───────────────────────────── sync ─────────────────────────────

export type SyncIssue =
  | { readonly kind: 'none' }
  | { readonly kind: 'failed'; readonly failures: number; readonly message: string }
  | { readonly kind: 'rate-limited'; readonly until: string }

const FAILED = /^failed (\d+) times?: ([\s\S]*)$/
const LIMITED = /^rate-limited until (\S+)$/

/**
 * Reads `SyncState.error`. The worker keeps two facts in that text: the count of failures in a
 * row (`failed 3 times: <message>`) and a rate-limit wait (`rate-limited until <ISO time>`).
 * Other text counts as one failure.
 */
export function parseSyncIssue(error: string | undefined): SyncIssue {
  if (error === undefined || error === '') return { kind: 'none' }
  const limited = LIMITED.exec(error)
  if (limited?.[1] !== undefined && !Number.isNaN(Date.parse(limited[1]))) {
    return { kind: 'rate-limited', until: limited[1] }
  }
  const failed = FAILED.exec(error)
  if (failed) return { kind: 'failed', failures: Number(failed[1]), message: failed[2] ?? '' }
  return { kind: 'failed', failures: 1, message: error }
}

/** `about 14 minutes`, `about 2 hours`, `less than a minute`. `undefined` when the time passed. */
export function waitText(until: string, now: number): string | undefined {
  const ms = Date.parse(until) - now
  if (Number.isNaN(ms) || ms <= 0) return undefined
  const minutes = Math.round(ms / 60_000)
  if (minutes < 1) return 'less than a minute'
  if (minutes < 90) return `about ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`
  const hours = Math.round(minutes / 60)
  return `about ${hours} hours`
}

export interface SyncRow {
  readonly resource: string
  readonly phase: SyncState['phase']
  readonly phaseLabel: string
  readonly records: number
  readonly lastRunAt?: string
  readonly nextRunAt?: string
  readonly issue: SyncIssue
  /** The text of the issue for a person. Empty when there is none. */
  readonly issueText: string
  /** Set for a rate-limit wait: the ISO time when it ends. */
  readonly waitUntil?: string
}

/** The issue as a sentence. Empty when there is none. */
function issueTextOf(issue: SyncIssue, now: number): string {
  if (issue.kind === 'none') return ''
  if (issue.kind === 'rate-limited') {
    const wait = waitText(issue.until, now)
    return wait
      ? `Waits for the rate limit of the service: ${wait}.`
      : 'Waited for the rate limit of the service. The next run starts soon.'
  }
  const count = issue.failures === 1 ? 'Failed 1 time' : `Failed ${issue.failures} times in a row`
  return issue.message === '' ? `${count}.` : `${count}. Last error: ${issue.message}`
}

export function syncRow(state: Omit<SyncState, 'cursor'>, now: number): SyncRow {
  const { resource, phase, records, lastRunAt, nextRunAt } = state
  const issue = parseSyncIssue(state.error)
  return {
    resource,
    phase,
    phaseLabel: phase === 'backfill' ? 'Backfill' : 'Polling',
    records,
    ...(lastRunAt === undefined ? {} : { lastRunAt }),
    ...(nextRunAt === undefined ? {} : { nextRunAt }),
    issue,
    issueText: issueTextOf(issue, now),
    ...(issue.kind === 'rate-limited' ? { waitUntil: issue.until } : {}),
  }
}

export interface BackfillSummary {
  /** `true` while a resource is in its backfill phase. */
  readonly active: boolean
  readonly resourcesDone: number
  readonly resourcesTotal: number
  readonly records: number
  /** Set only when the host app gave a total. Never a guess. */
  readonly percent?: number
  readonly text: string
}

/**
 * The backfill of a connection. The API gives no total count, so there is no percent unless
 * the host app passes `total` (the count of records that it expects).
 */
export function backfillSummary(
  rows: readonly Pick<SyncRow, 'phase' | 'records'>[],
  total?: number,
): BackfillSummary {
  const resourcesTotal = rows.length
  const resourcesDone = rows.filter(row => row.phase === 'poll').length
  const records = rows.reduce((sum, row) => sum + row.records, 0)
  const active = resourcesDone < resourcesTotal
  const counts = `${resourcesDone} of ${resourcesTotal} started ${
    resourcesTotal === 1 ? 'resource' : 'resources'
  } finished. ${records.toLocaleString('en')} ${records === 1 ? 'record' : 'records'} read.`
  const summary = { active, resourcesDone, resourcesTotal, records }
  if (total === undefined || !Number.isFinite(total) || total <= 0) {
    return {
      ...summary,
      text: `${counts} Progress is not known: the service gives no total.`,
    }
  }
  // 100 only when each backfill is complete: an estimate can be too low.
  const percent = active ? Math.min(99, Math.floor((records / total) * 100)) : 100
  return {
    ...summary,
    percent,
    text: `${counts} ${percent}% of about ${total.toLocaleString('en')}.`,
  }
}

// ───────────────────────────── approvals ─────────────────────────────

export interface RiskInfo {
  readonly risk: Risk
  readonly label: string
  /** A mark before the label, so the risk does not depend on colour. */
  readonly mark: string
  /** A sentence that says what the risk means. Empty for `read` and `write`. */
  readonly warning: string
}

const RISKS: Readonly<Record<Risk, RiskInfo>> = {
  read: { risk: 'read', label: 'Read', mark: '', warning: '' },
  write: { risk: 'write', label: 'Write', mark: '', warning: '' },
  destructive: {
    risk: 'destructive',
    label: 'Destructive',
    mark: '⚠',
    warning: 'This action deletes data or cannot be undone.',
  },
  public: {
    risk: 'public',
    label: 'Public',
    mark: '◉',
    warning: 'Other people will see the result of this action.',
  },
}

export function riskInfo(risk: Risk): RiskInfo {
  return RISKS[risk] ?? { risk, label: String(risk), mark: '', warning: '' }
}

/** Values longer than this are collapsed. */
export const LONG_VALUE = 240
const LONG_LINES = 8

export interface Field {
  readonly name: string
  /** The whole value as plain text. Never HTML. */
  readonly text: string
  readonly isLong: boolean
  /** The start of a long value. */
  readonly preview: string
  /** `true` for an object or a list: shown as indented JSON. */
  readonly isStructured: boolean
}

function textOf(value: unknown): { text: string; isStructured: boolean } {
  if (isString(value)) return { text: value, isStructured: false }
  if (value === undefined) return { text: '', isStructured: false }
  if (isPlainObject(value) || isArray(value)) {
    return { text: JSON.stringify(value, null, 2) ?? '', isStructured: true }
  }
  return { text: JSON.stringify(value) ?? String(value), isStructured: false }
}

function field(name: string, value: unknown): Field {
  const { text, isStructured } = textOf(value)
  const lines = text.split('\n')
  const isLong = text.length > LONG_VALUE || lines.length > LONG_LINES
  const head = lines.slice(0, LONG_LINES).join('\n')
  const preview = isLong ? `${head.length > LONG_VALUE ? head.slice(0, LONG_VALUE) : head}…` : text
  return { name, text, isLong, preview, isStructured }
}

/**
 * The input (or the output) of an action as a list of fields of plain text. An object gives
 * one field for each key. Each other value gives one field with the name `value`.
 */
export function fieldsOf(value: unknown): readonly Field[] {
  if (value === undefined || value === null) return []
  if (isPlainObject(value)) return Object.entries(value).map(([name, part]) => field(name, part))
  return [field('value', value)]
}

// ───────────────────────────── links and the OAuth return ─────────────────────────────

/** The URL when it is `http:` or `https:`. `undefined` for each other scheme, and for no URL. */
export function safeUrl(url: string | undefined): string | undefined {
  if (url === undefined || url === '') return undefined
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : undefined
  } catch {
    return undefined
  }
}

/** The codes that the OAuth callback of the server puts in the URL. */
const RETURN_ERRORS: Readonly<Record<string, string>> = {
  session_mismatch:
    'The sign-in came back to a different browser session. Start the connection again.',
  invalid_input: 'The service sent an answer that is not valid. Start the connection again.',
  refused: 'The connection was refused.',
  upstream: 'The service did not answer. Try again later.',
  not_found: 'The connector was not found.',
  config: 'The connector is not set up on the server. Tell an administrator.',
  internal: 'The server had an error. Try again later.',
}

export type ConnectReturn =
  | { readonly kind: 'none' }
  | { readonly kind: 'connected'; readonly connector: string; readonly connectionId: string }
  | {
      readonly kind: 'error'
      readonly connector: string
      readonly code: string
      readonly message: string
    }

/**
 * Reads the URL that the OAuth callback sent the browser to (`afterConnect`):
 * `?connector=github&connection=<id>` or `?connector=github&error=<code>`.
 * The message of an error comes from a fixed list. Text of the URL is never shown.
 */
export function connectReturn(url: string | URL | undefined): ConnectReturn {
  const params = paramsOf(url)
  const connector = params?.get('connector')
  if (!params || !connector) return { kind: 'none' }
  const code = params.get('error')
  if (code !== null) return returnError(connector, code)
  const connectionId = params.get('connection')
  return connectionId ? { kind: 'connected', connector, connectionId } : { kind: 'none' }
}

/** The query of a URL. `undefined` for no URL, and for a text that is not one. */
function paramsOf(url: string | URL | undefined): URLSearchParams | undefined {
  if (url === undefined || url === '') return undefined
  try {
    return new URL(String(url), 'http://localhost').searchParams
  } catch {
    return undefined
  }
}

function returnError(connector: string, text: string): ConnectReturn {
  const known = Object.hasOwn(RETURN_ERRORS, text)
  return {
    kind: 'error',
    connector,
    code: known ? text : 'unknown',
    message: (known ? RETURN_ERRORS[text] : undefined) ?? 'The connection did not complete.',
  }
}

/** A short text of an error for a person. */
export function errorText(error: unknown): string {
  const message = (error as { message?: unknown } | undefined)?.message
  return isString(message) && message !== '' ? message : 'The request failed.'
}
