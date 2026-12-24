// Checks a request and its fake response against an OpenAPI 3 or Swagger 2 document, so a
// fixture cannot drift from the schema of the service.
import { Validator } from '@cfworker/json-schema'
import { isArray, isBoolean, isPlainObject, isString } from '@sindresorhus/is'

export interface OpenApiValidator {
  /** Returns what does not match the document. Empty: all good. */
  check(
    request: { method: string; path: string; query: URLSearchParams; body: unknown },
    response: Response,
  ): Promise<string[]>
  /** The operation of a method and a path, when the document has it. */
  operation(method: string, path: string): { template: string; operationId?: string } | undefined
}

type Doc = Record<string, unknown>
type CheckedRequest = Parameters<OpenApiValidator['check']>[0]

/** An operation of the document, with the path item that holds it. */
interface Operation {
  readonly template: string
  readonly item: Doc
  readonly op: Doc
}

/** A `$ref` is a URL, so a sign in a name can be encoded. A bad code stays as it is. */
function percentDecoded(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

function pointerGet(doc: unknown, ref: string): unknown {
  if (!ref.startsWith('#/')) return undefined
  let current: unknown = doc
  for (const raw of ref.slice(2).split('/')) {
    const key = percentDecoded(raw).replace(/~1/g, '/').replace(/~0/g, '~')
    if (isArray(current)) current = current[Number(key)]
    else if (isPlainObject(current)) current = current[key]
    else return undefined
  }
  return current
}

/** A name with letters and digits only. Two refs never get the same name. */
function defName(ref: string): string {
  return ref.replace(/[^A-Za-z0-9]/g, sign => `_${sign.charCodeAt(0).toString(16)}_`)
}

/** The keywords of OpenAPI that JSON Schema does not have. */
const DROPPED = new Set(['nullable', 'example', 'examples', 'discriminator', 'xml', 'externalDocs'])
/** The keywords with a value that is data, not a schema. */
const DATA_KEYS = new Set(['enum', 'const', 'default', 'required'])
const SCHEMA_MAPS = new Set(['properties', 'patternProperties', '$defs', 'definitions'])

const keywordsOf = (schema: Doc): [string, unknown][] =>
  Object.entries(schema).filter(([key]) => !DROPPED.has(key))

function holdsSchema(key: string, value: unknown): boolean {
  return !DATA_KEYS.has(key) && (isPlainObject(value) || isArray(value))
}

/** OpenAPI 3.0 uses draft 4 booleans here: `exclusiveMinimum: true` beside `minimum`. */
function fixLimit(schema: Record<string, unknown>, flag: string, limit: string): void {
  if (!isBoolean(schema[flag])) return
  if (schema[flag] && schema[limit] !== undefined) {
    schema[flag] = schema[limit]
    delete schema[limit]
  } else {
    delete schema[flag]
  }
}

/** The schema of a value that can also be `null`. */
function orNull(schema: Record<string, unknown>): Record<string, unknown> {
  if (isString(schema.type) && !isArray(schema.enum)) {
    return { ...schema, type: [schema.type, 'null'] }
  }
  return { anyOf: [schema, { type: 'null' }] }
}

/** The last changes from OpenAPI 3.0 to JSON Schema 2020-12. */
function finished(schema: Record<string, unknown>, nullable: boolean): Record<string, unknown> {
  fixLimit(schema, 'exclusiveMinimum', 'minimum')
  fixLimit(schema, 'exclusiveMaximum', 'maximum')
  return nullable ? orNull(schema) : schema
}

function templateRegExp(template: string): RegExp {
  const source = template
    .split(/(\{[^}]+\})/)
    .map(part => (/^\{[^}]+\}$/.test(part) ? '[^/]+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('')
  return new RegExp(`^${source}/?$`)
}

type Unit = ReturnType<Validator['validate']>['errors'][number]
/** These keywords only repeat the error of a child. */
const WRAPPERS = new Set(['properties', 'items', 'allOf', '$ref', 'additionalProperties'])

/** Five errors at most, each one time. The deepest errors say the most. */
function deepestErrors(errors: readonly Unit[], what: string): string[] {
  const out = new Set<string>()
  const units = [...errors].sort((a, b) => b.instanceLocation.length - a.instanceLocation.length)
  for (const unit of units) {
    if (WRAPPERS.has(unit.keyword)) continue
    const at = unit.instanceLocation.replace(/^#/, '') || '(root)'
    out.add(`${what} at ${at}: ${unit.error}`)
    if (out.size >= 5) break
  }
  return [...out]
}

/** The JSON body of a response, or why it has none. */
async function jsonBody(response: Response): Promise<{ data: unknown } | { problem: string }> {
  const type = (response.headers.get('content-type') ?? '').toLowerCase()
  if (!type.includes('json')) {
    return { problem: `response: the status ${response.status} must have a JSON body` }
  }
  try {
    return { data: (await response.clone().json()) as unknown }
  } catch {
    return { problem: 'response: the body is not JSON' }
  }
}

export function createOpenApiValidator(document: unknown): OpenApiValidator {
  if (!isPlainObject(document) || !isPlainObject(document.paths)) {
    throw new Error('fake-service: the OpenAPI document has no "paths".')
  }
  const doc: Doc = document
  const paths = doc.paths as Record<string, Record<string, unknown>>
  const templates = Object.keys(paths)
    .map(template => ({
      template,
      regexp: templateRegExp(template),
      params: (template.match(/\{/g) ?? []).length,
    }))
    // A literal path wins over a path with a parameter.
    .sort((a, b) => a.params - b.params)
  const defs = new Map<string, { schema: unknown; refs: Set<string> }>()
  const validators = new Map<string, Validator>()

  /** Copies a schema as JSON Schema 2020-12. Collects the refs it uses. */
  function convert(schema: unknown, refs: Set<string>): unknown {
    if (isArray(schema)) return schema.map(item => convert(item, refs))
    if (!isPlainObject(schema)) return schema
    if (isString(schema.$ref)) {
      refs.add(schema.$ref)
      define(schema.$ref)
      return { $ref: `#/$defs/${defName(schema.$ref)}` }
    }
    const out: Record<string, unknown> = {}
    for (const [key, value] of keywordsOf(schema)) {
      if (SCHEMA_MAPS.has(key) && isPlainObject(value)) {
        out[key] = Object.fromEntries(
          Object.entries(value).map(([name, child]) => [name, convert(child, refs)]),
        )
      } else {
        out[key] = holdsSchema(key, value) ? convert(value, refs) : value
      }
    }
    return finished(out, schema.nullable === true)
  }

  function define(ref: string): void {
    if (defs.has(ref)) return
    const entry = { schema: undefined as unknown, refs: new Set<string>() }
    defs.set(ref, entry)
    const target = pointerGet(doc, ref)
    entry.schema = target === undefined ? false : convert(target, entry.refs)
  }

  /** Only the definitions that a schema with these refs can reach. */
  function reachable(refs: ReadonlySet<string>): string[] {
    const reach = new Set<string>()
    const walk = (ref: string): void => {
      if (reach.has(ref)) return
      reach.add(ref)
      for (const next of defs.get(ref)?.refs ?? []) walk(next)
    }
    for (const ref of refs) walk(ref)
    return [...reach]
  }

  function validatorOf(key: string, schema: unknown): Validator {
    let validator = validators.get(key)
    if (validator) return validator
    const refs = new Set<string>()
    const root = convert(schema, refs)
    const $defs = Object.fromEntries(
      reachable(refs).map(ref => [defName(ref), defs.get(ref)?.schema ?? false]),
    )
    const bundle = { $defs, allOf: [root] }
    validator = new Validator(
      bundle as unknown as ConstructorParameters<typeof Validator>[0],
      '2020-12',
      false,
    )
    validators.set(key, validator)
    return validator
  }

  function problemsOf(key: string, schema: unknown, value: unknown, what: string): string[] {
    let result
    try {
      result = validatorOf(key, schema).validate(value)
    } catch (error) {
      return [`${what}: the schema cannot be used (${error instanceof Error ? error.message : ''})`]
    }
    if (result.valid) return []
    const out = deepestErrors(result.errors, what)
    return out.length > 0 ? out : [`${what} does not match the schema`]
  }

  function deref(value: unknown): Record<string, unknown> | undefined {
    let current = value
    for (
      let depth = 0;
      depth < 10 && isPlainObject(current) && isString(current.$ref);
      depth += 1
    ) {
      current = pointerGet(doc, current.$ref)
    }
    return isPlainObject(current) ? current : undefined
  }

  function findOperation(method: string, path: string): Operation | undefined {
    for (const { template, regexp } of templates) {
      if (!regexp.test(path)) continue
      const item = deref(paths[template])
      const op = deref(item?.[method.toLowerCase()])
      if (item && op) return { template, item, op }
    }
    return undefined
  }

  function jsonSchemaOf(content: unknown): unknown {
    if (!isPlainObject(content)) return undefined
    const key = Object.keys(content).find(type => type.toLowerCase().includes('json'))
    const media = key === undefined ? undefined : content[key]
    return isPlainObject(media) ? media.schema : undefined
  }

  const swagger2 = isString(doc.swagger)

  /** The parameters of the path and of the operation. */
  function parametersOf({ item, op }: Operation): Doc[] {
    return [
      ...(isArray(item.parameters) ? item.parameters : []),
      ...(isArray(op.parameters) ? op.parameters : []),
    ]
      .map(deref)
      .filter(parameter => parameter !== undefined)
  }

  /** The required query parameters that the request does not have. */
  function missingParameters(parameters: readonly Doc[], query: URLSearchParams): string[] {
    if (swagger2) return []
    return parameters
      .filter(parameter => parameter.in === 'query' && parameter.required === true)
      .filter(({ name }) => isString(name) && !query.has(name))
      .map(({ name }) => `request: the required query parameter "${String(name)}" is missing`)
  }

  function requestProblems(operation: Operation, id: string, request: CheckedRequest): string[] {
    const parameters = parametersOf(operation)
    const problems = missingParameters(parameters, request.query)
    // The request body, when it is JSON.
    if (!isPlainObject(request.body) && !isArray(request.body)) return problems
    const schema = swagger2
      ? parameters.find(parameter => parameter.in === 'body')?.schema
      : jsonSchemaOf(deref(operation.op.requestBody)?.content)
    if (schema === undefined) return problems
    return [...problems, ...problemsOf(`${id} request`, schema, request.body, 'request body')]
  }

  /** The response of the document for a status: the status, its class, or the default. */
  function declaredResponse(op: Doc, status: string): Doc | undefined {
    const responses = isPlainObject(op.responses) ? op.responses : {}
    return deref(responses[status] ?? responses[`${status[0]}XX`] ?? responses.default)
  }

  async function responseProblems(op: Doc, id: string, response: Response): Promise<string[]> {
    const status = String(response.status)
    const declared = declaredResponse(op, status)
    if (!declared) return [`response: the status ${status} is not in the document`]
    const schema = swagger2 ? declared.schema : jsonSchemaOf(declared.content)
    if (schema === undefined) return []
    const read = await jsonBody(response)
    if ('problem' in read) return [read.problem]
    return problemsOf(`${id} ${status}`, schema, read.data, `response ${status}`)
  }

  return {
    operation(method, path) {
      const found = findOperation(method, path)
      if (!found) return undefined
      return {
        template: found.template,
        ...(isString(found.op.operationId) ? { operationId: found.op.operationId } : {}),
      }
    },
    async check(request, response) {
      const found = findOperation(request.method, request.path)
      if (!found) return ['the operation is not in the OpenAPI document']
      const id = `${request.method} ${found.template}`
      const problems = requestProblems(found, id, request)
      return [...problems, ...(await responseProblems(found.op, id, response))]
    },
  }
}
