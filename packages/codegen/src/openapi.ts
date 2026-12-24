import { resolve } from 'node:path'
import type { JsonSchema, Pagination, RestOperation } from '@biscuit-ts/core'
import is from '@sindresorhus/is'
import { restName } from './names.js'
import { defaultRisk, keep, Namer, type ReadOptions, type RestSourceOperation } from './options.js'
import { Bundler, Documents, MEMORY, parseDocument, type Def } from './schema.js'
import { humanize, isDict, type Dict } from './util.js'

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

const METHODS = ['get', 'put', 'post', 'delete', 'patch'] as const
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
      for (const key of Object.keys(item.value)) {
        const raw = item.value[key]
        if (IGNORED_METHODS.includes(key) && isDict(raw)) {
          this.warn(`${key.toUpperCase()} ${path}: skipped, the contract has no such method`)
        }
        if (!(METHODS as readonly string[]).includes(key) || !isDict(raw)) continue
        const operation = this.operation(path, key.toUpperCase() as Method, raw, item)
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
    item: { value: Dict; uri: string },
  ): RestOperation | undefined {
    const { options } = this
    const operationId = is.nonEmptyString(raw['operationId']) ? raw['operationId'] : undefined
    const tags = is.array(raw['tags']) ? raw['tags'].filter(tag => is.string(tag)) : []
    const summary = trimmed(raw['summary'])
    const description = trimmed(raw['description'])
    const source: RestSourceOperation = {
      kind: 'rest',
      operation: `${method} ${path}`,
      method,
      path,
      ...(operationId ? { operationId } : {}),
      tags,
      ...(summary ? { summary } : {}),
      ...(description ? { description } : {}),
      deprecated: raw['deprecated'] === true,
      defaultName: restName(options.connector, { method, path, operationId, tags }),
      raw,
    }
    if (!keep(source, options)) return undefined
    const name = this.namer.name(source)

    const rawParams = [
      ...(is.array(item.value['parameters']) ? item.value['parameters'] : []).map(param =>
        this.documents.deref(param, item.uri),
      ),
      ...(is.array(raw['parameters']) ? raw['parameters'] : []).map(param =>
        this.documents.deref(param, item.uri),
      ),
    ]
    const refs = new Set<Def>()
    const params = this.params(rawParams, source, refs)
    const body = this.swagger2 ? this.swaggerBody(rawParams, raw, source) : this.body(raw, item.uri)

    const properties: Record<string, JsonSchema> = {}
    const locations: Record<string, 'path' | 'query' | 'header' | 'body'> = {}
    const required: string[] = []
    for (const param of params) {
      properties[param.name] = param.schema
      locations[param.name] = param.in
      if (param.required) required.push(param.name)
    }
    let bodyKey: string | undefined
    let additional: unknown
    let rules: JsonSchema = {}
    if (body) {
      const hoisted = this.hoist(body, properties)
      if (hoisted) {
        for (const [key, schema] of Object.entries(hoisted.properties)) {
          properties[key] = this.bundler.convert(schema, hoisted.uri, refs)
          locations[key] = 'body'
        }
        required.push(...hoisted.required)
        additional = hoisted.additional
        if (isDict(additional)) additional = this.bundler.convert(additional, hoisted.uri, refs)
        rules = this.bundler.convert(hoisted.rules, hoisted.uri, refs)
      } else {
        bodyKey = ['body', 'requestBody', '_body'].find(key => !(key in properties)) ?? '__body'
        const schema = this.bundler.convert(body.schema, body.uri, refs)
        properties[bodyKey] =
          body.description && !is.string(schema['description'])
            ? { ...schema, description: body.description }
            : schema
        locations[bodyKey] = 'body'
        if (body.required) required.push(bodyKey)
      }
      if (body.unsupported) {
        this.warn(
          `${source.operation}: the body is "${body.unsupported}", which no encoding of the ` +
            `contract covers. The input key "${bodyKey ?? 'body'}" holds it as text.`,
        )
      }
    }
    const input = this.bundler.bundle(
      {
        type: 'object',
        properties,
        ...(required.length > 0 ? { required: [...new Set(required)] } : {}),
        ...(additional === undefined ? {} : { additionalProperties: additional }),
        ...rules,
      },
      refs,
    )

    const response = this.response(raw, item.uri)
    let output: JsonSchema | undefined
    if (response?.schema !== undefined && options.output !== false) {
      const outRefs = new Set<Def>()
      output = this.bundler.bundle(
        this.bundler.convert(response.schema, response.uri, outRefs),
        outRefs,
      )
    }
    const detected = this.pagination(params, bodyKey ? {} : properties, locations, response)
    const pagination = options.pagination ? options.pagination(source, detected) : detected
    const scopes = this.scopes(raw)
    const idTail = operationId?.split(/[/.:_]+/).at(-1)

    return {
      kind: 'rest',
      name,
      connector: options.connector,
      title: summary ?? humanize(idTail ?? name.split('.').at(-1)!),
      description: description ?? summary ?? source.operation,
      risk: options.risk?.(source, defaultRisk(source)) ?? defaultRisk(source),
      input,
      ...(output ? { output } : {}),
      ...(scopes.length > 0 ? { scopes } : {}),
      generated: true,
      operation: source.operation,
      ...(source.deprecated ? { deprecated: true } : {}),
      method,
      path: (options.pathPrefix ?? '') + path,
      params: locations,
      ...(body?.encoding && body.encoding !== 'json' ? { encoding: body.encoding } : {}),
      ...(bodyKey ? { bodyKey } : {}),
      ...(pagination ? { pagination } : {}),
    }
  }

  private omitted(param: { name: string; in: string }, source: RestSourceOperation): boolean {
    if (param.in === 'header' && FIXED_HEADERS.has(param.name.toLowerCase())) return true
    const omit = this.options.omitParams
    if (!omit) return false
    return is.function(omit) ? omit(param, source) : omit.includes(param.name)
  }

  /** The path, query and header parameters. An operation parameter replaces a path-item one. */
  private params(
    rawParams: readonly { value: Dict; uri: string }[],
    source: RestSourceOperation,
    refs: Set<Def>,
  ): Param[] {
    const byKey = new Map<string, Param>()
    for (const { value, uri } of rawParams) {
      const name = value['name']
      const where = value['in']
      if (!is.string(name) || !is.string(where)) continue
      if (where !== 'path' && where !== 'query' && where !== 'header') continue
      if (this.omitted({ name, in: where }, source)) continue
      let schema: JsonSchema
      if (this.swagger2) {
        // A Swagger 2 parameter is its own schema: `type`, `items`, `enum` are next to `name`.
        const { name: _n, in: _i, required: _r, description: _d, ...rest } = value
        schema = this.bundler.convert(rest, uri, refs)
      } else {
        const content = isDict(value['content']) ? Object.values(value['content'])[0] : undefined
        const raw = value['schema'] ?? (isDict(content) ? content['schema'] : undefined)
        schema = this.bundler.convert(raw ?? {}, uri, refs)
      }
      const extra: Dict = {}
      if (is.nonEmptyString(value['description']) && !is.string(schema['description'])) {
        extra['description'] = value['description']
      }
      if (value['deprecated'] === true) extra['deprecated'] = true
      byKey.set(`${where}:${name}`, {
        name,
        in: where,
        required: where === 'path' || value['required'] === true,
        schema: { ...schema, ...extra },
      })
    }
    // The input is flat, so one name can have one location only.
    const byName = new Map<string, Param>()
    const sorted = [...byKey.values()].sort((a, b) => PRIORITY[a.in] - PRIORITY[b.in])
    for (const param of sorted) {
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
    const types = Object.keys(content)
    const type =
      types.find(key => JSON_TYPE.test(key)) ??
      types.find(key => FORM_TYPE.test(key)) ??
      types.find(key => MULTIPART_TYPE.test(key)) ??
      types[0]
    if (type === undefined) return undefined
    const media = content[type]
    const description = request.value['description']
    const base = {
      uri: request.uri,
      required: request.value['required'] === true,
      ...(is.nonEmptyString(description) ? { description } : {}),
    }
    const schema = isDict(media) ? media['schema'] : undefined
    const known = JSON_TYPE.test(type) || FORM_TYPE.test(type) || MULTIPART_TYPE.test(type)
    if (!known) return { ...base, schema: { type: 'string' }, unsupported: type }
    // A media type with no schema says nothing about the body: the action has none.
    if (schema === undefined) return undefined
    if (JSON_TYPE.test(type)) return { ...base, schema, encoding: 'json' }
    return { ...base, schema, encoding: FORM_TYPE.test(type) ? 'form' : 'multipart' }
  }

  /** Swagger 2: one `in: body` parameter, or a set of `in: formData` parameters. */
  private swaggerBody(
    rawParams: readonly { value: Dict; uri: string }[],
    raw: Dict,
    source: RestSourceOperation,
  ): Body | undefined {
    const inBody = rawParams.find(param => param.value['in'] === 'body')
    if (inBody) {
      const description = inBody.value['description']
      return {
        schema: inBody.value['schema'] ?? {},
        uri: inBody.uri,
        required: inBody.value['required'] === true,
        ...(is.nonEmptyString(description) ? { description } : {}),
        encoding: 'json',
      }
    }
    const fields = rawParams.filter(
      param =>
        param.value['in'] === 'formData' &&
        is.string(param.value['name']) &&
        !this.omitted({ name: param.value['name'], in: 'formData' }, source),
    )
    if (fields.length === 0) return undefined
    const properties: Dict = {}
    const required: string[] = []
    let file = false
    for (const { value } of fields) {
      const { name, in: _i, required: need, ...rest } = value
      if (rest['type'] === 'file') file = true
      properties[name as string] = rest
      if (need === true) required.push(name as string)
    }
    const consumes = [raw['consumes'], this.root['consumes']].find(list => is.array(list)) ?? []
    const multipart =
      file || (consumes.some(type => MULTIPART_TYPE.test(String(type))) && consumes.length === 1)
    return {
      schema: { type: 'object', properties, required },
      uri: this.uri,
      required: required.length > 0,
      encoding: multipart ? 'multipart' : 'form',
    }
  }

  /**
   * The properties of an object body, to put at the top level of the input. Returns
   * `undefined` when the body must stay whole: it is not a plain object, it has a keyword
   * that changes meaning at the top level (`oneOf`), or a property has the name of a parameter.
   */
  private hoist(
    body: Body,
    taken: Readonly<Record<string, unknown>>,
  ):
    | { properties: Dict; required: string[]; additional: unknown; rules: Dict; uri: string }
    | undefined {
    if (body.unsupported) return undefined
    let schema = body.schema
    let uri = body.uri
    if (isDict(schema) && is.string(schema['$ref']) && Object.keys(schema).length === 1) {
      const target = this.documents.deref(schema, uri)
      schema = target.value
      uri = target.uri
    }
    if (!isDict(schema) || !isDict(schema['properties'])) return undefined
    if (schema['type'] !== undefined && schema['type'] !== 'object') return undefined
    // `anyOf` and `oneOf` can stay when each option only says which properties are needed.
    const rules: Dict = {}
    for (const key of ['anyOf', 'oneOf']) {
      const list = schema[key]
      if (list === undefined) continue
      const plain =
        is.array(list) &&
        list.every(
          option =>
            isDict(option) &&
            Object.keys(option).every(name => CONSTRAINT.has(name)) &&
            option['additionalProperties'] !== false &&
            !Object.keys(isDict(option['properties']) ? option['properties'] : {}).some(name =>
              Object.hasOwn(taken, name),
            ),
        )
      if (!plain) return undefined
      rules[key] = list
    }
    const keys = Object.keys(schema).filter(key => !key.startsWith('x-') && !(key in rules))
    if (keys.some(key => !HOISTABLE.has(key))) return undefined
    const properties = schema['properties']
    const names = Object.keys(properties)
    if (names.length === 0 || names.some(name => Object.hasOwn(taken, name))) return undefined
    const required = is.array(schema['required'])
      ? schema['required'].filter(
          (name): name is string => is.string(name) && Object.hasOwn(properties, name),
        )
      : []
    return { properties, required, additional: schema['additionalProperties'], rules, uri }
  }

  /** The first 2xx response with a JSON schema, or else the first 2xx response. */
  private response(
    raw: Dict,
    uri: string,
  ): { schema?: unknown; uri: string; link: boolean } | undefined {
    if (!isDict(raw['responses'])) return undefined
    const codes = Object.keys(raw['responses'])
      .filter(code => /^2(\d\d|xx)$/i.test(code))
      .sort()
    let first: { schema?: unknown; uri: string; link: boolean } | undefined
    for (const code of codes) {
      const response = this.documents.deref(raw['responses'][code], uri)
      const headers = isDict(response.value['headers'])
        ? Object.keys(response.value['headers'])
        : []
      const link = headers.some(header => header.toLowerCase() === 'link')
      let schema: unknown
      if (this.swagger2) schema = response.value['schema']
      else if (isDict(response.value['content'])) {
        const content = response.value['content']
        const type = Object.keys(content).find(key => JSON_TYPE.test(key))
        const media = type === undefined ? undefined : content[type]
        schema = isDict(media) ? media['schema'] : undefined
      }
      const found = { ...(schema === undefined ? {} : { schema }), uri: response.uri, link }
      if (schema !== undefined) return found
      first ??= found
    }
    return first
  }

  /** The scopes of each security requirement of the operation, or of the document. */
  private scopes(raw: Dict): string[] {
    const security = is.array(raw['security']) ? raw['security'] : this.root['security']
    const scopes = new Set<string>()
    for (const requirement of is.array(security) ? security : []) {
      if (!isDict(requirement)) continue
      for (const list of Object.values(requirement)) {
        for (const scope of is.array(list) ? list : []) if (is.string(scope)) scopes.add(scope)
      }
    }
    return [...scopes].sort()
  }

  /** Looks one level into the raw output schema for a property. Follows `$ref`. */
  private outputProperties(schema: unknown, uri: string): { props: Dict; uri: string } {
    const target = this.documents.deref(schema, uri)
    const props = target.value['properties']
    return { props: isDict(props) ? props : {}, uri: target.uri }
  }

  private pagination(
    params: readonly Param[],
    bodyProperties: Readonly<Record<string, unknown>>,
    locations: Readonly<Record<string, string>>,
    response: { schema?: unknown; uri: string; link: boolean } | undefined,
  ): Pagination | undefined {
    const query = params.filter(param => param.in === 'query').map(param => param.name)
    if (query.includes('page')) {
      const sizeParam = SIZE_PARAMS.find(name => query.includes(name))
      return { style: 'page', pageParam: 'page', ...(sizeParam ? { sizeParam } : {}) }
    }
    const inputs = [
      ...query,
      ...Object.keys(bodyProperties).filter(key => locations[key] === 'body'),
    ]
    const cursorParam = CURSOR_PARAMS.find(name => inputs.includes(name))
    if (cursorParam && response?.schema !== undefined) {
      const top = this.outputProperties(response.schema, response.uri)
      const names = Object.keys(top.props)
      let nextPath = NEXT_KEYS.find(key => names.includes(key))
      for (const parent of NEXT_PARENTS) {
        if (nextPath || !names.includes(parent)) continue
        const inner = Object.keys(this.outputProperties(top.props[parent], top.uri).props)
        const key = NEXT_KEYS.find(candidate => inner.includes(candidate))
        if (key) nextPath = `${parent}.${key}`
      }
      if (nextPath) {
        const arrays = names.filter(name => {
          const value = this.documents.deref(top.props[name], top.uri).value
          return value['type'] === 'array'
        })
        const itemsPath =
          ITEM_KEYS.find(key => arrays.includes(key)) ??
          (arrays.length === 1 ? arrays[0] : undefined)
        const hasMorePath = MORE_KEYS.find(key => names.includes(key))
        return {
          style: 'cursor',
          cursorParam,
          nextPath,
          ...(itemsPath ? { itemsPath } : {}),
          ...(hasMorePath ? { hasMorePath } : {}),
        }
      }
    }
    return response?.link ? { style: 'link-header' } : undefined
  }
}
