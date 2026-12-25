// A Biscuit record as JSON:API resources.
//
// The attributes are the attributes that `liveMirror` of `@biscuit-ts/dovetail` publishes. So a
// resource of the live feed and a resource of this file fill the same record. This file adds
// relationships to the shared resource, under other names than the ref attributes.
import { isArray, isPlainObject, isString } from '@sindresorhus/is'
import type {
  Json,
  Link,
  MirrorRecord,
  NativeType,
  QueryPage,
  RecordRef,
  SharedType,
} from '@biscuit-ts/core'
import {
  LINK_TYPE,
  SHARED_OPTIONAL_FIELDS,
  SHARED_TYPES,
  attributeName,
  nativeIdentifier,
  parseResourceId,
  resourceId,
  sharedIdentifier,
  sharedType,
  type ResourceIdentifier,
} from './names.js'
import { recordUrl, recordsUrl, type View } from './urls.js'

export interface JsonApiRelationship {
  data: ResourceIdentifier | ResourceIdentifier[] | null
  links?: { related: string }
}

/** A JSON:API resource object. */
export interface JsonApiResource {
  type: string
  id: string
  attributes?: Record<string, Json>
  relationships?: Record<string, JsonApiRelationship>
  meta?: Record<string, Json>
}

/** A JSON:API document with a list or with one resource. */
export interface JsonApiDocument<D = JsonApiResource[]> {
  data: D
  included?: JsonApiResource[]
  meta?: Record<string, Json>
  links?: Record<string, string | null>
}

/** The fields of a record that the mapping reads. A `StoredRecord` fits. */
export type RecordFields = Pick<
  MirrorRecord,
  'connector' | 'type' | 'id' | 'data' | 'url' | 'title' | 'updatedAt' | 'shared'
>

interface RefField {
  /** The name of the relationship. The ref attribute keeps the name of the shared field. */
  readonly relationship: string
  readonly many: boolean
  /** The shared type when nothing knows the type of the ref. */
  readonly fallback: SharedType
}

/**
 * The ref fields of the shared types, and the relationship of each one. `message.author` is the
 * ref (`{ connector, type, id }`). `message.authorRecord` is the record.
 */
export const REF_FIELDS: Readonly<Record<string, RefField>> = {
  author: { relationship: 'authorRecord', many: false, fallback: 'person' },
  thread: { relationship: 'threadRecord', many: false, fallback: 'thread' },
  assignees: { relationship: 'assigneeRecords', many: true, fallback: 'person' },
  repo: { relationship: 'repoRecord', many: false, fallback: 'repo' },
  series: { relationship: 'seriesRecord', many: false, fallback: 'event' },
}

/** The ref fields of each shared type. */
export const SHARED_REF_FIELDS: Readonly<Record<SharedType, readonly string[]>> = {
  person: [],
  message: ['author', 'thread'],
  thread: ['author'],
  'work-item': ['author', 'assignees', 'repo'],
  repo: [],
  // The calendar of an event has no shared type, and each person of an event is in an object
  // with a response. So only the series is a relationship.
  event: ['series'],
}

/** Says which shared type the record of a ref has. `undefined`: not known. */
export type SharedTypeResolver = (ref: RecordRef) => SharedType | undefined

export interface TypeIndex extends SharedTypeResolver {
  /** Remembers the shared type of a record. */
  learn(record: Pick<MirrorRecord, 'connector' | 'type' | 'shared'>): void
}

/** A connector, or the part of it that says which native type has which shared type. */
export interface TypeSource {
  readonly id: string
  readonly types: readonly Pick<NativeType, 'name' | 'shared'>[]
}

/**
 * Makes a resolver from connectors: `typeIndex(linear, github)`. It also learns from each
 * record that it gets. The request handler and the sink use one index.
 */
export function typeIndex(...sources: readonly TypeSource[]): TypeIndex {
  const known = new Map<string, SharedType>()
  const key = (connector: string, type: string): string => JSON.stringify([connector, type])
  for (const source of sources) {
    for (const type of source.types) {
      if (type.shared) known.set(key(source.id, type.name), type.shared)
    }
  }
  const index = ((ref: RecordRef) => known.get(key(ref.connector, ref.type))) as TypeIndex
  index.learn = record => {
    if (record.shared) known.set(key(record.connector, record.type), record.shared.type)
  }
  return index
}

