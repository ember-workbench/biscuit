import type { JsonSchema, OperationManifest } from '@biscuit-ts/core'
import is from '@sindresorhus/is'
import { DefRegistry, defsOf } from './defs.js'
import { GENERATED_HEADER } from './header.js'
import { isDict, pascal, unique, type Dict } from './util.js'

export interface EmitTypesOptions {
  /** Write each `description` as a doc comment. Default `true`. */
  readonly comments?: boolean
  /** The name of the interface that maps an action name to its types. Default `ActionMap`. */
  readonly mapName?: string
}

const PREFIX = '#/$defs/'
const TYPED = ['type', 'properties', '$ref', 'enum', 'const', 'anyOf', 'oneOf', 'allOf', 'items']
const SIMPLE_KEY = /^[A-Za-z_$][A-Za-z0-9_$]*$/

type Names = (def: string) => string

function comment(text: unknown, pad: string, enabled: boolean): string {
  if (!enabled || !is.nonEmptyString(text)) return ''
  const lines = text.trim().replaceAll('*/', '*\\/').split(/\r?\n/)
  if (lines.length === 1) return `${pad}/** ${lines[0]} */\n`
  return `${pad}/**\n${lines.map(line => `${pad} * ${line}`.trimEnd()).join('\n')}\n${pad} */\n`
}

function literal(value: unknown): string {
  return value === null || is.string(value) || is.number(value) || is.boolean(value)
    ? JSON.stringify(value)
    : 'unknown'
}

function union(types: readonly string[], joiner = ' | '): string {
  const distinct = [...new Set(types)]
  if (joiner === ' | ' && distinct.includes('unknown')) return 'unknown'
  if (distinct.length === 1) return distinct[0]!
  return distinct.map(type => (/ [|&] |=>/.test(type) ? `(${type})` : type)).join(joiner)
}

/** `true` for a schema that is a plain object: it can be an `interface`. */
function plainObject(schema: JsonSchema): boolean {
  if (TYPED.some(key => key !== 'type' && key !== 'properties' && key in schema)) return false
  const type = schema['type']
  return type === 'object' || (type === undefined && isDict(schema['properties']))
}

const SIMPLE_TYPES = new Map<unknown, string>([
  ['string', 'string'],
  ['integer', 'number'],
  ['number', 'number'],
  ['boolean', 'boolean'],
  ['null', 'null'],
])

function dictOf(value: unknown): Dict {
  return isDict(value) ? value : {}
}

function listOf(value: unknown): readonly unknown[] {
  return is.array(value) ? value : []
}

/** The type of a schema that lists its values. */
function valueType(schema: JsonSchema): string | undefined {
  if ('const' in schema) return literal(schema['const'])
  return is.array(schema['enum']) ? union(schema['enum'].map(literal)) : undefined
}

function saysType(schema: unknown): boolean {
  return isDict(schema) && TYPED.some(key => key in schema)
}

/** The options of `anyOf` and of `oneOf` that say something about the type. */
function choices(schema: JsonSchema): (readonly unknown[])[] {
  return [schema['anyOf'], schema['oneOf']]
    .map(list => listOf(list).filter(option => is.boolean(option) || saysType(option)))
    .filter(options => options.length > 0)
}

/** The schema of the items after `prefixItems`. `true` when the schema does not say it. */
function restItems(schema: JsonSchema): unknown {
  const items = schema['items']
  return isDict(items) || is.boolean(items) ? items : true
}

function intersection(parts: readonly (string | undefined)[]): string {
  const known = parts.filter(part => part !== undefined && part !== 'unknown') as string[]
  return known.length === 0 ? 'unknown' : union(known, ' & ')
}

class TypeWriter {
  constructor(private readonly comments: boolean) {}

  /** The members of an object type, with braces. */
  object(schema: JsonSchema, names: Names, pad: string): string {
    const properties = dictOf(schema['properties'])
    const required = new Set(listOf(schema['required']))
    const additional = schema['additionalProperties']
    const keys = Object.keys(properties)
    const inner = `${pad}  `
    if (keys.length === 0) {
      if (Object.keys(dictOf(additional)).length > 0) {
        return `{ [key: string]: ${this.type(additional as JsonSchema, names, pad)} }`
      }
      return additional === false ? 'Record<string, never>' : '{ [key: string]: unknown }'
    }
    const lines = keys.map(key => {
      const property = properties[key]
      const name = SIMPLE_KEY.test(key) ? key : JSON.stringify(key)
      const doc = comment(dictOf(property)['description'], inner, this.comments)
      const mark = required.has(key) ? '' : '?'
      return `${doc}${inner}${name}${mark}: ${this.type(property, names, inner)}\n`
    })
    // A property type must fit the index signature, so it is `unknown`.
    if (additional !== false && additional !== undefined) {
      lines.push(`${inner}[key: string]: unknown\n`)
    }
    return `{\n${lines.join('')}${pad}}`
  }

