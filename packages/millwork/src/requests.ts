// Request builders and the handler that answers them with the Biscuit client.
import { isArray } from '@sindresorhus/is'
import type { Link, Query, QueryPage, RecordRef, StoredRecord } from '@biscuit-ts/core'
import type { Handler, NextFn, withReactiveResponse } from '@warp-drive/core/request'
import type { RequestContext } from '@warp-drive/core/types/request'
import { rememberDocument } from './documents.js'
import { resourceId } from './names.js'
import {
  linkResource,
  refsOf,
  toDocument,
  toResource,
  typeIndex,
  type JsonApiDocument,
  type JsonApiResource,
  type SharedTypeResolver,
  type TypeIndex,
} from './resource.js'
import { completeResource, type BiscuitLink } from './schemas.js'
import {
  linksUrl,
  parseUrl,
  queryUrl,
  recordUrl,
  type ParsedRequest,
  type RequestOptions,
} from './urls.js'

/**
 * The part of the Biscuit client that the handler calls. `createClient` of
 * `@biscuit-ts/server/client` fits.
 */
export interface BiscuitRecordsClient {
  query(query: Query): Promise<QueryPage>
  readonly records: {
    get(ref: RecordRef): Promise<StoredRecord | undefined>
    links(ref: RecordRef): Promise<readonly Link[]>
  }
}

type Request<T> = ReturnType<typeof withReactiveResponse<T>>

function request<T>(url: string, op: string): Request<T> {
  // The URL is the cache key: one query has one document, and each page has its own.
  return { url, method: 'GET', op, cacheOptions: { key: url } } as unknown as Request<T>
}

/**
 * A query of the mirror: `store.request(queryRecords({ type: 'work-item', shared: true }))`.
 * A query with `shared: true` gives shared records. Each other query gives native records, and
 * the store needs the schema of the native type (`nativeSchema`).
 */
export function queryRecords<T = unknown>(
  query: Query,
  options: RequestOptions = {},
): Request<T[]> {
  return request(queryUrl(query, options), 'query')
}

/** One record. Default: its shared record when it has a shared type. */
export function findRecord<T = unknown>(ref: RecordRef, options: RequestOptions = {}): Request<T> {
  return request(recordUrl(ref, options), 'findRecord')
}

/** The links from and to a record, as `biscuit-link` records. */
export function linksOf(ref: RecordRef): Request<BiscuitLink[]> {
  return request(linksUrl(ref), 'query')
}

/** Thrown by the handler when the mirror has no such record, or the caller cannot see it. */
export class RecordNotFoundError extends Error {
  readonly status = 404
  readonly code = 'NOT_FOUND'
  readonly ref: RecordRef

  constructor(ref: RecordRef) {
    super(`Biscuit has no record ${resourceId(ref)}.`)
    this.name = 'RecordNotFoundError'
    this.ref = ref
  }
}

export interface HandlerOptions {
  /** The shared type of a ref. The handler also learns from each record that it reads. */
  readonly sharedTypeOf?: SharedTypeResolver | TypeIndex
}

/** The most ids in one query for related records. The store allows 500 for a page. */
const IDS_PER_QUERY = 200

/**
 * A WarpDrive request handler. It answers each `biscuit:` URL (the builders of this package,
 * `links.next` and `links.related`) with a JSON:API document. Each other request goes to the
 * next handler.
 */
export function biscuitHandler(
  client: BiscuitRecordsClient,
  options: HandlerOptions = {},
): Handler {
  const given = options.sharedTypeOf
  const index: TypeIndex = given && 'learn' in given ? given : typeIndex()
  const sharedTypeOf: SharedTypeResolver = ref => index(ref) ?? given?.(ref)

  async function fetchRefs(refs: readonly RecordRef[]): Promise<StoredRecord[]> {
    const groups = new Map<string, RecordRef[]>()
    for (const ref of refs) {
      const key = JSON.stringify([ref.connector, ref.type])
      groups.set(key, [...(groups.get(key) ?? []), ref])
    }
    const found: StoredRecord[] = []
    for (const group of groups.values()) {
      const first = group[0] as RecordRef
      for (let at = 0; at < group.length; at += IDS_PER_QUERY) {
        const ids = group.slice(at, at + IDS_PER_QUERY).map(ref => ref.id)
        const page = await client.query({
          connectors: [first.connector],
          type: first.type,
          ids,
          limit: ids.length,
        })
        found.push(...page.records)
      }
    }
    for (const record of found) index.learn(record)
    return found
  }

  async function related(records: readonly StoredRecord[]): Promise<StoredRecord[]> {
    const have = new Set(records.map(resourceId))
    return fetchRefs(refsOf(records).filter(ref => !have.has(resourceId(ref))))
  }

  async function recordList(refs: readonly RecordRef[]): Promise<JsonApiDocument> {
    const records = await fetchRefs(refs)
    // The order of the refs, not the order of the answers.
    const order = new Map(refs.map((ref, at) => [resourceId(ref), at]))
    records.sort((a, b) => (order.get(resourceId(a)) ?? 0) - (order.get(resourceId(b)) ?? 0))
    return toDocument({ records }, { sharedTypeOf })
  }

  async function oneRecord(
    ref: RecordRef,
    { view, include }: RequestOptions,
  ): Promise<JsonApiDocument<JsonApiResource>> {
    const record = await client.records.get(ref)
    if (!record) throw new RecordNotFoundError(ref)
    index.learn(record)
    const more = include ? await related([record]) : []
    const data = toResource(record, { sharedTypeOf, ...(view ? { view } : {}) })
    if (!data) throw new RecordNotFoundError(ref)
    const { included } = toDocument({ records: [] }, { sharedTypeOf, included: more })
    return { data, ...(included ? { included } : {}) }
  }

  async function queryPage(query: Query, options: RequestOptions): Promise<JsonApiDocument> {
    const page = await client.query(query)
    for (const record of page.records) index.learn(record)
    const included = options.include ? await related(page.records) : []
    const view = options.view ?? (query.shared === true ? 'shared' : 'native')
    const document = toDocument(page, { sharedTypeOf, view, included })
    if (page.cursor === undefined) return document
    return { ...document, links: { next: queryUrl({ ...query, cursor: page.cursor }, options) } }
  }

  async function answer(
    parsed: ParsedRequest,
  ): Promise<JsonApiDocument | JsonApiDocument<JsonApiResource>> {
    switch (parsed.kind) {
      case 'links':
        return { data: (await client.records.links(parsed.ref)).map(linkResource) }
      case 'records':
        return recordList(parsed.refs)
      case 'record':
        return oneRecord(parsed.ref, parsed.options)
      case 'query':
        return queryPage(parsed.query, parsed.options)
    }
  }

  return {
    request<T>(context: RequestContext, next: NextFn<T>) {
      const url = context.request.url
      const parsed = url === undefined ? undefined : parseUrl(url)
      if (!parsed) return next(context.request)
      return answer(parsed).then(answered => {
        const { store } = context.request
        if (!store) return answered
        // A field that the record lost must not keep its last value in the cache.
        const complete = (resource: JsonApiResource): JsonApiResource =>
          completeResource(store.schema, resource)
        const document = {
          ...answered,
          data: isArray(answered.data) ? answered.data.map(complete) : complete(answered.data),
          ...(answered.included ? { included: answered.included.map(complete) } : {}),
        }
        if (parsed.kind !== 'record') rememberDocument(store, url as string, document)
        return document
      }) as Promise<T>
    },
  }
}
