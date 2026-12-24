import is from '@sindresorhus/is'

export type Dict = Record<string, unknown>

export function isDict(value: unknown): value is Dict {
  return is.plainObject(value)
}

type Defined<T> = { [K in keyof T]: Exclude<T[K], undefined> }

/** Leaves out each key that holds `undefined`. The order of the keys stays. */
export function defined<T extends object>(value: T): Partial<Defined<T>> {
  const entries = Object.entries(value).filter(([, item]) => item !== undefined)
  return Object.fromEntries(entries) as Partial<Defined<T>>
}

/** The list, or `undefined` when it is empty. */
export function filledList<T>(list: readonly T[]): T[] | undefined {
  return list.length > 0 ? [...list] : undefined
}

/** Splits an identifier into words: `list-for_repo`, `postMessage` and `HTTPServer` all split. */
export function words(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(word => word.length > 0)
}

function upperFirst(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function lowerFirst(text: string): string {
  // `URLParser` -> `urlParser`, `Issue` -> `issue`.
  const head = /^[A-Z]+(?![a-z])|^[A-Z]/.exec(text)?.[0] ?? ''
  return head.toLowerCase() + text.slice(head.length)
}

/** `list-for-repo` -> `listForRepo`. Capitals inside a part stay (`postMessage`). */
export function camel(text: string): string {
  const parts = text.split(/[^A-Za-z0-9]+/).filter(part => part.length > 0)
  const joined = parts.map((part, index) => (index === 0 ? lowerFirst(part) : upperFirst(part)))
  return joined.join('')
}

export function pascal(text: string): string {
  return upperFirst(camel(text))
}

/** `issueCreate` -> `Issue create`. */
export function humanize(text: string): string {
  const all = words(text).map(word => (/^[A-Z0-9]+$/.test(word) ? word : word.toLowerCase()))
  return upperFirst(all.join(' '))
}

/** Reads a JSON pointer (`/a/b~1c`). Returns `undefined` when a part is missing. */
export function pointerGet(root: unknown, pointer: string): unknown {
  if (pointer === '' || pointer === '/') return root
  let node: unknown = root
  for (const raw of pointer.replace(/^\//, '').split('/')) {
    const key = decodeURIComponent(raw).replaceAll('~1', '/').replaceAll('~0', '~')
    if (is.array(node)) node = node[Number(key)]
    else if (isDict(node)) node = node[key]
    else return undefined
  }
  return node
}

/** Returns `base`, or `base2`, `base3`… when `used` has it. Adds the result to `used`. */
export function unique(base: string, used: Set<string>, separator = ''): string {
  let name = base
  for (let n = 2; used.has(name); n++) name = `${base}${separator}${n}`
  used.add(name)
  return name
}

/** A string or pattern list, or a function. A string can have `*` wildcards. */
export type Filter<T> = ((operation: T) => boolean) | readonly (string | RegExp)[]

export function matches<T>(filter: Filter<T>, operation: T, keys: readonly string[]): boolean {
  if (is.function(filter)) return filter(operation)
  return filter.some(pattern => {
    if (is.regExp(pattern)) return keys.some(key => pattern.test(key))
    if (!pattern.includes('*')) return keys.includes(pattern)
    const source = pattern.split('*').map(part => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    const regex = new RegExp(`^${source.join('.*')}$`)
    return keys.some(key => regex.test(key))
  })
}

/** A valid JavaScript identifier from any text. */
export function identifier(text: string): string {
  const name = camel(text) || '_'
  return /^[0-9]/.test(name) || RESERVED.has(name) ? `_${name}` : name
}

const RESERVED = new Set(
  (
    'break case catch class const continue debugger default delete do else enum export extends ' +
    'false finally for function if import in instanceof new null return super switch this throw ' +
    'true try typeof var void while with yield let static implements interface package private ' +
    'protected public await defs operations index'
  ).split(' '),
)
