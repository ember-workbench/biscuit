import { resolve } from 'node:path'
import type { JsonSchema, Pagination, RestOperation } from '@biscuit-ts/core'
import is from '@sindresorhus/is'
import { restName } from './names.js'
import {
  chosenPagination,
  chosenRisk,
  keep,
  Namer,
  type ReadOptions,
  type RestSourceOperation,
} from './options.js'
import { Bundler, Documents, MEMORY, parseDocument, type Def } from './schema.js'
import { defined, filledList, humanize, isDict, type Dict } from './util.js'

type Method = RestOperation['method']
type Location = 'path' | 'query' | 'header'

export interface OpenApiOptions extends ReadOptions<RestSourceOperation> {
  /** The path of the schema file. A relative `$ref` to another file starts here. */
  readonly file?: string
  /** Loads a file that a `$ref` names. Default: reads JSON or YAML from disk. */
  readonly load?: (path: string) => unknown
  /**
   * Parameters to leave out of the input, by name, or a function. Use it for a credential that
   * the schema lists as a parameter (Slack `token`) or a header that the connector sets.
   * The headers `Authorization`, `Accept` and `Content-Type` are always left out.
   */
  readonly omitParams?:
    | readonly string[]
    | ((param: { name: string; in: string }, operation: RestSourceOperation) => boolean)
  /** Text to put before each path, for example a Swagger 2 `basePath`. Default: none. */
  readonly pathPrefix?: string
}

const METHODS = ['get', 'put', 'post', 'delete', 'patch']
const IGNORED_METHODS = ['head', 'options', 'trace']
const FIXED_HEADERS = new Set(['authorization', 'accept', 'content-type'])
const PRIORITY: Record<Location, number> = { path: 0, query: 1, header: 2 }

const JSON_TYPE = /^application\/([\w.-]+\+)?json\b/i
const FORM_TYPE = /^application\/x-www-form-urlencoded\b/i
const MULTIPART_TYPE = /^multipart\/form-data\b/i

interface Body {
  readonly schema: unknown
  readonly uri: string
  readonly required: boolean
  readonly description?: string
  readonly encoding?: RestOperation['encoding']
  /** A media type that the contract cannot express (`text/plain`, a binary type). */
  readonly unsupported?: string
}

interface Param {
  readonly name: string
  readonly in: Location
  readonly required: boolean
  readonly schema: JsonSchema
}

/** The input of one action, while the reader builds it. */
interface InputParts {
  readonly properties: Record<string, JsonSchema>
  readonly locations: Record<string, Location | 'body'>
  readonly required: string[]
  additional?: unknown
  rules: JsonSchema
  /** The key of a body that stays whole. */
  bodyKey?: string
}

/** An object body with its properties at the top level of the input. */
interface Hoisted {
  readonly properties: Dict
  readonly required: string[]
  readonly additional: unknown
  readonly rules: Dict
  readonly uri: string
}

/** A path item, or another object of a document, after its `$ref`. */
interface Item {
  readonly value: Dict
  readonly uri: string
}

interface Response {
  readonly schema?: unknown
  readonly uri: string
  /** The response has a `Link` header. */
  readonly link: boolean
}

// Keywords of an object body that keep their meaning when its properties move to the top level.
const HOISTABLE = new Set([
  'type',
  'properties',
  'required',
  'additionalProperties',
  'description',
  'title',
  'example',
  'examples',
  'default',
  'deprecated',
  'nullable',
])
// Keywords of one `anyOf` or `oneOf` option that only constrain the properties.
const CONSTRAINT = new Set([
  'required',
  'properties',
  'additionalProperties',
  'description',
  'title',
])

const SIZE_PARAMS = ['per_page', 'page_size', 'pageSize', 'per-page', 'perPage', 'limit', 'count']
const CURSOR_PARAMS = [
  'cursor',
  'start_cursor',
  'startCursor',
  'after',
  'page_token',
  'pageToken',
  'next_token',
  'nextToken',
  'starting_after',
  'next_cursor',
]
const NEXT_KEYS = [
  'next_cursor',
  'nextCursor',
  'next_page_token',
  'nextPageToken',
  'next_token',
  'nextToken',
  'end_cursor',
  'endCursor',
]
const NEXT_PARENTS = ['response_metadata', 'meta', 'metadata', 'pagination', 'paging', 'page_info']
const MORE_KEYS = ['has_more', 'hasMore', 'has_next_page', 'hasNextPage']
const ITEM_KEYS = ['results', 'items', 'data', 'nodes', 'values', 'records', 'entries']

