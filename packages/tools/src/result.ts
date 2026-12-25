import { isBiscuitError, untrusted, type Approval, type BiscuitErrorCode } from '@biscuit-ts/core'
import is from '@sindresorhus/is'
import { clip } from './schema.js'

export type ToolErrorCode = BiscuitErrorCode | 'INTERNAL'

/** What a tool call returns. `text` goes to the model. `structured` is the same content. */
export interface ToolResult {
  /** `true` for a refusal and for each failure. A pending approval is not an error. */
  readonly isError: boolean
  readonly status: 'done' | 'pending' | 'error'
  /** JSON text for the model, at most `maxResultBytes` long. */
  readonly text: string
  /** The object that `text` holds. */
  readonly structured: Readonly<Record<string, unknown>>
  /** `true` when the output was cut to fit `maxResultBytes`. */
  readonly truncated: boolean
  /** Set when `status` is `error`. */
  readonly code?: ToolErrorCode
  /** Set when `status` is `pending`. */
  readonly approvalId?: string
}

export const DEFAULT_MAX_RESULT_BYTES = 100_000
export const TRUNCATED_MARKER = '[truncated]'
export const REDACTED = '[redacted]'

export const PENDING_MESSAGE =
  'This write did NOT run. It waits for a person to approve it. Do not call the tool again ' +
  'for this write. Do not say that the write happened. Tell the user that it waits for approval.'

const SECRET_KEY =
  /^(access[_-]?token|refresh[_-]?token|id[_-]?token|token|client[_-]?secret|secret|api[_-]?key|password|passwd|authorization|private[_-]?key)$/i

const encoder = new TextEncoder()
export function byteLength(text: string): number {
  return encoder.encode(text).length
}

/**
 * Makes a value safe to send as JSON. It replaces binary data and values that JSON cannot
 * hold. With `redact`, it also replaces each string under a key that names a credential
 * (`token`, `access_token`, `client_secret`, `password`, …).
 */
export function sanitizeOutput(value: unknown, redact = true): unknown {
  // The objects around the current one. One object can be in two places with no circle.
  const parents = new Set<object>()
  const walk = (item: unknown): unknown => {
    if (!is.object(item) || is.function(item)) return plainValue(item)
    if (isBinary(item)) return `[binary data, ${item.byteLength} bytes]`
    // `toJSON` gives null for a date that is not valid. `toISOString` throws.
    if (item instanceof Date) return item.toJSON()
    if (parents.has(item)) return '[circular]'
    parents.add(item)
    const out = is.array(item) ? item.map(walk) : walkFields(item)
    parents.delete(item)
    return out
  }
  const walkFields = (item: object): Record<string, unknown> => {
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(item)) {
      if (entry === undefined) continue
      out[key] = redact && SECRET_KEY.test(key) && is.string(entry) ? REDACTED : walk(entry)
    }
    return out
  }
  return walk(value)
}

/** The JSON form of a value that is not an object. */
function plainValue(item: unknown): unknown {
  if (is.bigint(item)) return item.toString()
  return item === undefined || is.function(item) || is.symbol(item) ? null : item
}

const isBinary = (item: object): item is ArrayBuffer | ArrayBufferView =>
  item instanceof ArrayBuffer || ArrayBuffer.isView(item)

export interface ResultOptions {
  readonly maxResultBytes: number
  readonly redact: boolean
  /** What the agent can do when the output is too long. */
  readonly hint?: string
}

function finish(
  status: ToolResult['status'],
  structured: Record<string, unknown>,
  extra: Partial<ToolResult> = {},
): ToolResult {
  return {
    isError: status === 'error',
    status,
    text: JSON.stringify(structured),
    structured,
    truncated: false,
    ...extra,
  }
}

function cutToBytes(text: string, bytes: number): string {
  // The marker alone can be longer than the limit: then no byte is left, and not less than none.
  const most = Math.max(0, bytes)
  let cut = text.slice(0, most)
  while (byteLength(cut) > most) cut = cut.slice(0, Math.floor(cut.length * 0.9))
  return cut
}

const DEFAULT_HINT =
  'Ask for less: a smaller page size, a filter, or one record in place of a list.'

/** `true` for a text within the limit. `0` turns the limit off. */
const isShort = (text: string, max: number): boolean => !(max > 0) || byteLength(text) <= max

/** Makes the object of a result from its data. `more` goes before the data. */
type Build = (value: unknown, more?: Record<string, unknown>) => Record<string, unknown>

/**
 * A result that holds content of a service. The content goes through `untrusted()`.
 * `list` names an array in `data` (a dot path, or `''` when `data` is the array): when the
 * output is too long, items are dropped from the end of that array. Any other output is cut
 * as text.
 */
export function contentResult(
  data: unknown,
  options: ResultOptions,
  extra: { fields?: Record<string, unknown>; list?: string } = {},
): ToolResult {
  const clean = sanitizeOutput(data, options.redact)
  const build: Build = (value, more = {}) => ({
    status: 'done',
    ...extra.fields,
    ...more,
    ...untrusted(value),
  })
  const full = build(clean)
  if (isShort(JSON.stringify(full), options.maxResultBytes)) return finish('done', full)
  const cut = cutList(clean, extra.list, options, build) ?? cutText(clean, options, build)
  return finish('done', cut, { truncated: true })
}

