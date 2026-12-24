// A best-effort WarpDrive schema for a native type, from its JSON Schema.
import { isArray, isBoolean, isNumber, isPlainObject, isString } from '@sindresorhus/is'
import type { Json, JsonSchema, NativeType } from '@biscuit-ts/core'
import { Shape, shape, type FieldInput } from '@millwork-ts/core'
import { shapeArrayField, shapeField, valueField, type ValueRef } from '@millwork-ts/warp-drive'
import { withDefaults } from '@warp-drive/core/reactive'
import { datetime } from './codecs.js'
import { attributeName, nativeType } from './names.js'
import type { ResourceSchema, SchemaOptions } from './schemas.js'
import { stableJson } from './urls.js'

type Field = Parameters<typeof withDefaults>[0]['fields'][number]
type Schema = Readonly<Record<string, unknown>>

export interface NativeSchemaOptions extends SchemaOptions {
  /**
   * A record `data` of the type, for a type with no JSON Schema. The fields come from the
   * values of the sample: a field that the sample does not have is not in the schema.
   */
  readonly sample?: Json
}

/** How deep the nested shapes go. Deeper objects stay raw JSON. */
const MAX_DEPTH = 6

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/

/**
 * A JSON Schema from a sample value: the type of each scalar, `format: 'date-time'` for
 * RFC 3339 text, `properties` for an object and `items` from the first member of a list.
 */
export function inferJsonSchema(sample: Json): JsonSchema {
  if (isString(sample)) {
    return RFC3339.test(sample) ? { type: 'string', format: 'date-time' } : { type: 'string' }
  }
  if (isNumber(sample)) return { type: 'number' }
  if (isBoolean(sample)) return { type: 'boolean' }
  if (isArray(sample)) {
    return sample.length === 0
      ? { type: 'array' }
      : { type: 'array', items: inferJsonSchema(sample[0] as Json) }
  }
  if (isPlainObject(sample)) {
    return {
      type: 'object',
      properties: Object.fromEntries(
        Object.entries(sample).map(([key, value]) => [key, inferJsonSchema(value)]),
      ),
    }
  }
  return {}
}

// One shape class for each name. Millwork keeps the classes by name for the whole page, so a
// second schema with the same name and other fields gets a new name.
const shapes = new Map<string, { text: string; cls: typeof Shape }>()

function shapeClass(name: string, fields: readonly FieldInput[], text: string): typeof Shape {
  for (let count = 1; ; count += 1) {
    const type = count === 1 ? name : `${name}#${count}`
    const found = shapes.get(type)
    if (found?.text === text) return found.cls
    if (found) continue
    const cls = shape({ type, fields })
    shapes.set(type, { text, cls })
    return cls
  }
}

interface Walk {
  readonly root: Schema
  readonly time: ValueRef
  /** The `$ref` targets on the way down, to stop a loop. */
  readonly refs: readonly string[]
  readonly depth: number
}

interface Resolved {
  readonly schema: Schema
  readonly walk: Walk
}

/** The schema that a local `$ref` names. */
function targetOf(root: Schema, ref: string): unknown {
  let target: unknown = root
  for (const part of ref.slice(2).split('/')) {
    const key = part.replace(/~1/g, '/').replace(/~0/g, '~')
    target = isPlainObject(target) ? target[key] : undefined
  }
  return target
}

function followRef(ref: string, walk: Walk): Resolved | undefined {
  if (!ref.startsWith('#/') || walk.refs.includes(ref)) return undefined
  return resolve(targetOf(walk.root, ref), { ...walk, refs: [...walk.refs, ref] })
}

const isNullType = (schema: unknown): boolean => isPlainObject(schema) && schema.type === 'null'

/** Follows a local `$ref`, and takes the one branch of an `anyOf` or `oneOf` that is not null. */
function resolve(schema: unknown, walk: Walk): Resolved | undefined {
  if (!isPlainObject(schema)) return undefined
  if (isString(schema.$ref)) return followRef(schema.$ref, walk)
  const branches = [schema.anyOf, schema.oneOf].find(list => isArray(list))
  if (!isArray(branches)) return { schema, walk }
  const real = branches.filter(branch => !isNullType(branch))
  return real.length === 1 ? resolve(real[0], walk) : undefined
}

function typeOf(schema: Schema): string | undefined {
  const { type } = schema
  if (isString(type)) return type
  if (isArray(type)) {
    const real = type.filter(entry => entry !== 'null')
    return real.length === 1 && isString(real[0]) ? real[0] : undefined
  }
  return isPlainObject(schema.properties) ? 'object' : undefined
}

type Kind =
  | { readonly kind: 'plain' }
  | { readonly kind: 'time' }
  | { readonly kind: 'shape'; readonly cls: typeof Shape }
  | { readonly kind: 'shapes'; readonly cls: typeof Shape; readonly key?: string }

/** A field of a nested shape. */
function shapeInput(name: string, found: Kind, time: ValueRef): FieldInput {
  const optional = { name, optional: true }
  switch (found.kind) {
    case 'plain':
      return optional
    case 'time':
      return { ...optional, codec: time as string }
    case 'shape':
      return { ...optional, shape: found.cls }
    case 'shapes':
      return { ...optional, shape: found.cls, array: true, ...keyOption(found) }
  }
}

const keyOption = ({ key }: { readonly key?: string }): { key?: string } =>
  key === undefined ? {} : { key }

