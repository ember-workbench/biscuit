// Sync. The audit log of an environment is the change feed of Benchdog:
// `GET /environments/{env}/audit?before&limit` gives the entries newest first, and `next` is the
// `before` value of the next (older) page. Each entry has a `seq` that grows by one.
//
// - `environments`: one read of `GET /environments`.
// - `flags`: the backfill reads the flag set of each environment. A poll reads the audit entries
//   after the last `seq` and applies the flag or the segment of each entry (`entryChanges`).
// - `audit`: the backfill reads the audit history of each environment, back to `backfillDays`.
//   A poll reads the entries after the last `seq`.
// - `approvals`: each pull reads the pending approval requests of each environment.
import { isArray, isNumber, isPlainObject, isString } from '@sindresorhus/is'
import {
  BiscuitError,
  isBiscuitError,
  type Change,
  type MirrorRecord,
  type SyncContext,
  type SyncPage,
  type SyncResource,
} from '@biscuit-ts/core'
import {
  approvalToRecord,
  auditEntryToRecord,
  entryChanges,
  environmentToRecord,
  flagSetToRecords,
  flagToRecord,
  isAuditEntry,
  ref,
  segmentToRecord,
  type RecordOptions,
} from './records.js'

/** The default of the setting `backfillDays`: how far back the audit backfill reads. */
export const DEFAULT_BACKFILL_DAYS = 90
/** The default of the setting `auditPageSize`. Benchdog allows 1 to 500. */
export const DEFAULT_AUDIT_PAGE_SIZE = 200
/** The most pages of new audit entries that one poll of one environment reads. */
export const MAX_TAIL_PAGES = 20

type Entry = Readonly<Record<string, unknown>> & {
  seq: number
  environment: string
  action: string
}

interface State {
  readonly phase: 'backfill' | 'poll'
  /** The environments of this pass. */
  readonly envs?: readonly string[]
  readonly index?: number
  /** The newest `seq` that the mirror has, for each environment. */
  readonly seqs: Readonly<Record<string, number>>
  /** The audit backfill: the `before` value of the next page of the current environment. */
  readonly before?: number
}

/** The value of a cursor. `undefined`: it is not JSON. */
function parsed(cursor: string): unknown {
  try {
    return JSON.parse(cursor) as unknown
  } catch {
    return undefined
  }
}

const isPhase = (phase: unknown): boolean => phase === 'backfill' || phase === 'poll'

function readState(cursor: string | undefined): State | undefined {
  if (cursor === undefined) return undefined
  const value = parsed(cursor)
  if (!isPlainObject(value) || !isPhase(value.phase) || !isPlainObject(value.seqs)) {
    throw new BiscuitError('INVALID_INPUT', 'Benchdog: the sync cursor is not valid.')
  }
  return value as unknown as State
}

/** The newest `seq` that the mirror has. `undefined`: the environment is new. */
function seqOf({ seqs }: State, environment: string): number | undefined {
  return Object.hasOwn(seqs, environment) ? seqs[environment] : undefined
}

function path(...parts: string[]): string {
  return `/${parts.map(part => encodeURIComponent(part)).join('/')}`
}

function recordOptions(context: SyncContext): RecordOptions {
  const { dashboardUrl } = context.connection.meta
  return isString(dashboardUrl) ? { dashboardUrl } : {}
}

function pageSize(context: SyncContext): number {
  const value = context.settings.auditPageSize
  return isNumber(value) && Number.isInteger(value) && value >= 1 && value <= 500
    ? value
    : DEFAULT_AUDIT_PAGE_SIZE
}

/** `true` for an answer that says the token has no access to the environment, or it is gone. */
function noAccess(error: unknown): boolean {
  return isBiscuitError(error, 'UPSTREAM') && (error.status === 403 || error.status === 404)
}

async function listEnvironments(
  context: SyncContext,
): Promise<Readonly<Record<string, unknown>>[]> {
  const { data } = await context.http.request({ url: '/environments' })
  const list = isPlainObject(data) && isArray(data.environments) ? data.environments : []
  return list.filter(
    (item): item is Readonly<Record<string, unknown>> =>
      isPlainObject(item) && isString(item.name) && item.name !== '',
  )
}

