// Errors as RFC 9457 problems. No problem holds a secret: a 500 has a fixed text.
import {
  isBiscuitError,
  type BiscuitError,
  type BiscuitErrorCode,
  type RateLimit,
} from '@biscuit-ts/core'
import is from '@sindresorhus/is'
import type { Problem } from './api.js'

/** The codes that the server adds to the codes of `BiscuitError`. */
export type ServerErrorCode =
  | 'UNAUTHENTICATED'
  | 'FORBIDDEN'
  | 'CSRF'
  | 'SESSION_MISMATCH'
  | 'METHOD_NOT_ALLOWED'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'PAYLOAD_TOO_LARGE'
  | 'INTERNAL'

export type ProblemCode = BiscuitErrorCode | ServerErrorCode

export const PROBLEM_TYPE_BASE = 'https://ember-workbench.dev/biscuit/problems/'

/** The HTTP status and the title of each code. */
export const PROBLEMS: Readonly<Record<ProblemCode, { status: number; title: string }>> = {
  NOT_FOUND: { status: 404, title: 'Not found' },
  INVALID_INPUT: { status: 400, title: 'Invalid input' },
  REFUSED: { status: 403, title: 'Refused' },
  NO_POLICY: { status: 403, title: 'No policy' },
  NO_CONNECTION: { status: 409, title: 'No connection' },
  NEEDS_REAUTH: { status: 409, title: 'The connection needs a new grant' },
  RATE_LIMITED: { status: 429, title: 'Rate limited' },
  WEBHOOK_SIGNATURE: { status: 401, title: 'Invalid signature' },
  UPSTREAM: { status: 502, title: 'The service failed' },
  CONFIG: { status: 500, title: 'Server error' },
  UNAUTHENTICATED: { status: 401, title: 'Not authenticated' },
  FORBIDDEN: { status: 403, title: 'Forbidden' },
  CSRF: { status: 403, title: 'Origin not allowed' },
  SESSION_MISMATCH: { status: 403, title: 'Wrong browser session' },
  METHOD_NOT_ALLOWED: { status: 405, title: 'Method not allowed' },
  UNSUPPORTED_MEDIA_TYPE: { status: 415, title: 'Unsupported media type' },
  PAYLOAD_TOO_LARGE: { status: 413, title: 'Payload too large' },
  INTERNAL: { status: 500, title: 'Server error' },
}

const SERVER_ERROR_DETAIL = 'The server could not handle the request.'

/** An error of the server itself: wrong caller, wrong origin, wrong method. */
export class HttpError extends Error {
  readonly code: ProblemCode
  readonly headers?: Readonly<Record<string, string>>
  readonly errors?: Problem['errors']

  constructor(
    code: ProblemCode,
    message: string,
    options: { headers?: Record<string, string>; errors?: Problem['errors'] } = {},
  ) {
    super(message)
    this.name = 'HttpError'
    this.code = code
    if (options.headers) this.headers = options.headers
    if (options.errors) this.errors = options.errors
  }
}

function issuesOf(details: unknown): Problem['errors'] | undefined {
  if (!is.plainObject(details) || !is.array(details.errors)) return undefined
  const out: { path: string; message: string }[] = []
  for (const item of details.errors) {
    if (!is.plainObject(item) || !is.string(item.message)) continue
    out.push({ path: is.string(item.path) ? item.path : '', message: item.message })
  }
  return out.length > 0 ? out : undefined
}

function rateLimitOf(details: unknown): RateLimit | undefined {
  if (!is.plainObject(details) || !is.plainObject(details.rateLimit)) return undefined
  const { limit, remaining, resetAt } = details.rateLimit
  return {
    ...(is.number(limit) ? { limit } : {}),
    ...(is.number(remaining) ? { remaining } : {}),
    ...(is.string(resetAt) ? { resetAt } : {}),
  }
}

export function problemOf(code: ProblemCode, detail?: string): Problem {
  const { status, title } = PROBLEMS[code]
  return {
    type: `${PROBLEM_TYPE_BASE}${code.toLowerCase().replaceAll('_', '-')}`,
    title,
    status,
    ...(detail === undefined ? {} : { detail }),
    code,
  }
}

/** `true` for an error that the caller caused or can act on. The rest go to `onError`. */
export function isExpected(error: unknown): boolean {
  if (error instanceof HttpError) return PROBLEMS[error.code].status < 500
  return isBiscuitError(error) && error.code !== 'CONFIG'
}

/** The seconds until the limit resets. */
function retryAfter({ resetAt }: RateLimit, now: () => Date): Record<string, string> {
  if (resetAt === undefined) return {}
  const seconds = Math.ceil((Date.parse(resetAt) - now().getTime()) / 1000)
  return Number.isFinite(seconds) ? { 'retry-after': String(Math.max(0, seconds)) } : {}
}

interface Answer {
  problem: Problem
  headers: Record<string, string>
}

function fromHttpError({ code, message, errors, headers }: HttpError): Answer {
  const detail = PROBLEMS[code].status >= 500 ? SERVER_ERROR_DETAIL : message
  return {
    problem: { ...problemOf(code, detail), ...(errors ? { errors } : {}) },
    headers: { ...headers },
  }
}

/** The facts that a code adds to its problem, and to the headers. */
function fromBiscuitError(error: BiscuitError, now: () => Date): Answer {
  const problem = problemOf(error.code, error.message)
  if (error.code === 'INVALID_INPUT') {
    const errors = issuesOf(error.details)
    return { problem: { ...problem, ...(errors ? { errors } : {}) }, headers: {} }
  }
  if (error.code === 'RATE_LIMITED') {
    const rateLimit = rateLimitOf(error.details)
    if (rateLimit)
      return { problem: { ...problem, rateLimit }, headers: retryAfter(rateLimit, now) }
  }
  if (error.code === 'UPSTREAM' && error.status !== undefined) {
    return { problem: { ...problem, upstreamStatus: error.status }, headers: {} }
  }
  return { problem, headers: {} }
}

/**
 * Turns any error into a problem. A `BiscuitError` keeps its message: core states that a message
 * holds no secret. `CONFIG` and unknown errors get a fixed text.
 */
export function toProblem(
  error: unknown,
  now: () => Date = () => new Date(),
): { problem: Problem; headers: Record<string, string> } {
  if (error instanceof HttpError) return fromHttpError(error)
  if (!isBiscuitError(error)) {
    return { problem: problemOf('INTERNAL', SERVER_ERROR_DETAIL), headers: {} }
  }
  if (error.code === 'CONFIG') {
    return { problem: problemOf('CONFIG', SERVER_ERROR_DETAIL), headers: {} }
  }
  return fromBiscuitError(error, now)
}
