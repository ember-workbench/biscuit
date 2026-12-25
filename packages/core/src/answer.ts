// What a response of a service says: its data, its rate limit and its fault.
import { isNullOrUndefined, isNumber, isString } from '@sindresorhus/is'
import { BiscuitError } from './errors.js'
import type { HttpClientOptions } from './http.js'
import type { Call } from './request.js'
import type { RateLimit, ResponseClass } from './types.js'
import { isoTime, redact } from './util.js'

/** The wait that a `Retry-After` header asks for, in ms. */
function retryAfterMs(headers: Headers, now: Date): number | undefined {
  const value = headers.get('retry-after')
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const date = Date.parse(value)
  return Number.isNaN(date) ? undefined : Math.max(0, date - now.getTime())
}

/** The time from now to a date text, in ms. */
export function untilMs(text: string, now: () => Date): number | undefined {
  const date = Date.parse(text)
  return Number.isNaN(date) ? undefined : Math.max(0, date - now().getTime())
}

function isText(type: string): boolean {
  if (type === '' || type.startsWith('text/')) return true
  return type.includes('json') || type.includes('xml') || type.includes('x-www-form-urlencoded')
}

/** The value of a JSON text, or the text itself when it is not JSON. */
function jsonOr(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

async function parseBody(response: Response, method: string): Promise<unknown> {
  if (method === 'HEAD' || response.status === 204 || response.status === 304) return undefined
  const type = (response.headers.get('content-type') ?? '').toLowerCase()
  if (!isText(type)) return response.arrayBuffer()
  const text = await response.text()
  if (text === '') return undefined
  return type.includes('json') ? jsonOr(text) : text
}

function excerptOf(data: unknown, secrets: readonly string[]): string | undefined {
  if (isNullOrUndefined(data) || data instanceof ArrayBuffer) return undefined
  let text: string
  try {
    text = isString(data) ? data : JSON.stringify(data)
  } catch {
    return undefined
  }
  return redact(text, secrets, 500)
}

type Read = () => Promise<unknown>

/** Reads the body one time. `classify` needs it before the status decides anything. */
function bodyReader(response: Response, { method, label, signal }: Call): Read {
  const { status } = response
  let parsed: { data: unknown } | undefined
  return async () => {
    parsed ??= {
      data: await parseBody(response, method).catch((error: unknown) => {
        if (signal?.aborted) throw error
        if (status < 200 || status >= 300) return undefined
        // Half of an answer is no answer: it must not look like an empty one.
        throw new BiscuitError('UPSTREAM', `${label} failed: the response ended early.`)
      }),
    }
    return parsed.data
  }
}

/** What the connector says about the response, when it has a `classify`. */
async function verdictOf(
  connector: HttpClientOptions['connector'],
  { status, headers }: Response,
  read: Read,
): Promise<ResponseClass | undefined> {
  if (!connector.classify) return undefined
  const data = await read()
  return connector.classify({
    status,
    headers,
    data: data instanceof ArrayBuffer ? undefined : data,
  })
}

/** The wait that the connector asks for, when `classify` gave one. */
function askedWaitMs(verdict: ResponseClass | undefined, now: () => Date): number | undefined {
  if (verdict?.kind !== 'rate-limited') return undefined
  const { retryAfterSeconds, resetAt } = verdict
  if (isNumber(retryAfterSeconds) && Number.isFinite(retryAfterSeconds)) {
    return Math.max(0, retryAfterSeconds * 1000)
  }
  return isString(resetAt) ? untilMs(resetAt, now) : undefined
}

/** The rate limit of a refused request that states none. */
function usedUp(wait: number | undefined, now: () => Date): RateLimit {
  const resetAt = wait === undefined ? undefined : isoTime(now().getTime() + wait)
  return { remaining: 0, ...(resetAt === undefined ? {} : { resetAt }) }
}

export interface Answer {
  readonly response: Response
  readonly read: Read
  readonly verdict: ResponseClass | undefined
  readonly limited: boolean
  readonly reauth: boolean
  /** The wait that the service or the connector asks for, in ms. */
  readonly wait: number | undefined
  readonly rateLimit: RateLimit | undefined
}

/** Why the service refused the request. The connector knows it better than the status. */
function refusalOf(
  verdict: ResponseClass | undefined,
  status: number,
  withAuth: boolean,
): Pick<Answer, 'limited' | 'reauth'> {
  if (!verdict) return { limited: status === 429, reauth: status === 401 && withAuth }
  return { limited: verdict.kind === 'rate-limited', reauth: verdict.kind === 'needs-reauth' }
}

/** Reads the response, and tells the caller of the client about its rate limit. */
export async function answerOf(
  options: HttpClientOptions,
  call: Call,
  response: Response,
  now: () => Date,
): Promise<Answer> {
  const { connector } = options
  const { status, headers } = response
  const stated = connector.rateLimit?.({ status, headers })
  const retryAfter = retryAfterMs(headers, now())
  const read = bodyReader(response, call)
  const verdict = await verdictOf(connector, response, read)
  const { limited, reauth } = refusalOf(verdict, status, call.withAuth)
  const wait = askedWaitMs(verdict, now) ?? retryAfter
  const rateLimit = stated ?? (limited ? usedUp(wait, now) : undefined)
  if (rateLimit) options.onRateLimit?.(rateLimit)
  return {
    response,
    read,
    verdict,
    limited,
    reauth,
    wait,
    rateLimit,
  }
}

/** A response that `classify` did not judge, with a 2xx status. */
export function isSuccess({ verdict, response: { status } }: Answer): boolean {
  return !verdict && status >= 200 && status < 300
}

/** The error for a response that is not a success. It holds no secret. */
export async function failureOf(
  { method, target, label }: Call,
  { response: { status }, read, rateLimit, limited, verdict }: Answer,
  secrets: readonly string[],
): Promise<BiscuitError> {
  const excerpt = excerptOf(await read(), secrets)
  const details = {
    method,
    url: `${target.origin}${target.pathname}`,
    ...(excerpt === undefined ? {} : { body: excerpt }),
    ...(rateLimit ? { rateLimit } : {}),
  }
  if (limited) {
    const message = `${label} returned ${status}. The rate limit is used up.`
    return new BiscuitError('RATE_LIMITED', message, { status, details })
  }
  const message =
    verdict?.kind === 'error'
      ? `${label} failed: ${redact(verdict.message, secrets, 300)}`
      : `${label} returned ${status}.`
  return new BiscuitError('UPSTREAM', message, { status, details })
}