async function environmentNames(context: SyncContext): Promise<string[]> {
  return (await listEnvironments(context)).map(environment => String(environment.name))
}

interface AuditPage {
  readonly entries: Entry[]
  readonly next: number | undefined
}

async function auditPage(
  context: SyncContext,
  environment: string,
  query: { before?: number; limit: number },
): Promise<AuditPage> {
  const { data } = await context.http.request({
    url: path('environments', environment, 'audit'),
    query,
  })
  const body = isPlainObject(data) ? data : {}
  return {
    entries: (isArray(body.entries) ? body.entries : []).filter(isAuditEntry),
    next: isNumber(body.next) ? body.next : undefined,
  }
}

/** The newest `seq` of an environment, or 0 for an empty log. */
async function topSeq(context: SyncContext, environment: string): Promise<number> {
  return (await auditPage(context, environment, { limit: 1 })).entries[0]?.seq ?? 0
}

/**
 * The entries with a `seq` above `last`, oldest first. `overflow` is `true` when more than
 * `MAX_TAIL_PAGES` pages are new: the oldest of them are then not in `entries`.
 */
async function tail(
  context: SyncContext,
  environment: string,
  last: number,
): Promise<{ entries: Entry[]; top: number; overflow: boolean }> {
  const limit = pageSize(context)
  const found: Entry[] = []
  let before: number | undefined
  let overflow = false
  for (let pages = 0; ; pages += 1) {
    if (pages >= MAX_TAIL_PAGES) {
      overflow = true
      break
    }
    const page = await auditPage(context, environment, {
      limit,
      ...(before === undefined ? {} : { before }),
    })
    const fresh = page.entries.filter(entry => entry.seq > last)
    found.push(...fresh)
    if (fresh.length < page.entries.length || page.next === undefined) break
    before = page.next
  }
  found.sort((a, b) => a.seq - b.seq)
  return { entries: found, top: Math.max(last, found.at(-1)?.seq ?? 0), overflow }
}

async function flagSetChanges(context: SyncContext, environment: string): Promise<Change[]> {
  const { data } = await context.http.request({ url: path('environments', environment, 'flags') })
  return flagSetToRecords(environment, data, recordOptions(context)).map(record => ({
    op: 'upsert' as const,
    record,
  }))
}

/** The next page of a pass that handles one environment for each page. */
function advance(
  state: State,
  envs: readonly string[],
  index: number,
  changes: Change[],
): SyncPage {
  const seqs = state.seqs
  if (index + 1 >= envs.length) {
    return {
      changes,
      done: true,
      nextPoll: JSON.stringify({ phase: 'poll', seqs } satisfies State),
    }
  }
  return {
    changes,
    done: false,
    cursor: JSON.stringify({ phase: state.phase, envs, index: index + 1, seqs } satisfies State),
  }
}

async function begin(
  context: SyncContext,
  cursor: string | undefined,
): Promise<Required<Pick<State, 'envs' | 'index'>> & State> {
  const state = readState(cursor) ?? { phase: 'backfill' as const, seqs: {} }
  if (state.envs) return { ...state, envs: state.envs, index: state.index ?? 0 }
  return { ...state, envs: await environmentNames(context), index: 0 }
}

// ───────────────────────────── environments ─────────────────────────────

const environments: SyncResource = {
  name: 'environments',
  types: ['environment'],
  pollSeconds: 3600,
  async pull(context) {
    const list = await listEnvironments(context)
    return {
      changes: list.map(environment => ({
        op: 'upsert',
        record: environmentToRecord(environment),
      })),
      done: true,
    }
  },
  async fetch(context, target) {
    const list = await listEnvironments(context)
    const found = list.find(environment => environment.name === target.id)
    return found ? environmentToRecord(found) : undefined
  },
}

// ───────────────────────────── flags and segments ─────────────────────────────

function splitId(id: string): [string, string] | undefined {
  const at = id.indexOf('/')
  return at > 0 && at < id.length - 1 ? [id.slice(0, at), id.slice(at + 1)] : undefined
}

interface News {
  readonly changes: Change[]
  /** The newest `seq` that these changes hold. */
  readonly top: number
}

