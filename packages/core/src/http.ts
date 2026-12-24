import {
  isArray,
  isFunction,
  isNullOrUndefined,
  isNumber,
  isPlainObject,
  isString,
} from '@sindresorhus/is'
import { BiscuitError } from './errors.js'
import { isoTime, redact, secretValues } from './util.js'
import type {
  Authorize,
  Connection,
  Connector,
  Credentials,
  HttpClient,
  HttpRequest,
  HttpResponse,
  RateLimit,
  ResponseClass,
} from './types.js'

export interface HttpClientOptions {
  /** Only these parts of the connector are read. */
  readonly connector: Pick<
    Connector,
    'id' | 'baseUrl' | 'headers' | 'authorize' | 'rateLimit' | 'classify'
  >
  readonly connection: Connection
  /** Returns the credentials. With `refresh: true`, returns new ones (after a 401). */
  readonly credentials: (options?: { refresh?: boolean }) => Promise<Credentials>
  readonly fetch?: typeof fetch
  /** Called with the rate limit of each response that states one. */
  readonly onRateLimit?: (rateLimit: RateLimit) => void
  /** Retries after the first try, for a rate limit (429 or `classify`) and 5xx. Default 3. */
  readonly maxRetries?: number
  /** Waits. Inject it in tests. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  /** The longest single wait. A longer `Retry-After` fails at once with RATE_LIMITED. Default 30000. */
  readonly maxDelayMs?: number
  /** The first backoff wait. It doubles on each retry. Default 500. */
  readonly baseDelayMs?: number
  readonly now?: () => Date
}

const IDEMPOTENT = new Set(['GET', 'HEAD', 'OPTIONS', 'PUT', 'DELETE'])

export const bearer: Authorize = (request, credentials) => {
  if (credentials.accessToken) {
    request.headers.set('authorization', `Bearer ${credentials.accessToken}`)
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason as Error)
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal?.reason as Error)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function appendQuery(url: URL, query: Readonly<Record<string, unknown>> | undefined): void {
  for (const [key, value] of Object.entries(query ?? {})) {
    if (isNullOrUndefined(value)) continue
    if (isArray(value)) {
      for (const item of value) {
        if (!isNullOrUndefined(item)) url.searchParams.append(key, scalar(item))
      }
    } else {
      url.searchParams.append(key, scalar(value))
    }
  }
}

function scalar(value: unknown): string {
  return isString(value)
    ? value
    : isPlainObject(value) || isArray(value)
      ? JSON.stringify(value)
      : String(value)
}

function resolveUrl(base: string, url: string): URL {
  try {
    if (/^https?:\/\//i.test(url)) return new URL(url)
    if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('//')) {
      throw new BiscuitError('INVALID_INPUT', 'A request URL must be http, https or relative.')
    }
    return new URL(`${base.replace(/\/+$/, '')}/${url.replace(/^\/+/, '')}`)
  } catch (error) {
    if (error instanceof BiscuitError) throw error
    throw new BiscuitError('CONFIG', 'The request URL or the base URL of the connector is invalid.')
  }
}

/** The wait that a `Retry-After` header asks for, in ms. */
function retryAfterMs(headers: Headers, now: Date): number | undefined {
  const value = headers.get('retry-after')
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const date = Date.parse(value)
  return Number.isNaN(date) ? undefined : Math.max(0, date - now.getTime())
}