/** The result with the first items of the list, as many as fit. `undefined` when none does. */
function cutList(
  clean: unknown,
  list: string | undefined,
  { maxResultBytes, hint = DEFAULT_HINT }: ResultOptions,
  build: Build,
): Record<string, unknown> | undefined {
  const items = list === undefined ? undefined : listAt(clean, list)
  if (items === undefined || list === undefined) return undefined
  const first = (count: number): Record<string, unknown> =>
    build(withList(clean, list, items.slice(0, count)), {
      truncated: true,
      truncation: `${TRUNCATED_MARKER} The output was too long. It shows the first ${count} of ${items.length} items. ${hint}`,
    })
  let low = 0
  let high = items.length
  while (low < high) {
    const count = Math.ceil((low + high) / 2)
    if (isShort(JSON.stringify(first(count)), maxResultBytes)) low = count
    else high = count - 1
  }
  if (low === 0) return undefined
  const best = first(low)
  // A cursor would skip the items that were dropped.
  if (is.plainObject(best['data'])) delete (best['data'] as Record<string, unknown>)['cursor']
  return best
}

/** The result with the start of the JSON text, as much as fits. */
function cutText(
  clean: unknown,
  { maxResultBytes: max, hint = DEFAULT_HINT }: ResultOptions,
  build: Build,
): Record<string, unknown> {
  const text = JSON.stringify(clean)
  const shell = build('', {
    truncated: true,
    truncation: `${TRUNCATED_MARKER} The output was ${byteLength(text)} bytes. The limit is ${max} bytes. "data" holds the start of the JSON text, and it is not complete. ${hint}`,
  })
  // Each character can take up to 6 bytes as a JSON escape, so measure and shrink.
  let budget = max - byteLength(JSON.stringify(shell))
  let partial = cutToBytes(text, budget)
  let cut = build(partial, shell)
  while (partial.length > 0 && !isShort(JSON.stringify(cut), max)) {
    budget = Math.floor(budget * 0.8)
    partial = cutToBytes(text, budget)
    cut = build(partial, shell)
  }
  return cut
}

function listAt(data: unknown, path: string): unknown[] | undefined {
  const value = path === '' ? data : is.plainObject(data) ? data[path] : undefined
  return is.array(value) ? value : undefined
}

function withList(data: unknown, path: string, items: unknown[]): unknown {
  return path === '' ? items : { ...(data as Record<string, unknown>), [path]: items }
}

/** A result of Biscuit itself (no content of a service), for example a list of actions. */
export function plainResult(data: Record<string, unknown>, options: ResultOptions): ToolResult {
  const structured = { status: 'done', ...data }
  const max = options.maxResultBytes
  if (isShort(JSON.stringify(structured), max)) return finish('done', structured)
  const text = JSON.stringify(data)
  const shell = {
    status: 'done',
    truncated: true,
    truncation: `${TRUNCATED_MARKER} The output was ${byteLength(text)} bytes. The limit is ${max} bytes. ${options.hint ?? DEFAULT_HINT}`,
    partial: '',
  }
  shell.partial = cutToBytes(text, Math.floor((max - byteLength(JSON.stringify(shell))) / 2))
  return finish('done', shell, { truncated: true })
}

/** The result of a write that the policy sent to a person. Nothing ran. */
export function pendingResult(approval: Approval): ToolResult {
  return finish(
    'pending',
    {
      status: 'pending_approval',
      approvalId: approval.id,
      action: approval.action,
      risk: approval.risk,
      ...(is.nonEmptyString(approval.reason) ? { reason: clip(approval.reason, 500) } : {}),
      message: PENDING_MESSAGE,
    },
    { approvalId: approval.id },
  )
}

const HINTS: Partial<Record<ToolErrorCode, string>> = {
  INVALID_INPUT: 'Correct the input and call the tool again.',
  REFUSED: 'The policy of the host app refused this call. Do not try it again.',
  NO_POLICY: 'The host app has no policy for this call, so it is refused. Do not try it again.',
  NO_CONNECTION: 'No connection can run this action. See biscuit_list_connections.',
  NEEDS_REAUTH: 'A person must connect the service again. Tell the user.',
  RATE_LIMITED: 'The service limits the rate. Wait before the next call.',
  NOT_FOUND: 'Check the name or the id.',
}

export function errorFields(
  code: ToolErrorCode,
  message: string,
  more: Record<string, unknown> = {},
): ToolResult {
  const hint = HINTS[code]
  return finish(
    'error',
    { status: 'error', code, message: clip(message, 500), ...more, ...(hint ? { hint } : {}) },
    { code },
  )
}

/**
 * Turns a thrown value into a result. A `BiscuitError` gives its code and its message. Any
 * other error gives `INTERNAL` and a fixed message: a stack or an unknown message never
 * reaches the model.
 */
export function errorResult(error: unknown): ToolResult {
  if (!isBiscuitError(error)) {
    return errorFields('INTERNAL', 'The tool failed. The details are not shown.')
  }
  const details = is.plainObject(error.details) ? error.details : {}
  return errorFields(error.code, error.message, {
    ...(error.status === undefined ? {} : { upstreamStatus: error.status }),
    ...detailFields(error.code, details),
  })
}

/** The parts of the details of an error that the model can see. */
function detailFields(
  code: BiscuitErrorCode,
  { errors, body, rateLimit }: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const more: Record<string, unknown> = {}
  if (code === 'INVALID_INPUT' && is.array(errors)) {
    more['issues'] = sanitizeOutput(errors.slice(0, 20))
  }
  // The body of a failed response is text of the service.
  if (is.nonEmptyString(body)) more['upstream'] = untrusted(clip(body, 500))
  if (code === 'UPSTREAM' && is.array(errors)) {
    more['upstream'] = untrusted(sanitizeOutput(errors.slice(0, 10)))
  }
  if (is.plainObject(rateLimit) && is.string(rateLimit['resetAt'])) {
    more['retryAt'] = rateLimit['resetAt']
  }
  return more
}