/** The whole flag set. No change, when the token can read the audit log only. */
async function readableChanges(context: SyncContext, environment: string): Promise<Change[]> {
  try {
    return await flagSetChanges(context, environment)
  } catch (error) {
    return nothingWithNoAccess(error) ?? []
  }
}

/** What changed in an environment after `last`. Each flag and each segment, when it is new. */
async function flagNews(
  context: SyncContext,
  environment: string,
  last: number | undefined,
): Promise<News> {
  if (last === undefined) {
    // A new environment. Read the newest `seq` first: a change between the two reads is
    // then read again by the next poll, and an upsert of the same flag is harmless.
    const top = await topSeq(context, environment)
    return { changes: await readableChanges(context, environment), top }
  }
  const { entries, top, overflow } = await tail(context, environment, last)
  const changes = entries.flatMap(entry => entryChanges(entry, recordOptions(context)))
  if (!overflow) return { changes, top }
  // Too many entries to replay: read the whole flag set. A delete in the part that was
  // not read stays in the mirror until the next backfill.
  return { changes: [...(await readableChanges(context, environment)), ...changes], top }
}

/** For a `catch`: a record that the token cannot read is not there. */
function nothingWithNoAccess(error: unknown): undefined {
  if (noAccess(error)) return undefined
  throw error
}

async function readFlag(
  context: SyncContext,
  environment: string,
  key: string,
): Promise<MirrorRecord | undefined> {
  const url = path('environments', environment, 'flags', key)
  const { data } = await context.http.request({ url })
  if (!isPlainObject(data)) return undefined
  return flagToRecord(environment, { ...data, key }, recordOptions(context))
}

/** No route reads one segment, so this reads the flag set. */
async function readSegment(
  context: SyncContext,
  environment: string,
  key: string,
): Promise<MirrorRecord | undefined> {
  const url = path('environments', environment, 'flags')
  const { data } = await context.http.request({ url })
  const segments = isPlainObject(data) && isPlainObject(data.segments) ? data.segments : {}
  if (!Object.hasOwn(segments, key)) return undefined
  return segmentToRecord(environment, key, segments[key])
}

const flags: SyncResource = {
  name: 'flags',
  types: ['flag', 'segment'],
  // Each poll costs one small audit request for each environment when nothing changed.
  pollSeconds: 60,
  async pull(context, cursor) {
    const state = await begin(context, cursor)
    const environment = state.envs[state.index]
    if (environment === undefined) return advance(state, state.envs, state.index, [])
    const last = seqOf(state, environment)
    const { changes, top } = await flagNews(context, environment, last).catch((error: unknown) => {
      // The token has no role in this environment, or the environment is gone: skip it.
      if (!noAccess(error)) throw error
      return { changes: [], top: last }
    })
    const seqs = top === undefined ? state.seqs : { ...state.seqs, [environment]: top }
    return advance({ ...state, seqs }, state.envs, state.index, changes)
  },
  async fetch(context, target): Promise<MirrorRecord | undefined> {
    const parts = splitId(target.id)
    if (!parts) return undefined
    const read = target.type === 'flag' ? readFlag : readSegment
    return read(context, ...parts).catch(nothingWithNoAccess)
  },
}

// ───────────────────────────── audit entries ─────────────────────────────

function cutoff(context: SyncContext): number {
  const value = context.settings.backfillDays
  const days = isNumber(value) && value >= 0 ? value : DEFAULT_BACKFILL_DAYS
  // 0 means no limit.
  return days === 0 ? Number.NEGATIVE_INFINITY : Date.now() - days * 86_400_000
}

const upsertEntry = (entry: Entry): Change => ({ op: 'upsert', record: auditEntryToRecord(entry) })

/** The state of a pass, with its environments. */
type Pass = Awaited<ReturnType<typeof begin>>

/** The entries that are not older than the age in the settings. One with no time stays. */
function keptEntries(context: SyncContext, entries: readonly Entry[]): Entry[] {
  const oldest = cutoff(context)
  return entries.filter(entry => {
    const at = isString(entry.at) ? Date.parse(entry.at) : Number.NaN
    return Number.isNaN(at) || at >= oldest
  })
}