/** The text with no space around it, or `undefined` when nothing is left. */
function trimmed(value: unknown): string | undefined {
  return is.string(value) ? value.trim() || undefined : undefined
}

/**
 * Reads an OpenAPI 3.0 or 3.1 document, or a Swagger 2.0 document, and returns one data action
 * for each operation. `source` is the parsed document, or its JSON or YAML text.
 */
export function readOpenApi(source: unknown, options: OpenApiOptions): RestOperation[] {
  const root = is.string(source) ? parseDocument(source) : source
  if (!isDict(root) || !isDict(root['paths'])) {
    throw new Error('Not an OpenAPI document: it has no "paths" object.')
  }
  return new OpenApiReader(root, options).read()
}

function dictOf(value: unknown): Dict {
  return isDict(value) ? value : {}
}

function listOf(value: unknown): readonly unknown[] {
  return is.array(value) ? value : []
}

/** The operation, as the overrides see it. */
function sourceOf(connector: string, path: string, method: Method, raw: Dict): RestSourceOperation {
  const operationId = is.nonEmptyString(raw['operationId']) ? raw['operationId'] : undefined
  const tags = listOf(raw['tags']).filter(tag => is.string(tag))
  return {
    kind: 'rest',
    operation: `${method} ${path}`,
    method,
    path,
    ...defined({ operationId }),
    tags,
    ...defined({
      summary: trimmed(raw['summary']),
      description: trimmed(raw['description']),
    }),
    deprecated: raw['deprecated'] === true,
    defaultName: restName(connector, { method, path, operationId, tags }),
    raw,
  }
}

/** The title of an operation with no summary: the last part of its id or of its name. */
function titleOf(source: RestSourceOperation, name: string): string {
  return humanize(source.operationId?.split(/[/.:_]+/).at(-1) ?? name.split('.').at(-1)!)
}

function descriptionText({ description, summary, operation }: RestSourceOperation): string {
  return description ?? summary ?? operation
}

function descriptionOf(value: Dict): { description?: string } {
  const { description } = value
  return is.nonEmptyString(description) ? { description } : {}
}

/** Adds the description to a schema that has none. */
function withDescription(schema: JsonSchema, description: unknown): JsonSchema {
  if (!is.nonEmptyString(description) || is.string(schema['description'])) return schema
  return { ...schema, description }
}

function inputSchema({ properties, required, additional, rules }: InputParts): JsonSchema {
  return {
    type: 'object',
    properties,
    ...defined({
      required: filledList([...new Set(required)]),
      additionalProperties: additional,
    }),
    ...rules,
  }
}

/** The encoding of the body, when it is not JSON. */
function namedEncoding(body: Body | undefined): RestOperation['encoding'] {
  return body?.encoding === 'json' ? undefined : body?.encoding
}

function isLocation(value: unknown): value is Location {
  return value === 'path' || value === 'query' || value === 'header'
}

/** A Swagger 2 parameter is its own schema: `type`, `items`, `enum` are next to `name`. */
function swaggerParamSchema(value: Dict): Dict {
  const { name: _n, in: _i, required: _r, description: _d, ...rest } = value
  return rest
}

/** The schema of an OpenAPI 3 parameter: its own, or the one of its first media type. */
function paramSource(value: Dict): unknown {
  return value['schema'] ?? schemaIn(Object.values(dictOf(value['content']))[0]) ?? {}
}

/** The `schema` of a media type object. */
function schemaIn(media: unknown): unknown {
  return dictOf(media)['schema']
}

/** `true` for a response with a `Link` header. */
function hasLink(response: Dict): boolean {
  return Object.keys(dictOf(response['headers'])).some(header => header.toLowerCase() === 'link')
}

/** The JSON schema of an OpenAPI 3 response. */
function jsonSchemaOf(response: Dict): unknown {
  const content = dictOf(response['content'])
  const type = Object.keys(content).find(key => JSON_TYPE.test(key))
  return type === undefined ? undefined : schemaIn(content[type])
}

function encodingOf(type: string): RestOperation['encoding'] {
  if (JSON_TYPE.test(type)) return 'json'
  if (FORM_TYPE.test(type)) return 'form'
  return MULTIPART_TYPE.test(type) ? 'multipart' : undefined
}

