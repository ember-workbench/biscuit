import type { RateLimit, ResponseClass } from '@biscuit-ts/core'
import { isoAt } from './time.js'

function resetAt(ms: number | undefined): { resetAt?: string } {
  const time = ms === undefined ? undefined : isoAt(ms)
  return time ? { resetAt: time } : {}
}

function integer(value: string | null): number | undefined {
  if (value === null || value.trim() === '') return undefined
  const number = Number(value)
  return Number.isFinite(number) ? number : undefined
}

function count<K extends string>(key: K, value: string | null): Record<K, number> | undefined {
  const number = integer(value)
  return number === undefined ? undefined : ({ [key]: number } as Record<K, number>)
}

/** The two statuses that GitHub uses for a limit. */
const isRefusal = ({ status }: { status: number }): boolean => status === 403 || status === 429

/**
 * Reads the rate limit of a GitHub response.
 * - The primary limit: `X-RateLimit-Limit`, `-Remaining` and `-Reset` (seconds since 1970).
 * - A secondary limit: a 403 or a 429 with `Retry-After` (seconds). Then `remaining` is 0 and
 *   `resetAt` is the end of the wait.
 */
export function githubRateLimit(
  response: { status: number; headers: Headers },
  now: Date = new Date(),
): RateLimit | undefined {
  const { headers } = response
  const top = count('limit', headers.get('x-ratelimit-limit'))
  const left = count('remaining', headers.get('x-ratelimit-remaining'))
  const reset = integer(headers.get('x-ratelimit-reset'))
  const retryAfter = isRefusal(response) ? integer(headers.get('retry-after')) : undefined
  if (retryAfter !== undefined) {
    return {
      ...top,
      remaining: 0,
      ...resetAt(now.getTime() + Math.max(0, retryAfter) * 1000),
    }
  }
  if (!top && !left && reset === undefined) return undefined
  return {
    ...top,
    ...left,
    ...resetAt(reset === undefined ? undefined : reset * 1000),
  }
}

/**
 * `Connector.classify` of GitHub. GitHub reports a used-up limit with a 403 as well as a 429:
 *
 * - A secondary limit: a 403 or a 429 with `Retry-After` (seconds).
 * - The primary limit: a 403 or a 429 with `X-RateLimit-Remaining: 0`. The wait ends at
 *   `X-RateLimit-Reset`.
 *
 * The HTTP client of core then treats the response as it treats a 429: it waits and tries
 * again when the wait is short, else it throws `RATE_LIMITED`. A 403 with neither header is a
 * plain refusal, and stays `UPSTREAM`.
 */
export function githubClassify(response: {
  status: number
  headers: Headers
}): ResponseClass | undefined {
  if (!isRefusal(response)) return undefined
  const { headers } = response
  const retryAfter = integer(headers.get('retry-after'))
  if (retryAfter !== undefined) {
    return { kind: 'rate-limited', retryAfterSeconds: Math.max(0, retryAfter) }
  }
  if (integer(headers.get('x-ratelimit-remaining')) !== 0) return undefined
  const reset = integer(headers.get('x-ratelimit-reset'))
  return {
    kind: 'rate-limited',
    ...resetAt(reset === undefined ? undefined : reset * 1000),
  }
}
