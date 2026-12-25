// The values of the statements: times, texts and JSON that Postgres can hold.
import type { RecordRef } from '@biscuit-ts/core'
import { isPlainObject, isString } from '@sindresorhus/is'
import { StoreError } from './errors.js'

export function need(tenant: unknown): string {
  if (!isString(tenant) || tenant === '')
    throw new StoreError('TENANT_REQUIRED', 'The store needs a tenant for each call.')
  return tenant
}

export function iso(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  const date = value instanceof Date ? value : new Date(String(value))
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

/** An ISO time for a parameter, or `null` when there is none or it does not parse. */
export const time = (value: string | undefined): string | null => iso(value) ?? null

export function requireTime(value: string, what: string): string {
  const parsed = iso(value)
  if (parsed === undefined) throw new StoreError('INVALID', `${what} is not a time.`)
  return parsed
}

/**
 * Text that Postgres can hold: no NUL character, and no half of a surrogate pair. A service that
 * cuts a text at a fixed length can cut an emoji in two.
 */
const clean = (value: string): string =>
  value.replaceAll('\u0000', '').replace(/\p{Surrogate}/gu, '\ufffd')

/** JSON for a `jsonb` parameter, with clean texts and clean keys. */
export const json = (value: unknown): string | null => {
  const text = JSON.stringify(value, (_key, item: unknown) => {
    if (isString(item)) return clean(item)
    if (!isPlainObject(item) || Object.keys(item).every(key => clean(key) === key)) return item
    return Object.fromEntries(Object.entries(item).map(([key, inner]) => [clean(key), inner]))
  })
  return text === undefined ? null : text
}

export const text = (value: string | undefined): string | null =>
  value === undefined ? null : clean(value)

export const pgCode = (error: unknown): unknown =>
  error instanceof Error ? (error as { code?: unknown }).code : undefined

export const refKey = (ref: RecordRef) => JSON.stringify([ref.connector, ref.type, ref.id])
/** The size of one batch of rows for a statement. */
export const BATCH = 500

export function chunks<T>(items: readonly T[]): T[][] {
  const result: T[][] = []
  for (let start = 0; start < items.length; start += BATCH)
    result.push(items.slice(start, start + BATCH))
  return result
}

/** Collects the parameters of one statement. Each call gives the next placeholder. */
export type Param = (value: unknown) => string

export function paramsOf(params: unknown[]): Param {
  return value => `$${params.push(value)}`
}
