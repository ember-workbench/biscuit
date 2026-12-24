import type {
  ActionContext,
  HttpRequest,
  HttpResponse,
  Json,
  ResponseClass,
} from '@biscuit-ts/core'
import { BiscuitError } from '@biscuit-ts/core'
import {
  isArray,
  isBoolean,
  isNullOrUndefined,
  isNumber,
  isPlainObject,
  isString,
} from '@sindresorhus/is'
import { API_PATH, RATE_LIMIT_ERRORS, REAUTH_ERRORS } from './endpoints.js'
import { isoAt } from './time.js'

/** A Slack error code is a short word. Anything else is cut, so no value of a caller leaks. */
function errorCode(value: unknown): string {
  return isString(value) && value !== ''
    ? value.slice(0, 80).replace(/[^\w.:-]/g, '_')
    : 'unknown_error'
}

function shortStrings(value: unknown): string[] | undefined {
  if (!isArray(value)) return undefined
  const list = value
    .filter(item => isString(item))
    .slice(0, 10)
    .map(item => item.slice(0, 300))
  return list.length > 0 ? list : undefined
}

/**
 * Slack answers HTTP 200 for a failed call, with `{ ok: false, error }` in the body.
 * This turns that body into a `BiscuitError`. It returns the body of a good answer.
 *
 * - `invalid_auth`, `token_revoked`, `token_expired`, `account_inactive` → `NEEDS_REAUTH`
 * - `ratelimited` → `RATE_LIMITED`, with the `Retry-After` wait in `details.rateLimit`
 * - each other code → `UPSTREAM`, with the code in `details.error`
 */
export function checkSlackResponse<T = unknown>(
  name: string,
  response: Pick<HttpResponse, 'status' | 'headers' | 'data'>,
  now: () => Date = () => new Date(),
): T {
  const { data } = response
  if (!isPlainObject(data) || data['ok'] !== false) return data as T
  const code = errorCode(data['error'])
  const metadata = isPlainObject(data['response_metadata']) ? data['response_metadata'] : {}
  const messages = shortStrings(metadata['messages'])
  const details: Record<string, Json> = { error: code }
  if (isString(data['needed'])) details['needed'] = errorCode(data['needed'])
  if (isString(data['provided'])) details['provided'] = errorCode(data['provided'])
  if (messages) details['messages'] = messages

  if (REAUTH_ERRORS.has(code)) {
    throw new BiscuitError(
      'NEEDS_REAUTH',
      `${name}: Slack refused the token (${code}). The connection needs a new grant.`,
      { status: response.status, details },
    )
  }
  if (RATE_LIMIT_ERRORS.has(code)) {
    const seconds = Number(response.headers.get('retry-after'))
    const wait = Number.isFinite(seconds) && seconds > 0 ? seconds : undefined
    const resetAt = wait === undefined ? undefined : isoAt(now().getTime() + wait * 1000)
    details['rateLimit'] = { remaining: 0, ...(resetAt ? { resetAt } : {}) }
    if (wait !== undefined) details['retryAfterSeconds'] = wait
    throw new BiscuitError('RATE_LIMITED', `${name}: Slack rate limit (${code}).`, {
      status: response.status,
      details,
    })
  }
  const hint = code === 'missing_scope' && details['needed'] ? ` Needed: ${details['needed']}.` : ''
  throw new BiscuitError('UPSTREAM', `${name}: Slack answered "${code}".${hint}`, {
    status: response.status,
    details,
  })
}

/**
 * Classifies an `{ ok: false, error }` body for the HTTP client of the runtime.
 * Slack sends such a body with HTTP 200, so the status alone tells the client nothing.
 *
 * - A code of `REAUTH_ERRORS` → `needs-reauth`. The client refreshes the token one time and
 *   sends the request again. This is how `token_expired` gets a new token.
 * - A code of `RATE_LIMIT_ERRORS` → `rate-limited`, with the `Retry-After` wait.
 * - Each other answer → `undefined`. `checkSlackResponse` handles the other error codes.
 */
export function slackClassify(response: {
  readonly status: number
  readonly headers: Headers
  readonly data: unknown
}): ResponseClass | undefined {
  const { data } = response
  if (!isPlainObject(data) || data['ok'] !== false || !isString(data['error'])) return undefined
  if (REAUTH_ERRORS.has(data['error'])) return { kind: 'needs-reauth' }
  if (RATE_LIMIT_ERRORS.has(data['error'])) {
    const seconds = Number(response.headers.get('retry-after'))
    return {
      kind: 'rate-limited',
      ...(response.headers.has('retry-after') && Number.isFinite(seconds) && seconds >= 0
        ? { retryAfterSeconds: seconds }
        : {}),
    }
  }
  return undefined
}

/**
 * Makes the form fields of a Web API call. A string, a number and a boolean go as they are.
 * A list or an object (`blocks`, `attachments`, `metadata`, a list of ids) goes as JSON text.
 * The official Node SDK does the same in `WebClient.serializeApiCallData`.
 */
export function serializeArguments(input: unknown): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {}
  if (!isPlainObject(input)) return out
  for (const [key, value] of Object.entries(input)) {
    if (isNullOrUndefined(value)) continue
    out[key] =
      isString(value) || isNumber(value) || isBoolean(value) ? value : JSON.stringify(value)
  }
  return out
}

/** Sends one request with the client of the connection and checks the `ok` flag. */
export async function slackRequest<T = Record<string, unknown>>(
  context: ActionContext,
  name: string,
  request: HttpRequest,
): Promise<T> {
  const response = await context.http.request({ ...request, signal: context.signal })
  return checkSlackResponse<T>(name, response)
}

/** Calls one Web API method: `POST /api/<method>` with a form body. For sync and webhook code. */
export function slackCall<T = Record<string, unknown>>(
  context: ActionContext,
  method: string,
  input: Readonly<Record<string, unknown>> = {},
): Promise<T> {
  return slackRequest<T>(context, `slack.${method}`, {
    method: 'POST',
    url: `${API_PATH}/${method}`,
    form: serializeArguments(input),
  })
}