export interface MappingOptions {
  /**
   * The shared type of the record of a ref. With no answer, `author` and `assignees` point at
   * a person, `thread` at a thread and `repo` at a repo.
   */
  readonly sharedTypeOf?: SharedTypeResolver
}

export function isRecordRef(value: unknown): value is RecordRef {
  return (
    isPlainObject(value) && isString(value.connector) && isString(value.type) && isString(value.id)
  )
}

function common(record: RecordFields): Record<string, Json> {
  return {
    ...(record.url === undefined ? {} : { url: record.url }),
    ...(record.title === undefined ? {} : { title: record.title }),
    ...(record.updatedAt === undefined ? {} : { updatedAt: record.updatedAt }),
  }
}

/**
 * The native resource: `biscuit-<connector>-<type>` with the id of the service. The attributes
 * are the native data, then `url`, `title` and `updatedAt` of the record. A native `id` or
 * `type` field has the name `nativeId` or `nativeType`. Data that is no object is in `value`.
 */
export function nativeResource(record: RecordFields): JsonApiResource {
  const attributes: Record<string, Json> = {}
  if (isPlainObject(record.data)) {
    for (const [key, value] of Object.entries(record.data)) attributes[attributeName(key)] = value
  } else {
    attributes.value = record.data
  }
  return { ...nativeIdentifier(record), attributes: { ...attributes, ...common(record) } }
}

/** The relationships of a shared resource, from its ref attributes. */
export function relationshipsOf(
  shared: SharedType,
  attributes: Readonly<Record<string, unknown>>,
  options: MappingOptions = {},
): Record<string, JsonApiRelationship> {
  const relationships: Record<string, JsonApiRelationship> = {}
  const identify = (ref: RecordRef, fallback: SharedType): ResourceIdentifier =>
    sharedIdentifier(ref, options.sharedTypeOf?.(ref) ?? fallback)
  for (const name of SHARED_REF_FIELDS[shared]) {
    const field = REF_FIELDS[name] as RefField
    const value = attributes[name]
    if (field.many) {
      const refs = isArray(value) ? value.filter(isRecordRef) : []
      relationships[field.relationship] = {
        data: refs.map(ref => identify(ref, field.fallback)),
        // WarpDrive needs a link for each related record that the document does not hold.
        ...(refs.length === 0 ? {} : { links: { related: recordsUrl(refs) } }),
      }
    } else if (isRecordRef(value)) {
      relationships[field.relationship] = {
        data: identify(value, field.fallback),
        links: { related: recordUrl(value, { view: 'shared' }) },
      }
    } else {
      relationships[field.relationship] = { data: null }
    }
  }
  return relationships
}

/**
 * The shared resource: `biscuit-<shared type>` with the id `<connector>:<type>:<id>`.
 * `undefined` for a record with no shared type.
 *
 * The attributes are the fields of the shared record, plus `url`, `title`, `updatedAt`,
 * `connector`, `nativeType` and `nativeId`. Each ref field is an attribute, and also a
 * relationship: `author` and `authorRecord`.
 */
export function sharedResource(
  record: RecordFields,
  options: MappingOptions = {},
): JsonApiResource | undefined {
  const { shared } = record
  if (!shared) return undefined
  const { type, ...fields } = shared
  // An absent optional field is `null`, as in the live feed: a merge then clears the old value.
  const absent = Object.fromEntries(SHARED_OPTIONAL_FIELDS[type].map(name => [name, null]))
  // The `title` of the record stays when the shared record has none.
  const attributes: Record<string, Json> = {
    ...absent,
    ...common(record),
    ...(JSON.parse(JSON.stringify(fields)) as Record<string, Json>),
    connector: record.connector,
    nativeType: record.type,
    nativeId: record.id,
  }
  return {
    ...sharedIdentifier(record, type),
    attributes,
    relationships: relationshipsOf(type, attributes, options),
  }
}

export interface ResourceOptions extends MappingOptions {
  /** Default: the shared resource when the record has a shared type, else the native one. */
  readonly view?: View
}

/**
 * The resource of a record. With `view: 'shared'`, a record with no shared type gives
 * `undefined`.
 */
export function toResource(
  record: RecordFields,
  options?: ResourceOptions & { view?: 'native' },
): JsonApiResource
export function toResource(
  record: RecordFields,
  options: ResourceOptions,
): JsonApiResource | undefined
export function toResource(
  record: RecordFields,
  options: ResourceOptions = {},
): JsonApiResource | undefined {
  if (options.view === 'native') return nativeResource(record)
  const shared = sharedResource(record, options)
  return options.view === 'shared' ? shared : (shared ?? nativeResource(record))
}

