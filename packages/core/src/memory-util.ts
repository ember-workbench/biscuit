// The small helpers that each part of the memory store uses.
import { isArray, isPlainObject, isString } from '@sindresorhus/is'
import { BiscuitError } from './errors.js'

export function copy<T>(value: T): T {
  return structuredClone(value)
}

/** Fail closed: a call with no tenant is an error, never an empty answer. */
export function need(tenant: unknown): string {
  if (!isString(tenant) || tenant === '') {
    throw new BiscuitError('INVALID_INPUT', 'The store needs a tenant for each call.')
  }
  return tenant
}

/** Equal JSON. The order of the keys of an object does not count. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (isArray(a) && isArray(b)) {
    return a.length === b.length && a.every((item, index) => sameJson(item, b[index]))
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keys = Object.keys(a).filter(key => a[key] !== undefined)
    return (
      keys.length === Object.keys(b).filter(key => b[key] !== undefined).length &&
      keys.every(key => Object.hasOwn(b, key) && sameJson(a[key], b[key]))
    )
  }
  return false
}

export function time(value: string | undefined): number {
  const parsed = value === undefined ? Number.NaN : Date.parse(value)
  return Number.isNaN(parsed) ? 0 : parsed
}