/** One page of the backfill of an environment: the newest entries first. */
async function auditBackfill(
  context: SyncContext,
  state: Pass,
  environment: string,
): Promise<SyncPage> {
  const { phase, envs, index, before } = state
  const limit = pageSize(context)
  const query = before === undefined ? { limit } : { limit, before }
  const { entries, next } = await auditPage(context, environment, query)
  const kept = keptEntries(context, entries)
  // The first page of an environment gives its newest `seq`.
  const top = before === undefined ? entries[0]?.seq : seqOf(state, environment)
  const seqs = { ...state.seqs, [environment]: top ?? 0 }
  const changes = kept.map(upsertEntry)
  if (next === undefined || kept.length < entries.length) {
    return advance({ ...state, seqs }, envs, index, changes)
  }
  const cursor = JSON.stringify({ phase, envs, index, seqs, before: next } satisfies State)
  return { changes, done: false, cursor }
}

async function auditPull(
  context: SyncContext,
  state: Pass,
  environment: string,
): Promise<SyncPage> {
  const last = seqOf(state, environment)
  // With a `before`, a new environment is in the middle of its backfill.
  if (state.phase !== 'poll' || last === undefined || state.before !== undefined) {
    return auditBackfill(context, state, environment)
  }
  const { entries, top } = await tail(context, environment, last)
  const seqs = { ...state.seqs, [environment]: top }
  return advance({ ...state, seqs }, state.envs, state.index, entries.map(upsertEntry))
}

const audit: SyncResource = {
  name: 'audit',
  types: ['audit_entry'],
  pollSeconds: 60,
  async pull(context, cursor) {
    const state = await begin(context, cursor)
    const environment = state.envs[state.index]
    if (environment === undefined) return advance(state, state.envs, state.index, [])
    try {
      return await auditPull(context, state, environment)
    } catch (error) {
      if (!noAccess(error)) throw error
      return advance(state, state.envs, state.index, [])
    }
  },
  async fetch(context, target) {
    const parts = splitId(target.id)
    const seq = parts ? Number(parts[1]) : Number.NaN
    if (!parts || !Number.isInteger(seq)) return undefined
    try {
      // No route reads one entry. `before` is exclusive, so this gives the entry `seq`.
      const page = await auditPage(context, parts[0], { before: seq + 1, limit: 1 })
      const entry = page.entries.find(candidate => candidate.seq === seq)
      return entry ? auditEntryToRecord(entry) : undefined
    } catch (error) {
      return nothingWithNoAccess(error)
    }
  },
}

// ───────────────────────────── approvals ─────────────────────────────

function pendingOf(cursor: string | undefined): readonly string[] {
  if (cursor === undefined) return []
  const value = parsed(cursor)
  return isPlainObject(value) && isArray(value.pending) ? value.pending.filter(isString) : []
}

type Approval = Readonly<Record<string, unknown>> & { id: string }

const isApproval = (value: unknown): value is Approval =>
  isPlainObject(value) && isString(value.id) && value.id !== ''

/** The open approval requests of an environment. None, when the token has no access to it. */
async function pendingApprovals(context: SyncContext, environment: string): Promise<Approval[]> {
  let data: unknown
  try {
    ;({ data } = await context.http.request({
      url: path('environments', environment, 'approvals'),
    }))
  } catch (error) {
    return nothingWithNoAccess(error) ?? []
  }
  return isPlainObject(data) && isArray(data.approvals) ? data.approvals.filter(isApproval) : []
}

const approvals: SyncResource = {
  name: 'approvals',
  types: ['approval'],
  pollSeconds: 300,
  async pull(context, cursor) {
    const changes: Change[] = []
    const pending: string[] = []
    for (const environment of await environmentNames(context)) {
      for (const approval of await pendingApprovals(context, environment)) {
        changes.push({ op: 'upsert', record: approvalToRecord({ environment, ...approval }) })
        pending.push(approval.id)
      }
    }
    // Benchdog lists only pending requests, and no route reads one request. A request that
    // left the list was decided or it expired: the mirror drops it.
    const now = new Set(pending)
    for (const id of pendingOf(cursor)) {
      if (!now.has(id)) changes.push({ op: 'delete', ref: ref('approval', id) })
    }
    return { changes, done: true, nextPoll: JSON.stringify({ pending }) }
  },
}

export const sync: readonly SyncResource[] = [environments, flags, audit, approvals]
