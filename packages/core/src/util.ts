import { isArray, isPlainObject, isString } from '@sindresorhus/is'
import type { Credentials, RecordRef } from './types.js'

/** Reads a dot path (`a.b.0.c`) of a value. */
export function getPath(value: unknown, path: string): unknown {
  let current: unknown = value
  for (const part of path.split('.')) {
    if (isArray(current)) {
      const index = Number(part)
      current = Number.isInteger(index) ? current[index] : undefined
    } else if (isPlainObject(current)) {
      current = Object.hasOwn(current, part) ? current[part] : undefined
    } else {
      return undefined
    }
  }
  return current
}

export function refKey(ref: RecordRef): string {
  return JSON.stringify([ref.connector, ref.type, ref.id])
}

export function sameRef(a: RecordRef, b: RecordRef): boolean {
  return a.connector === b.connector && a.type === b.type && a.id === b.id
}

export function toRef(ref: RecordRef): RecordRef {
  return { connector: ref.connector, type: ref.type, id: ref.id }
}

/** The ids of one type, for one query of the store. */
export interface RefGroup {
  readonly connector: string
  readonly type: string
  readonly ids: readonly string[]
}

/** The refs by their connector and their type, each id one time, with 100 ids at most. */
export function refGroups(refs: Iterable<RecordRef>): RefGroup[] {
  const groups = new Map<string, { connector: string; type: string; ids: Set<string> }>()
  for (const { connector, type, id } of refs) {
    const key = JSON.stringify([connector, type])
    const group = groups.get(key) ?? { connector, type, ids: new Set() }
    group.ids.add(id)
    groups.set(key, group)
  }
  const parts: RefGroup[] = []
  for (const { connector, type, ids } of groups.values()) {
    const all = [...ids]
    for (let start = 0; start < all.length; start += 100) {
      parts.push({ connector, type, ids: all.slice(start, start + 100) })
    }
  }
  return parts
}

/** The secret strings of some credentials, longest first. */
export function secretValues(credentials: Credentials | undefined): string[] {
  if (!credentials) return []
  const values = [credentials.accessToken, credentials.refreshToken]
  for (const value of Object.values(credentials.extra ?? {})) values.push(value)
  return values
    .filter((value): value is string => isString(value) && value.length >= 6)
    .sort((a, b) => b.length - a.length)
}

/** Removes each secret from a text, then cuts the text. */
export function redact(text: string, secrets: readonly string[], max = 500): string {
  let out = text
  for (const secret of secrets) out = out.split(secret).join('[redacted]')
  return out.length > max ? `${out.slice(0, max)}…` : out
}

/** The ISO text of a time. `undefined` for a time that no date can hold. */
export function isoTime(ms: number): string | undefined {
  const date = new Date(ms)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