/** JSON first, then form, then multipart, then the first type. */
function preferredType(types: readonly string[]): string | undefined {
  return (
    types.find(type => JSON_TYPE.test(type)) ??
    types.find(type => FORM_TYPE.test(type)) ??
    types.find(type => MULTIPART_TYPE.test(type)) ??
    types[0]
  )
}

/** The body of a Swagger 2 operation with `in: formData` parameters. */
function formBody(fields: readonly Dict[], consumes: readonly unknown[]): Omit<Body, 'uri'> {
  const properties: Dict = {}
  const required: string[] = []
  for (const { name, in: _i, required: need, ...rest } of fields) {
    properties[name as string] = rest
    if (need === true) required.push(name as string)
  }
  const multipart =
    fields.some(field => field['type'] === 'file') ||
    (consumes.length === 1 && MULTIPART_TYPE.test(String(consumes[0])))
  return {
    schema: { type: 'object', properties, required },
    required: required.length > 0,
    encoding: multipart ? 'multipart' : 'form',
  }
}

/** `true` for an option of `anyOf` or `oneOf` that only says which properties are needed. */
function onlyConstrains(option: unknown, taken: Readonly<Record<string, unknown>>): boolean {
  if (!isDict(option) || option['additionalProperties'] === false) return false
  if (!Object.keys(option).every(name => CONSTRAINT.has(name))) return false
  return !Object.keys(dictOf(option['properties'])).some(name => Object.hasOwn(taken, name))
}

/** `true` for the schema of an object that lists its properties. */
function isObjectSchema(schema: unknown): schema is Dict & { properties: Dict } {
  if (!isDict(schema) || !isDict(schema['properties'])) return false
  return schema['type'] === undefined || schema['type'] === 'object'
}

/**
 * `true` when there are properties, and no parameter has the name of one. `__proto__` is never
 * free: an assignment of this name sets the prototype of the input, and the property is lost.
 */
function isFree(properties: Dict, taken: Readonly<Record<string, unknown>>): boolean {
  const names = Object.keys(properties)
  return names.length > 0 && !names.some(name => name === '__proto__' || Object.hasOwn(taken, name))
}

/** `true` when each keyword keeps its meaning at the top level, apart from the `rules`. */
function hasHoistableKeys(schema: Dict, rules: Dict): boolean {
  return Object.keys(schema).every(
    key => HOISTABLE.has(key) || key.startsWith('x-') || Object.hasOwn(rules, key),
  )
}

/** The `anyOf` and `oneOf` that can stay. `undefined`: one of them must keep the body whole. */
function hoistRules(schema: Dict, taken: Readonly<Record<string, unknown>>): Dict | undefined {
  const rules: Dict = {}
  for (const key of ['anyOf', 'oneOf']) {
    const list = schema[key]
    if (list === undefined) continue
    if (!is.array(list) || !list.every(option => onlyConstrains(option, taken))) return undefined
    rules[key] = list
  }
  return rules
}

class OpenApiReader {
  private readonly uri: string
  private readonly documents: Documents
  private readonly bundler: Bundler
  private readonly swagger2: boolean
  private readonly namer: Namer<RestSourceOperation>

  constructor(
    private readonly root: Dict,
    private readonly options: OpenApiOptions,
  ) {
    this.uri = options.file ? resolve(options.file) : MEMORY
    this.documents = new Documents(this.uri, root, options.load)
    this.bundler = new Bundler(this.documents)
    this.swagger2 = is.string(root['swagger'])
    this.namer = new Namer(options)
  }

  read(): RestOperation[] {
    const out: RestOperation[] = []
    for (const [path, rawItem] of Object.entries(this.root['paths'] as Dict)) {
      const item = this.documents.deref(rawItem, this.uri)
      for (const [key, raw] of Object.entries(item.value)) {
        if (!isDict(raw)) continue
        const method = key.toUpperCase()
        if (IGNORED_METHODS.includes(key)) {
          this.warn(`${method} ${path}: skipped, the contract has no such method`)
        }
        if (!METHODS.includes(key)) continue
        const operation = this.operation(path, method as Method, raw, item)
        if (operation) out.push(operation)
      }
    }
    return out
  }

  private warn(message: string): void {
    this.options.warn?.(message)
  }

