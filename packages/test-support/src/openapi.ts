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

const SCHEMA_MAPS = new Set(['properties', 'patternProperties', '$defs', 'definitions'])

function templateRegExp(template: string): RegExp {
  const source = template
    .split(/(\{[^}]+\})/)
    .map(part => (/^\{[^}]+\}$/.test(part) ? '[^/]+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
    .join('')
  return new RegExp(`^${source}/?$`)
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
    for (const [key, value] of Object.entries(schema)) {
      if (key === 'nullable' || key === 'example' || key === 'examples') continue
      if (key === 'discriminator' || key === 'xml' || key === 'externalDocs') continue
      if (SCHEMA_MAPS.has(key) && isPlainObject(value)) {
        out[key] = Object.fromEntries(
          Object.entries(value).map(([name, child]) => [name, convert(child, refs)]),
        )
      } else if (key === 'enum' || key === 'const' || key === 'default' || key === 'required') {
        out[key] = value
      } else if (isPlainObject(value) || isArray(value)) {
        out[key] = convert(value, refs)
      } else {
        out[key] = value
      }
    }
    // OpenAPI 3.0 uses draft 4 booleans here.
    for (const [flag, limit] of [
      ['exclusiveMinimum', 'minimum'],
      ['exclusiveMaximum', 'maximum'],
    ] as const) {
      if (isBoolean(out[flag])) {
        if (out[flag] === true && out[limit] !== undefined) {
          out[flag] = out[limit]
          delete out[limit]
        } else {
          delete out[flag]
        }
      }
    }
    if (schema.nullable === true) {
      if (isString(out.type) && !isArray(out.enum)) return { ...out, type: [out.type, 'null'] }
      return { anyOf: [out, { type: 'null' }] }
    }
    return out
  }

  function define(ref: string): void {
    if (defs.has(ref)) return
    const entry = { schema: undefined as unknown, refs: new Set<string>() }
    defs.set(ref, entry)
    const target = pointerGet(doc, ref)
    entry.schema = target === undefined ? false : convert(target, entry.refs)
  }

  function validatorOf(key: string, schema: unknown): Validator {
    let validator = validators.get(key)
    if (validator) return validator
    const refs = new Set<string>()
    const root = convert(schema, refs)
    // Only the definitions that this schema can reach.
    const reach = new Set<string>()
    const walk = (ref: string): void => {
      if (reach.has(ref)) return
      reach.add(ref)
      for (const next of defs.get(ref)?.refs ?? []) walk(next)
    }
    for (const ref of refs) walk(ref)
    const bundle = {
      $defs: Object.fromEntries(
        [...reach].map(ref => [defName(ref), defs.get(ref)?.schema ?? false]),
      ),
      allOf: [root],
    }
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
    const seen = new Set<string>()
    const out: string[] = []
    // The deepest errors say the most.
    const units = [...result.errors].sort(
      (a, b) => b.instanceLocation.length - a.instanceLocation.length,
    )
    for (const unit of units) {
      if (['properties', 'items', 'allOf', '$ref', 'additionalProperties'].includes(unit.keyword)) {
        continue
      }
      const at = unit.instanceLocation.replace(/^#/, '') || '(root)'
      const text = `${what} at ${at}: ${unit.error}`
      if (seen.has(text)) continue
      seen.add(text)
      out.push(text)
      if (out.length >= 5) break
    }
    if (out.length === 0) out.push(`${what} does not match the schema`)
    return out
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

  function findOperation(
    method: string,
    path: string,
  ): { template: string; item: Record<string, unknown>; op: Record<string, unknown> } | undefined {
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
      const { template, op, item } = found
      const id = `${request.method} ${template}`
      const problems: string[] = []
      const swagger2 = isString(doc.swagger)

      const parameters = [
        ...(isArray(item.parameters) ? item.parameters : []),
        ...(isArray(op.parameters) ? op.parameters : []),
      ]
        .map(deref)
        .filter(parameter => parameter !== undefined)
      if (!swagger2) {
        for (const parameter of parameters) {
          if (parameter.in !== 'query' || parameter.required !== true) continue
          if (isString(parameter.name) && !request.query.has(parameter.name)) {
            problems.push(`request: the required query parameter "${parameter.name}" is missing`)
          }
        }
      }

      // The request body, when it is JSON.
      if (isPlainObject(request.body) || isArray(request.body)) {
        const schema = swagger2
          ? parameters.find(parameter => parameter.in === 'body')?.schema
          : jsonSchemaOf(deref(op.requestBody)?.content)
        if (schema !== undefined) {
          problems.push(...problemsOf(`${id} request`, schema, request.body, 'request body'))
        }
      }

      const responses = isPlainObject(op.responses) ? op.responses : {}
      const status = String(response.status)
      const declared = deref(responses[status] ?? responses[`${status[0]}XX`] ?? responses.default)
      if (!declared) {
        problems.push(`response: the status ${status} is not in the document`)
        return problems
      }
      const schema = swagger2 ? declared.schema : jsonSchemaOf(declared.content)
      if (schema === undefined) return problems
      const type = (response.headers.get('content-type') ?? '').toLowerCase()
      if (!type.includes('json')) {
        problems.push(`response: the status ${status} must have a JSON body`)
        return problems
      }
      let data: unknown
      try {
        data = await response.clone().json()
      } catch {
        problems.push('response: the body is not JSON')
        return problems
      }
      problems.push(...problemsOf(`${id} ${status}`, schema, data, `response ${status}`))
      return problems
    },
  }
}
