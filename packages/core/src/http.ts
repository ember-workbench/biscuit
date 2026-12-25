import { answerOf, failureOf, isSuccess, untilMs, type Answer } from './answer.js'
import { BiscuitError } from './errors.js'
import { callOf, type Call } from './request.js'
import { secretValues } from './util.js'
import type {
  Authorize,
  Connection,
  Connector,
  Credentials,
  HttpClient,
  HttpRequest,
  HttpResponse,
  RateLimit,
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

/** The options with their defaults. */
interface Client {
  readonly options: HttpClientOptions
  readonly fetch: typeof fetch
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  readonly maxRetries: number
  readonly maxDelayMs: number
  readonly baseDelayMs: number
  readonly now: () => Date
  readonly authorize: Authorize
}

function clientOf(options: HttpClientOptions): Client {
  return {
    options,
    fetch: options.fetch ?? globalThis.fetch,
    sleep: options.sleep ?? defaultSleep,
    maxRetries: Math.max(0, options.maxRetries ?? 3),
    maxDelayMs: options.maxDelayMs ?? 30_000,
    baseDelayMs: options.baseDelayMs ?? 500,
    now: options.now ?? (() => new Date()),
    authorize: options.connector.authorize ?? bearer,
  }
}

function canRetry({ maxRetries }: Client, { canResend }: Call, retries: number): boolean {
  return canResend && retries < maxRetries
}

/** Sends the request. `undefined`: there was no response, the wait is over, and it can try again. */
async function send(
  client: Client,
  call: Call,
  credentials: Credentials,
  retries: number,
): Promise<{ response: Response } | undefined> {
  const { fetch: doFetch, authorize, sleep, baseDelayMs, maxDelayMs, options } = client
  const { method, body, signal } = call
  const url = new URL(call.target)
  const headers = new Headers(call.headers)
  if (call.withAuth) authorize({ url, headers }, credentials, options.connection)
  try {
    return { response: await doFetch(url, { method, headers, body, signal }) }
  } catch (error) {
    if (signal?.aborted) throw error
    if (IDEMPOTENT.has(method) && canRetry(client, call, retries)) {
      await sleep(Math.min(baseDelayMs * 2 ** retries, maxDelayMs), signal)
      return undefined
    }
    // The cause can hold the URL with a key in the query, so it is not attached.
    throw new BiscuitError('UPSTREAM', `${call.label} failed: no response from the service.`)
  }
}

/** Frees the connection of a response that nobody reads. */
async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined)
}

/** New credentials after a refused request, one time for each request. */
async function newCredentials(
  { options }: Client,
  { withAuth, canResend, label }: Call,
  response: Response,
  refreshed: boolean,
): Promise<Credentials> {
  await discard(response)
  if (withAuth && !refreshed && canResend) return options.credentials({ refresh: true })
  const { status } = response
  throw new BiscuitError(
    'NEEDS_REAUTH',
    `${label} returned ${status}. The connection needs a new grant.`,
    { status, details: { connectionId: options.connection.id } },
  )
}

/** `true` for a rate limit, and for a 5xx when the request can run two times. */
function isRetryable({ limited, verdict, response: { status } }: Answer, method: string): boolean {
  return limited || (!verdict && status >= 500 && status < 600 && IDEMPOTENT.has(method))
}

/** The wait that the service asks for, or the time to the reset of its rate limit. */
function statedWait({ wait, limited, rateLimit }: Answer, now: () => Date): number | undefined {
  if (wait !== undefined || !limited) return wait
  return rateLimit?.resetAt ? untilMs(rateLimit.resetAt, now) : undefined
}

/** Waits for the next try. `false`: there is no next try, or the wait is too long. */
async function waitForRetry(
  client: Client,
  call: Call,
  answer: Answer,
  retries: number,
): Promise<boolean> {
  if (!isRetryable(answer, call.method) || !canRetry(client, call, retries)) return false
  const { sleep, baseDelayMs, maxDelayMs, now } = client
  const wait = statedWait(answer, now) ?? baseDelayMs * 2 ** retries
  if (!(wait <= maxDelayMs)) return false
  await discard(answer.response)
  await sleep(wait, call.signal)
  return true
}

/**
 * `fetch` with the credentials of one connection. It resolves relative URLs, retries, waits for
 * rate limits and turns a failed response into a `BiscuitError`.
 */
export function createHttpClient(options: HttpClientOptions): HttpClient {
  const client = clientOf(options)

  async function request<T = unknown>(input: HttpRequest): Promise<HttpResponse<T>> {
    const call = callOf(options, input)
    let credentials: Credentials = call.withAuth ? await options.credentials() : {}
    let refreshed = false
    let retries = 0
    for (;;) {
      const sent = await send(client, call, credentials, retries)
      if (!sent) {
        retries += 1
        continue
      }
      const { response } = sent
      const answer = await answerOf(options, call, response, client.now)
      if (isSuccess(answer)) {
        const data = (await answer.read()) as T
        return { status: response.status, headers: response.headers, data }
      }
      const secrets = secretValues(credentials)
      if (answer.reauth) {
        credentials = await newCredentials(client, call, response, refreshed)
        refreshed = true
        continue
      }
      if (!(await waitForRetry(client, call, answer, retries))) {
        throw await failureOf(call, answer, secrets)
      }
      retries += 1
    }
  }

  return { request }
}