  private operation(
    path: string,
    method: Method,
    raw: Dict,
    item: Item,
  ): RestOperation | undefined {
    const source = sourceOf(this.options.connector, path, method, raw)
    if (!keep(source, this.options)) return undefined
    return this.build(source, this.namer.name(source), item)
  }

  private build(source: RestSourceOperation, name: string, item: Item): RestOperation {
    const { options } = this
    const { raw } = source
    const refs = new Set<Def>()
    const { params, body, parts } = this.readInput(source, item, refs)
    const input = this.bundler.bundle(inputSchema(parts), refs)

    const response = this.response(raw, item.uri)
    const output = this.output(response)
    const { bodyKey, locations } = parts
    const detected = this.pagination(params, bodyKey ? {} : parts.properties, locations, response)
    const pagination = chosenPagination(options, source, detected)

    return {
      kind: 'rest',
      name,
      connector: options.connector,
      title: source.summary ?? titleOf(source, name),
      description: descriptionText(source),
      risk: chosenRisk(options, source),
      input,
      ...defined({ output, scopes: filledList(this.scopes(raw)) }),
      generated: true,
      operation: source.operation,
      ...defined({ deprecated: source.deprecated || undefined }),
      method: source.method,
      path: (options.pathPrefix ?? '') + source.path,
      params: locations,
      ...defined({ encoding: namedEncoding(body), bodyKey, pagination }),
    }
  }

  private readInput(
    source: RestSourceOperation,
    item: Item,
    refs: Set<Def>,
  ): { params: Param[]; body: Body | undefined; parts: InputParts } {
    const { raw } = source
    const rawParams = [...listOf(item.value['parameters']), ...listOf(raw['parameters'])].map(
      param => this.documents.deref(param, item.uri),
    )
    const params = this.params(rawParams, source, refs)
    const body = this.swagger2 ? this.swaggerBody(rawParams, raw, source) : this.body(raw, item.uri)
    return { params, body, parts: this.inputParts(params, body, source, refs) }
  }

  /** The self-contained output schema. */
  private output(response: Response | undefined): JsonSchema | undefined {
    if (response?.schema === undefined || this.options.output === false) return undefined
    const refs = new Set<Def>()
    return this.bundler.bundle(this.bundler.convert(response.schema, response.uri, refs), refs)
  }

  /** The keys of the input: the parameters, then the body. */
  private inputParts(
    params: readonly Param[],
    body: Body | undefined,
    source: RestSourceOperation,
    refs: Set<Def>,
  ): InputParts {
    const parts: InputParts = { properties: {}, locations: {}, required: [], rules: {} }
    for (const param of params) {
      parts.properties[param.name] = param.schema
      parts.locations[param.name] = param.in
      if (param.required) parts.required.push(param.name)
    }
    if (!body) return parts
    const hoisted = this.hoist(body, parts.properties)
    if (hoisted) this.addHoisted(parts, hoisted, refs)
    else this.addWhole(parts, body, refs)
    if (body.unsupported) {
      this.warn(
        `${source.operation}: the body is "${body.unsupported}", which no encoding of the ` +
          `contract covers. The input key "${parts.bodyKey}" holds it as text.`,
      )
    }
    return parts
  }

  /** Puts each property of the body at the top level. */
  private addHoisted(parts: InputParts, hoisted: Hoisted, refs: Set<Def>): void {
    const { uri, additional } = hoisted
    for (const [key, schema] of Object.entries(hoisted.properties)) {
      parts.properties[key] = this.bundler.convert(schema, uri, refs)
      parts.locations[key] = 'body'
    }
    parts.required.push(...hoisted.required)
    parts.additional = isDict(additional) ? this.bundler.convert(additional, uri, refs) : additional
    parts.rules = this.bundler.convert(hoisted.rules, uri, refs)
  }

  /** Puts the whole body under one key. */
  private addWhole(parts: InputParts, body: Body, refs: Set<Def>): void {
    const key = ['body', 'requestBody', '_body'].find(name => !(name in parts.properties))
    const bodyKey = key ?? '__body'
    const schema = this.bundler.convert(body.schema, body.uri, refs)
    parts.properties[bodyKey] = withDescription(schema, body.description)
    parts.locations[bodyKey] = 'body'
    if (body.required) parts.required.push(bodyKey)
    parts.bodyKey = bodyKey
  }