  type(schema: unknown, names: Names, pad: string): string {
    if (!isDict(schema)) return schema === false ? 'never' : 'unknown'
    const ref = schema['$ref']
    if (is.string(ref)) return ref.startsWith(PREFIX) ? names(ref.slice(PREFIX.length)) : 'unknown'
    const fixed = valueType(schema)
    if (fixed !== undefined) return fixed

    const parts = [this.base(schema, names, pad)]
    for (const options of choices(schema)) {
      parts.push(union(options.map(option => this.type(option, names, pad))))
    }
    for (const option of listOf(schema['allOf']).filter(saysType)) {
      parts.push(this.type(option, names, pad))
    }
    return intersection(parts)
  }

  /** The type from `type`, `properties` and `items`. `undefined`: these say nothing. */
  private base(schema: JsonSchema, names: Names, pad: string): string | undefined {
    const type = schema['type']
    if (is.array(type)) {
      return union(type.map(one => this.base({ ...schema, type: one }, names, pad) ?? 'unknown'))
    }
    if (type === 'array') {
      const rest = `Array<${this.type(restItems(schema), names, pad)}>`
      if (!is.array(schema['prefixItems'])) return rest
      const head = schema['prefixItems'].map(item => this.type(item, names, pad))
      return `[${[...head, `...${rest}`].join(', ')}]`
    }
    const simple = SIMPLE_TYPES.get(type)
    if (simple !== undefined) return simple
    if (type !== 'object' && !isDict(schema['properties'])) return undefined
    return this.object(schema, names, pad)
  }

  declaration(name: string, schema: JsonSchema, names: Names, doc?: unknown): string {
    const head = comment(doc ?? schema['description'], '', this.comments)
    if (plainObject(schema) && isDict(schema['properties'])) {
      const body = this.object(schema, names, '')
      if (body.startsWith('{\n')) return `${head}export interface ${name} ${body}\n`
    }
    return `${head}export type ${name} = ${this.type(schema, names, '')}\n`
  }
}

/** One type for each shared definition. A name with two contents gets two types. */
class DefTypes {
  /** The declaration of each definition. */
  readonly sources: string[] = []
  private readonly registry = new DefRegistry()
  private readonly typeNames = new Map<JsonSchema, string>()

  constructor(
    private readonly writer: TypeWriter,
    private readonly used: Set<string>,
  ) {}

  /** Finds the type name of a definition in the `$defs` of `schema`. */
  namesFor(schema: JsonSchema | undefined): Names {
    const defs = defsOf(schema)
    return def => {
      const target = defs[def]
      if (!target) return 'unknown'
      const key = this.registry.register(def, target)?.schema ?? target
      const known = this.typeNames.get(key)
      if (known !== undefined) return known
      const name = unique(pascal(def) || 'Def', this.used, '_')
      this.typeNames.set(key, name)
      // Written with the names of the schema that holds it: its `$defs` are closed.
      this.sources.push(this.writer.declaration(name, key, this.namesFor(schema)))
      return name
    }
  }
}

/**
 * Writes TypeScript for the manifest: an input type and an output type for each action, one
 * type for each shared definition, and an interface that maps each action name to its types.
 */
export function emitTypes(
  operations: readonly OperationManifest[],
  options: EmitTypesOptions = {},
): string {
  const writer = new TypeWriter(options.comments ?? true)
  const mapName = options.mapName ?? 'ActionMap'
  const used = new Set<string>([mapName])
  const actions = operations.map(operation => namedAction(operation, used))
  const defs = new DefTypes(writer, used)
  const types = actions.flatMap(({ operation, input, output }) => {
    const lines = [writer.declaration(input, operation.input, defs.namesFor(operation.input), '')]
    if (output && operation.output) {
      const names = defs.namesFor(operation.output)
      lines.push(writer.declaration(output, operation.output, names, ''))
    }
    return lines
  })
  const map = actions.map(
    ({ operation, input, output = 'unknown' }) =>
      `  ${JSON.stringify(operation.name)}: { input: ${input}; output: ${output} }\n`,
  )
  return [
    GENERATED_HEADER,
    '',
    ...types,
    ...defs.sources,
    `/** Each action name, with the type of its input and of its output. */\n` +
      `export interface ${mapName} {\n${map.join('')}}\n`,
  ].join('\n')
}

/** The operation, with a free name for the type of its input and of its output. */
function namedAction(
  operation: OperationManifest,
  used: Set<string>,
): { operation: OperationManifest; input: string; output: string | undefined } {
  const base = pascal(operation.name)
  return {
    operation,
    input: unique(`${base}Input`, used, '_'),
    output: operation.output ? unique(`${base}Output`, used, '_') : undefined,
  }
}