async function parseBody(response: Response, method: string): Promise<unknown> {
  if (method === 'HEAD' || response.status === 204 || response.status === 304) return undefined
  const type = (response.headers.get('content-type') ?? '').toLowerCase()
  const textual =
    type === '' ||
    type.startsWith('text/') ||
    type.includes('json') ||
    type.includes('xml') ||
    type.includes('x-www-form-urlencoded')
  if (!textual) return response.arrayBuffer()
  const text = await response.text()
  if (text === '') return undefined
  if (type.includes('json')) {
    try {
      return JSON.parse(text) as unknown
    } catch {
      return text
    }
  }
  return text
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

/**
 * `fetch` with the credentials of one connection. It resolves relative URLs, retries, waits for
 * rate limits and turns a failed response into a `BiscuitError`.
 */
export function createHttpClient(options: HttpClientOptions): HttpClient {
  const { connector, connection } = options
  const doFetch = options.fetch ?? globalThis.fetch
  const sleep = options.sleep ?? defaultSleep
  const maxRetries = Math.max(0, options.maxRetries ?? 3)
  const maxDelayMs = options.maxDelayMs ?? 30_000
  const baseDelayMs = options.baseDelayMs ?? 500
  const now = options.now ?? (() => new Date())
  const authorize = connector.authorize ?? bearer

  async function request<T = unknown>(input: HttpRequest): Promise<HttpResponse<T>> {
    const method = (input.method ?? 'GET').toUpperCase()
    const base = isFunction(connector.baseUrl) ? connector.baseUrl(connection) : connector.baseUrl
    const target = resolveUrl(base, input.url)
    appendQuery(target, input.query)
    const sameOrigin = target.origin === resolveUrl(base, '').origin
    const withAuth = input.auth ?? sameOrigin

    const baseHeaders = new Headers({ accept: 'application/json' })
    for (const [key, value] of Object.entries(connector.headers ?? {})) baseHeaders.set(key, value)
    for (const [key, value] of Object.entries(input.headers ?? {})) baseHeaders.set(key, value)

    let body: BodyInit | undefined
    if (input.json !== undefined) {
      body = JSON.stringify(input.json)
      if (!baseHeaders.has('content-type')) baseHeaders.set('content-type', 'application/json')
    } else if (input.form !== undefined) {
      const form = new URL('http://form.invalid')
      appendQuery(form, input.form)
      body = form.searchParams.toString()
      if (!baseHeaders.has('content-type')) {
        baseHeaders.set('content-type', 'application/x-www-form-urlencoded')
      }
    } else if (input.body !== undefined) {
      body = input.body
    }
    const canResend = !(body instanceof ReadableStream)
    const label = `${method} ${target.origin}${target.pathname}`

    let credentials: Credentials = withAuth ? await options.credentials() : {}
    let refreshed = false
    let retries = 0

    for (;;) {
      const url = new URL(target)
      const headers = new Headers(baseHeaders)
      if (withAuth) authorize({ url, headers }, credentials, connection)

      let response: Response
      try {
        response = await doFetch(url, { method, headers, body, signal: input.signal })
      } catch (error) {
        if (input.signal?.aborted) throw error
        if (IDEMPOTENT.has(method) && canResend && retries < maxRetries) {
          await sleep(Math.min(baseDelayMs * 2 ** retries, maxDelayMs), input.signal)
          retries += 1
          continue
        }
        // The cause can hold the URL with a key in the query, so it is not attached.
        throw new BiscuitError('UPSTREAM', `${label} failed: no response from the service.`)
      }

      const { status } = response
      let rateLimit = connector.rateLimit?.({ status, headers: response.headers })
      const retryAfter = retryAfterMs(response.headers, now())

      // The body is read one time. `classify` needs it before the status decides anything.
      let parsed: { data: unknown } | undefined
      const read = async (): Promise<unknown> => {
        parsed ??= {
          data: await parseBody(response, method).catch((error: unknown) => {
            if (input.signal?.aborted) throw error
            if (status < 200 || status >= 300) return undefined
            // Half of an answer is no answer: it must not look like an empty one.
            throw new BiscuitError('UPSTREAM', `${label} failed: the response ended early.`)
          }),
        }
        return parsed.data
      }
      let verdict: ResponseClass | undefined
      if (connector.classify) {
        const data = await read()
        verdict = connector.classify({
          status,
          headers: response.headers,
          data: data instanceof ArrayBuffer ? undefined : data,
        })
      }
      const limited = verdict ? verdict.kind === 'rate-limited' : status === 429
      const reauth = verdict ? verdict.kind === 'needs-reauth' : status === 401 && withAuth

      // The wait that the connector asks for, when `classify` gave one.
      let askedWait: number | undefined
      if (verdict?.kind === 'rate-limited') {
        if (isNumber(verdict.retryAfterSeconds) && Number.isFinite(verdict.retryAfterSeconds)) {
          askedWait = Math.max(0, verdict.retryAfterSeconds * 1000)
        } else if (isString(verdict.resetAt)) {
          const reset = Date.parse(verdict.resetAt)
          if (!Number.isNaN(reset)) askedWait = Math.max(0, reset - now().getTime())
        }
      }
      if (limited && !rateLimit) {
        const wait = askedWait ?? retryAfter
        const resetAt = wait === undefined ? undefined : isoTime(now().getTime() + wait)
        rateLimit = { remaining: 0, ...(resetAt === undefined ? {} : { resetAt }) }
      }
      if (rateLimit) options.onRateLimit?.(rateLimit)

      if (!verdict && status >= 200 && status < 300) {
        const data = (await read()) as T
        return { status, headers: response.headers, data }
      }

      const secrets = secretValues(credentials)

      if (reauth) {
        await response.body?.cancel().catch(() => undefined)
        if (withAuth && !refreshed && canResend) {
          refreshed = true
          credentials = await options.credentials({ refresh: true })
          continue
        }
        throw new BiscuitError(
          'NEEDS_REAUTH',
          `${label} returned ${status}. The connection needs a new grant.`,
          { status, details: { connectionId: connection.id } },
        )
      }

      const retryable =
        limited || (!verdict && status >= 500 && status < 600 && IDEMPOTENT.has(method))
      if (retryable && canResend && retries < maxRetries) {
        let wait = askedWait ?? retryAfter
        if (wait === undefined && limited && rateLimit?.resetAt) {
          const reset = Date.parse(rateLimit.resetAt)
          if (!Number.isNaN(reset)) wait = Math.max(0, reset - now().getTime())
        }
        wait ??= baseDelayMs * 2 ** retries
        if (wait <= maxDelayMs) {
          await response.body?.cancel().catch(() => undefined)
          await sleep(wait, input.signal)
          retries += 1
          continue
        }
      }

      const excerpt = excerptOf(await read(), secrets)
      const details = {
        method,
        url: `${target.origin}${target.pathname}`,
        ...(excerpt === undefined ? {} : { body: excerpt }),
        ...(rateLimit ? { rateLimit } : {}),
      }
      if (limited) {
        throw new BiscuitError(
          'RATE_LIMITED',
          `${label} returned ${status}. The rate limit is used up.`,
          { status, details },
        )
      }
      if (verdict?.kind === 'error') {
        throw new BiscuitError(
          'UPSTREAM',
          `${label} failed: ${redact(verdict.message, secrets, 300)}`,
          { status, details },
        )
      }
      throw new BiscuitError('UPSTREAM', `${label} returned ${status}.`, { status, details })
    }
  }

  return { request }
}