  private omitted(param: { name: string; in: string }, source: RestSourceOperation): boolean {
    if (param.in === 'header' && FIXED_HEADERS.has(param.name.toLowerCase())) return true
    const omit = this.options.omitParams
    if (!omit) return false
    return is.function(omit) ? omit(param, source) : omit.includes(param.name)
  }

  /** The path, query and header parameters. An operation parameter replaces a path-item one. */
  private params(rawParams: readonly Item[], source: RestSourceOperation, refs: Set<Def>): Param[] {
    const byKey = new Map<string, Param>()
    for (const { value, uri } of rawParams) {
      const { name, in: where } = value
      if (!is.string(name) || !isLocation(where)) continue
      if (this.omitted({ name, in: where }, source)) continue
      byKey.set(`${where}:${name}`, {
        name,
        in: where,
        required: where === 'path' || value['required'] === true,
        schema: this.paramSchema(value, uri, refs),
      })
    }
    return this.oneLocation([...byKey.values()], source)
  }

  private paramSchema(value: Dict, uri: string, refs: Set<Def>): JsonSchema {
    const schema = this.bundler.convert(
      this.swagger2 ? swaggerParamSchema(value) : paramSource(value),
      uri,
      refs,
    )
    return {
      ...withDescription(schema, value['description']),
      ...(value['deprecated'] === true ? { deprecated: true } : {}),
    }
  }

  /** The input is flat, so one name can have one location only. */
  private oneLocation(params: Param[], source: RestSourceOperation): Param[] {
    const byName = new Map<string, Param>()
    for (const param of params.sort((a, b) => PRIORITY[a.in] - PRIORITY[b.in])) {
      const taken = byName.get(param.name)
      if (taken) {
        this.warn(
          `${source.operation}: dropped the ${param.in} parameter "${param.name}", ` +
            `the ${taken.in} parameter has the same name`,
        )
      } else byName.set(param.name, param)
    }
    return [...byName.values()]
  }

  /** The request body of an OpenAPI 3 operation. JSON first, then form, then multipart. */
  private body(raw: Dict, uri: string): Body | undefined {
    if (raw['requestBody'] === undefined) return undefined
    const request = this.documents.deref(raw['requestBody'], uri)
    const content = request.value['content']
    if (!isDict(content)) return undefined
    const type = preferredType(Object.keys(content))
    if (type === undefined) return undefined
    const base = {
      uri: request.uri,
      required: request.value['required'] === true,
      ...descriptionOf(request.value),
    }
    const encoding = encodingOf(type)
    if (!encoding) return { ...base, schema: { type: 'string' }, unsupported: type }
    // A media type with no schema says nothing about the body: the action has none.
    const schema = schemaIn(content[type])
    return schema === undefined ? undefined : { ...base, schema, encoding }
  }

  /** Swagger 2: one `in: body` parameter, or a set of `in: formData` parameters. */
  private swaggerBody(
    rawParams: readonly Item[],
    raw: Dict,
    source: RestSourceOperation,
  ): Body | undefined {
    const inBody = rawParams.find(param => param.value['in'] === 'body')
    if (inBody) {
      return {
        schema: inBody.value['schema'] ?? {},
        uri: inBody.uri,
        required: inBody.value['required'] === true,
        ...descriptionOf(inBody.value),
        encoding: 'json',
      }
    }
    const fields = rawParams
      .map(param => param.value)
      .filter(
        ({ name, in: where }) =>
          where === 'formData' &&
          is.string(name) &&
          !this.omitted({ name, in: 'formData' }, source),
      )
    if (fields.length === 0) return undefined
    const consumes = [raw['consumes'], this.root['consumes']].find(list => is.array(list)) ?? []
    return { ...formBody(fields, consumes as readonly unknown[]), uri: this.uri }
  }

  /**
   * The properties of an object body, to put at the top level of the input. Returns
   * `undefined` when the body must stay whole: it is not a plain object, it has a keyword
   * that changes meaning at the top level (`oneOf`), or a property has the name of a parameter.
   */
  private hoist(body: Body, taken: Readonly<Record<string, unknown>>): Hoisted | undefined {
    if (body.unsupported) return undefined
    const { schema, uri } = this.hoistSource(body)
    if (!isObjectSchema(schema)) return undefined
    const { properties } = schema
    if (!isFree(properties, taken)) return undefined
    const rules = hoistRules(schema, taken)
    if (!rules || !hasHoistableKeys(schema, rules)) return undefined
    const required = listOf(schema['required']).filter(
      (name): name is string => is.string(name) && Object.hasOwn(properties, name),
    )
    return { properties, required, additional: schema['additionalProperties'], rules, uri }
  }