function nestedShape(name: string, schema: Schema, walk: Walk): typeof Shape | undefined {
  const properties = schema.properties
  if (!isPlainObject(properties) || walk.depth >= MAX_DEPTH) return undefined
  const names = Object.keys(properties)
  // A property with the name of a member of `Shape` (`changes`, `isDirty`) would hide it.
  if (names.length === 0 || names.some(key => key in Shape.prototype)) return undefined
  const below = { ...walk, depth: walk.depth + 1 }
  const fields = names.map(key =>
    shapeInput(key, classify(`${name}.${key}`, properties[key], below), walk.time),
  )
  return shapeClass(name, fields, stableJson([String(codecName(walk.time)), schema]))
}

function codecName(ref: ValueRef): unknown {
  return isString(ref) ? ref : 'name' in ref ? ref.name : (ref as { type?: string }).type
}

const PLAIN: Kind = Object.freeze({ kind: 'plain' })

function classify(name: string, input: unknown, from: Walk): Kind {
  const resolved = resolve(input, from)
  if (!resolved) return PLAIN
  const { schema, walk } = resolved
  switch (typeOf(schema)) {
    case 'string':
      return schema.format === 'date-time' ? { kind: 'time' } : PLAIN
    case 'object': {
      const cls = nestedShape(name, schema, walk)
      return cls ? { kind: 'shape', cls } : PLAIN
    }
    case 'array':
      return classifyList(name, schema, walk)
    default:
      return PLAIN
  }
}

/** A list of objects is a list of shapes. */
function classifyList(name: string, schema: Schema, walk: Walk): Kind {
  const items = resolve(schema.items, walk)
  if (!items || typeOf(items.schema) !== 'object') return PLAIN
  const cls = nestedShape(`${name}[]`, items.schema, items.walk)
  if (!cls) return PLAIN
  const properties = items.schema.properties
  const keyed = isPlainObject(properties) && 'id' in properties
  return { kind: 'shapes', cls, ...(keyed ? { key: 'id' } : {}) }
}

/** The field of a native property. */
function nativeField(name: string, found: Kind, time: ValueRef): Field {
  switch (found.kind) {
    case 'plain':
      return valueField(name)
    case 'time':
      return valueField(name, time)
    case 'shape':
      return shapeField(name, found.cls)
    case 'shapes':
      return shapeArrayField(name, found.cls, keyOption(found))
  }
}

/** The fields that each record has. They win over a native property with the same name. */
const COMMON: ReadonlySet<string> = new Set(['url', 'title', 'updatedAt'])

/** The fields of the native data. Data that is no object is in the attribute `value`. */
function nativeFields(type: string, { schema, walk }: Resolved): Field[] {
  const properties = isPlainObject(schema.properties) ? schema.properties : {}
  const hasValue = typeOf(schema) !== 'object' && Object.keys(schema).length > 0
  const fields = Object.entries(properties)
    .filter(([key]) => !COMMON.has(attributeName(key)))
    .map(([key, property]) =>
      nativeField(attributeName(key), classify(`${type}.${key}`, property, walk), walk.time),
    )
  return [...(hasValue ? [valueField('value')] : []), ...fields]
}

/**
 * A WarpDrive schema for a native type of a connector: `biscuit-<connector>-<type>`.
 *
 * **Best effort.** It reads the JSON Schema of the type (`NativeType.schema`), or a schema
 * from `options.sample`. With neither, the record has only `url`, `title` and `updatedAt`.
 *
 * - A scalar is a plain field. Text with `format: 'date-time'` uses the date codec.
 * - An object with `properties` is a Millwork shape. A list of such objects is a shape array,
 *   with the key `id` when the members have an `id`.
 * - A local `$ref` and a nullable `anyOf` are followed. Each other schema (`allOf`, a union,
 *   a remote `$ref`, a list of scalars, a map) is a plain field with the raw JSON.
 * - A native `id` or `type` field has the name `nativeId` or `nativeType`.
 * - `url`, `title` and `updatedAt` are the values of the record, not of the native data.
 *
 * It checks nothing: a value that does not fit the schema is read as it is.
 */
export function nativeSchema(
  connector: string,
  native: Pick<NativeType, 'name' | 'schema'>,
  options: NativeSchemaOptions = {},
): ResourceSchema {
  const type = nativeType(connector, native.name)
  const time = options.datetime ?? datetime
  const root: Schema =
    native.schema ?? (options.sample === undefined ? {} : inferJsonSchema(options.sample))
  const top = resolve(root, { root, time, refs: [], depth: 0 })
  const fields: Field[] = [valueField('url'), valueField('title'), valueField('updatedAt', time)]
  return withDefaults({ type, fields: [...fields, ...(top ? nativeFields(type, top) : [])] })
}

/** The schema of each native type of a connector. `samples` has a sample `data` by type name. */
export function nativeSchemas(
  connector: {
    readonly id: string
    readonly types: readonly Pick<NativeType, 'name' | 'schema'>[]
  },
  options: SchemaOptions & { readonly samples?: Readonly<Record<string, Json>> } = {},
): ResourceSchema[] {
  return connector.types.map(type => {
    const sample = options.samples?.[type.name]
    return nativeSchema(connector.id, type, {
      ...(options.datetime === undefined ? {} : { datetime: options.datetime }),
      ...(sample === undefined ? {} : { sample }),
    })
  })
}
