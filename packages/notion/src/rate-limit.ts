import type { RateLimit } from '@biscuit-ts/core'
import { isoAt } from './time.js'

/**
 * Notion sends no `X-RateLimit-*` headers. A 429 has `Retry-After`, in seconds or as an HTTP
 * date (`Client.ts` of the SDK reads both). The limit is about 3 requests each second for one
 * integration, by the documentation (not verified here).
 */
export function rateLimit(
  response: { status: number; headers: Headers },
  now: () => Date = () => new Date(),
): RateLimit | undefined {
  if (response.status !== 429) return undefined
  const value = response.headers.get('retry-after')
  if (value === null || value.trim() === '') return { remaining: 0 }
  const text = value.trim()
  if (/^\d+(\.\d+)?$/.test(text)) {
    const resetAt = isoAt(now().getTime() + Number(text) * 1000)
    return { remaining: 0, ...(resetAt ? { resetAt } : {}) }
  }
  const date = Date.parse(text)
  if (Number.isNaN(date)) return { remaining: 0 }
  return { remaining: 0, resetAt: new Date(Math.max(date, now().getTime())).toISOString() }
}