/**
 * Each resource of a record: the native one, then the shared one. It has the signature of the
 * `resource` option of `liveMirror`.
 */
export function toResources(record: RecordFields, options: MappingOptions = {}): JsonApiResource[] {
  const shared = sharedResource(record, options)
  return shared ? [nativeResource(record), shared] : [nativeResource(record)]
}

export interface DocumentOptions extends ResourceOptions {
  /** Also put the other resource of each record in `included`. Needs both schemas. */
  readonly both?: boolean
  /** More records for `included`, such as the records that the refs point at. */
  readonly included?: readonly RecordFields[]
}

const keyOf = (resource: ResourceIdentifier): string => JSON.stringify([resource.type, resource.id])

/**
 * A page of a query as a JSON:API document. `data` keeps the order of the page. Two copies of
 * one record (of two connections) give one resource. `meta.cursor` is the cursor of the page.
 */
export function toDocument(page: QueryPage, options: DocumentOptions = {}): JsonApiDocument {
  const seen = new Set<string>()
  /** The resources of a list that the document does not have yet. */
  const fresh = (list: readonly (JsonApiResource | undefined)[]): JsonApiResource[] =>
    list.filter((resource): resource is JsonApiResource => {
      if (!resource || seen.has(keyOf(resource))) return false
      seen.add(keyOf(resource))
      return true
    })
  const data = fresh(page.records.map(record => toResource(record, options)))
  const both = options.both ? page.records.flatMap(record => toResources(record, options)) : []
  const more = (options.included ?? []).map(
    record => toResource(record, { ...options, view: 'shared' }) ?? nativeResource(record),
  )
  const included = fresh([...both, ...more])
  return {
    data,
    ...(included.length === 0 ? {} : { included }),
    ...(page.cursor === undefined ? {} : { meta: { cursor: page.cursor } }),
  }
}

/** The refs that the shared records of a page point at, each one time. */
export function refsOf(records: readonly RecordFields[]): RecordRef[] {
  const refs = new Map<string, RecordRef>()
  for (const { shared } of records) {
    for (const ref of shared ? sharedRefs(shared) : []) refs.set(resourceId(ref), ref)
  }
  return [...refs.values()]
}

function sharedRefs(shared: NonNullable<RecordFields['shared']>): RecordRef[] {
  const fields = shared as unknown as Record<string, unknown>
  return SHARED_REF_FIELDS[shared.type]
    .flatMap(name => {
      const value = fields[name]
      return isArray(value) ? value : [value]
    })
    .filter(isRecordRef)
}

/** The id of the resource of a link. */
export function linkId(link: Link): string {
  return [resourceId(link.from), link.relation, link.source, resourceId(link.to)]
    .map(encodeURIComponent)
    .join('|')
}

/** A link as a `biscuit-link` resource. `fromId` and `toId` are ids of shared resources. */
export function linkResource(link: Link): JsonApiResource {
  return {
    type: LINK_TYPE,
    id: linkId(link),
    attributes: {
      relation: link.relation,
      source: link.source,
      from: { ...link.from },
      to: { ...link.to },
      fromId: resourceId(link.from),
      toId: resourceId(link.to),
    },
  }
}

const SHARED_BY_TYPE = new Map(SHARED_TYPES.map(shared => [sharedType(shared), shared]))

/** The shared type of a resource type: `work-item` for `biscuit-work-item`. */
export function sharedTypeOfResource(type: string): SharedType | undefined {
  return SHARED_BY_TYPE.get(type)
}

/**
 * Makes a resource of the live feed fit the schemas of this package. `liveMirror` publishes
 * the refs of a shared resource as attributes only. This adds the relationships. A resource
 * that has relationships, and each other resource, comes back as it is.
 */
export function normalizeResource(
  resource: JsonApiResource,
  options: MappingOptions = {},
): JsonApiResource {
  const shared = sharedTypeOfResource(resource.type)
  if (!shared || resource.relationships) return resource
  return { ...resource, relationships: relationshipsOf(shared, resource.attributes ?? {}, options) }
}

/** The record ref of a shared resource, from its id. */
export function refOfResource(resource: ResourceIdentifier): RecordRef | undefined {
  return sharedTypeOfResource(resource.type) ? parseResourceId(resource.id) : undefined
}
