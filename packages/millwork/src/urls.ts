// The URLs of the requests. A `biscuit:` URL holds each fact of a request, so it is also the
// cache key of its document, and a `links.next` or a `links.related` is a full request.
import { isArray, isPlainObject } from '@sindresorhus/is'
import type { Json, Query, RecordRef } from '@biscuit-ts/core'
import { parseResourceId, resourceId } from './names.js'

/** Each request URL of this package starts with this. */
export const URL_SCHEME = 'biscuit:'

/** Which resource a record becomes. `auto`: shared for a query with `shared: true`. */
export type View = 'shared' | 'native'

export interface RequestOptions {
  /** `shared`: the shared resource. `native`: the native resource. */
  readonly view?: View
  /** Also load the records that the ref fields of the page point at. */
  readonly include?: boolean
}

export type ParsedRequest =
  | { readonly kind: 'query'; readonly query: Query; readonly options: RequestOptions }
  | { readonly kind: 'record'; readonly ref: RecordRef; readonly options: RequestOptions }
  | { readonly kind: 'records'; readonly refs: readonly RecordRef[] }
  | { readonly kind: 'links'; readonly ref: RecordRef }

/** JSON with the keys of each object in order, so one query has one text. */
export function stableJson(value: unknown): string {
  const sort = (input: unknown): unknown => {
    if (isArray(input)) return input.map(sort)
    if (!isPlainObject(input)) return input
    return Object.fromEntries(
      Object.keys(input)
        .sort()
        .filter(key => input[key] !== undefined)
        .map(key => [key, sort(input[key])]),
    )
  }
  return JSON.stringify(sort(value))
}

const seg = encodeURIComponent

function optionText(options: RequestOptions): string {
  const params = new URLSearchParams()
  if (options.view !== undefined) params.set('view', options.view)
  if (options.include === true) params.set('include', '1')
  return params.toString()
}

function readOptions(params: URLSearchParams): RequestOptions {
  const view = params.get('view')
  return {
    ...(view === 'shared' || view === 'native' ? { view } : {}),
    ...(params.get('include') === '1' ? { include: true } : {}),
  }
}

const refPath = (ref: RecordRef): string => `${seg(ref.connector)}/${seg(ref.type)}/${seg(ref.id)}`

/** The URL of a query. Two equal queries have the same URL. */
export function queryUrl(query: Query, options: RequestOptions = {}): string {
  const rest = optionText(options)
  return `${URL_SCHEME}query?q=${seg(stableJson(query))}${rest === '' ? '' : `&${rest}`}`
}

/** The URL of one record. */
export function recordUrl(ref: RecordRef, options: RequestOptions = {}): string {
  const rest = optionText(options)
  return `${URL_SCHEME}record/${refPath(ref)}${rest === '' ? '' : `?${rest}`}`
}

/** The URL of a list of records, for a `links.related` of a list of refs. */
export function recordsUrl(refs: readonly RecordRef[]): string {
  return `${URL_SCHEME}records?${refs.map(ref => `ref=${seg(resourceId(ref))}`).join('&')}`
}

/** The URL of the links of a record. */
export function linksUrl(ref: RecordRef): string {
  return `${URL_SCHEME}links/${refPath(ref)}`
}

function readRef(path: string): RecordRef | undefined {
  const parts = path.split('/')
  if (parts.length !== 3) return undefined
  try {
    const [connector, type, id] = parts.map(part => decodeURIComponent(part)) as [
      string,
      string,
      string,
    ]
    return connector === '' || type === '' || id === '' ? undefined : { connector, type, id }
  } catch {
    return undefined
  }
}

function readQuery(params: URLSearchParams): ParsedRequest | undefined {
  let query: Json
  try {
    query = JSON.parse(params.get('q') ?? '') as Json
  } catch {
    return undefined
  }
  if (!isPlainObject(query)) return undefined
  return { kind: 'query', query: query as Query, options: readOptions(params) }
}

function readRefs(params: URLSearchParams): ParsedRequest | undefined {
  const refs = params.getAll('ref').map(parseResourceId)
  if (refs.some(ref => ref === undefined)) return undefined
  return { kind: 'records', refs: refs as RecordRef[] }
}

/** Reads `record/<ref>` and `links/<ref>`. */
function readRefPath(path: string, params: URLSearchParams): ParsedRequest | undefined {
  const kind = path.startsWith('record/') ? 'record' : 'links'
  if (!path.startsWith(`${kind}/`)) return undefined
  const ref = readRef(path.slice(kind.length + 1))
  if (!ref) return undefined
  return kind === 'record' ? { kind, ref, options: readOptions(params) } : { kind, ref }
}

/** Reads a URL of this file. `undefined` for each other URL. */
export function parseUrl(url: string): ParsedRequest | undefined {
  if (!url.startsWith(URL_SCHEME)) return undefined
  const rest = url.slice(URL_SCHEME.length)
  const mark = rest.indexOf('?')
  const path = mark === -1 ? rest : rest.slice(0, mark)
  const params = new URLSearchParams(mark === -1 ? '' : rest.slice(mark + 1))
  if (path === 'query') return readQuery(params)
  if (path === 'records') return readRefs(params)
  return readRefPath(path, params)
}
