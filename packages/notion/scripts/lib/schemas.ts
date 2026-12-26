// The JSON Schema of the SDK types, and one flat object for a request type.
import type { SchemaGenerator } from 'ts-json-schema-generator'

export type Dict = Record<string, unknown>

export const REF = '#/definitions/'

export class Schemas {
  readonly definitions: Record<string, Dict> = {}
  private readonly generator: SchemaGenerator

  constructor(generator: SchemaGenerator) {
    this.generator = generator
  }

  /** The schema of an exported type. Its definitions go into `this.definitions`. */
  schema(typeName: string): Dict {
    const result = this.generator.createSchema(typeName) as Dict
    const { definitions, $schema: _schema, ...root } = result
    for (const [name, definition] of Object.entries((definitions ?? {}) as Record<string, Dict>)) {
      const known = this.definitions[name]
      if (known && JSON.stringify(known) !== JSON.stringify(definition)) {
        throw new Error(`Two different definitions of ${name}`)
      }
      this.definitions[name] = definition
    }
    return root
  }

  deref(schema: Dict): Dict {
    let current = schema
    for (let depth = 0; depth < 20; depth++) {
      const ref = current['$ref']
      if (typeof ref !== 'string') return current
      const target = this.definitions[decodeURIComponent(ref.slice(REF.length))]
      if (!target) throw new Error(`Unknown reference ${ref}`)
      current = target
    }
    throw new Error('A reference loop')
  }

  /** The object variants of a request type. Throws when the type is not a union of objects. */
  variants(schema: Dict): Dict[] {
    const value = this.deref(schema)
    const union = value['anyOf'] ?? value['oneOf']
    if (Array.isArray(union)) return union.flatMap(option => this.variants(option as Dict))
    if (Array.isArray(value['allOf'])) {
      return (value['allOf'] as Dict[])
        .map(part => this.variants(part))
        .reduce(joinVariants, [{ type: 'object', properties: {}, required: [] }])
    }
    if (value['type'] !== 'object') {
      throw new Error(
        `a request type that is not an object (${JSON.stringify(value).slice(0, 80)})`,
      )
    }
    return [value]
  }
}

/** Each variant of `left` with each one of `right`: the variants of an `allOf`. */
function joinVariants(left: readonly Dict[], right: readonly Dict[]): Dict[] {
  return left.flatMap(a =>
    right.map(b => ({
      type: 'object',
      properties: { ...(a['properties'] as Dict), ...(b['properties'] as Dict) },
      required: [...(a['required'] as string[]), ...((b['required'] ?? []) as string[])],
    })),
  )
}

export interface Flat {
  readonly properties: Record<string, Dict>
  readonly required: readonly string[]
  /** The `required` list of each variant, when the lists differ. */
  readonly requiredSets: readonly (readonly string[])[]
  readonly variants: number
  /** `true` when a variant accepts keys that it does not name. */
  readonly open: boolean
}

/** `true` when a variant accepts keys that it does not name. */
function isOpen(variant: Dict): boolean {
  const additional = variant['additionalProperties']
  // `Record<string, never>` gives `{ not: {} }`: no extra key is valid.
  const never = isDict(additional) && isDict(additional['not'])
  return additional !== false && additional !== undefined && !never
}

/** The different schemas of each key, over the variants. */
function optionsOf(variants: readonly Dict[]): Map<string, Map<string, Dict>> {
  const options = new Map<string, Map<string, Dict>>()
  for (const variant of variants) {
    const properties = (variant['properties'] ?? {}) as Record<string, Dict>
    for (const [key, schema] of Object.entries(properties)) {
      const known = options.get(key) ?? new Map<string, Dict>()
      const text = JSON.stringify(schema)
      if (!known.has(text)) known.set(text, schema)
      options.set(key, known)
    }
  }
  return options
}

/** Each different list, in the order of the first one. */
export function distinctLists(lists: readonly (readonly string[])[]): string[][] {
  return [...new Set(lists.map(list => JSON.stringify(list)))].map(
    text => JSON.parse(text) as string[],
  )
}

export function flatten(variants: readonly Dict[]): Flat {
  const properties: Record<string, Dict> = {}
  for (const [key, options] of optionsOf(variants)) {
    const list = [...options.values()]
    properties[key] = list.length === 1 ? list[0]! : mergeOptions(list)
  }
  const lists = variants.map(variant =>
    ((variant['required'] ?? []) as string[]).filter(key => key in properties).sort(),
  )
  const distinct = distinctLists(lists)
  return {
    properties,
    required: Object.keys(properties).filter(key => lists.every(list => list.includes(key))),
    requiredSets: distinct.length > 1 ? distinct : [],
    variants: variants.length,
    open: variants.some(isOpen),
  }
}

/** `true` for a schema with a constant, and with its type at most. */
function isConstant(schema: Dict): boolean {
  return 'const' in schema && Object.keys(schema).every(key => key === 'type' || key === 'const')
}

/** One `enum` for some constants. The type stays when they have the same one. */
function enumOf(constants: readonly Dict[]): Dict {
  const types = [...new Set(constants.map(schema => schema['type']))]
  return {
    ...(types.length === 1 && types[0] !== undefined ? { type: types[0] } : {}),
    enum: [...new Set(constants.map(schema => schema['const']))],
  }
}

/** The union of the schemas of one key. Constants of one type join into one `enum`. */
function mergeOptions(list: readonly Dict[]): Dict {
  const description = list.map(schema => schema['description']).find(isString)
  const withText = (schema: Dict): Dict => ({ ...schema, ...(description ? { description } : {}) })
  const bare = list.map(({ description: _description, ...rest }) => rest)
  if (bare.every(isConstant)) return withText(enumOf(bare))
  const unique = [...new Map(bare.map(schema => [JSON.stringify(schema), schema])).values()]
  return withText(unique.length === 1 ? unique[0]! : { anyOf: unique })
}

export function isDict(value: unknown): value is Dict {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
export function isString(value: unknown): value is string {
  return typeof value === 'string'
}