  /** The schema of the body. Follows a `$ref` that stands alone. */
  private hoistSource({ schema, uri }: Body): { schema: unknown; uri: string } {
    if (!isDict(schema) || !is.string(schema['$ref'])) return { schema, uri }
    if (Object.keys(schema).length !== 1) return { schema, uri }
    const target = this.documents.deref(schema, uri)
    return { schema: target.value, uri: target.uri }
  }

  /** The first 2xx response with a JSON schema, or else the first 2xx response. */
  private response(raw: Dict, uri: string): Response | undefined {
    const responses = raw['responses']
    if (!isDict(responses)) return undefined
    const codes = Object.keys(responses)
      .filter(code => /^2(\d\d|xx)$/i.test(code))
      .sort()
    let first: Response | undefined
    for (const code of codes) {
      const response = this.documents.deref(responses[code], uri)
      const schema = this.swagger2 ? response.value['schema'] : jsonSchemaOf(response.value)
      const found: Response = {
        ...(schema === undefined ? {} : { schema }),
        uri: response.uri,
        link: hasLink(response.value),
      }
      if (schema !== undefined) return found
      first ??= found
    }
    return first
  }

  /** The scopes of each security requirement of the operation, or of the document. */
  private scopes(raw: Dict): string[] {
    const security = is.array(raw['security']) ? raw['security'] : this.root['security']
    const scopes = listOf(security)
      .flatMap(requirement => Object.values(dictOf(requirement)))
      .flatMap(list => listOf(list).filter(scope => is.string(scope)))
    return [...new Set(scopes)].sort()
  }

  /** Looks one level into the raw output schema for a property. Follows `$ref`. */
  private outputProperties(schema: unknown, uri: string): { props: Dict; uri: string } {
    const target = this.documents.deref(schema, uri)
    return { props: dictOf(target.value['properties']), uri: target.uri }
  }

  private pagination(
    params: readonly Param[],
    bodyProperties: Readonly<Record<string, unknown>>,
    locations: Readonly<Record<string, string>>,
    response: Response | undefined,
  ): Pagination | undefined {
    const query = params.filter(param => param.in === 'query').map(param => param.name)
    if (query.includes('page')) {
      const sizeParam = SIZE_PARAMS.find(name => query.includes(name))
      return { style: 'page', pageParam: 'page', ...defined({ sizeParam }) }
    }
    const inputs = [
      ...query,
      ...Object.keys(bodyProperties).filter(key => locations[key] === 'body'),
    ]
    const cursorParam = CURSOR_PARAMS.find(name => inputs.includes(name))
    return (
      (cursorParam && this.cursorPages(cursorParam, response)) ||
      (response?.link ? { style: 'link-header' } : undefined)
    )
  }

  /** The pages of an output that shows the next cursor. */
  private cursorPages(cursorParam: string, response: Response | undefined): Pagination | undefined {
    if (response?.schema === undefined) return undefined
    const top = this.outputProperties(response.schema, response.uri)
    const names = Object.keys(top.props)
    const nextPath = NEXT_KEYS.find(key => names.includes(key)) ?? this.nestedNext(top)
    if (nextPath === undefined) return undefined
    const arrays = names.filter(
      name => this.documents.deref(top.props[name], top.uri).value['type'] === 'array',
    )
    const only = arrays.length === 1 ? arrays[0] : undefined
    return {
      style: 'cursor',
      cursorParam,
      nextPath,
      ...defined({
        itemsPath: ITEM_KEYS.find(key => arrays.includes(key)) ?? only,
        hasMorePath: MORE_KEYS.find(key => names.includes(key)),
      }),
    }
  }

  /** The path of a next cursor one level down. */
  private nestedNext(top: { props: Dict; uri: string }): string | undefined {
    for (const parent of NEXT_PARENTS) {
      if (!Object.hasOwn(top.props, parent)) continue
      const { props } = this.outputProperties(top.props[parent], top.uri)
      const key = NEXT_KEYS.find(candidate => Object.hasOwn(props, candidate))
      if (key) return `${parent}.${key}`
    }
    return undefined
  }
}
