import { readFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, resolve } from 'node:path'
import type { JsonSchema } from '@biscuit-ts/core'
import is from '@sindresorhus/is'
import { parse as parseYaml } from 'yaml'
import { isDict, pointerGet, unique, type Dict } from './util.js'

/** Parses JSON or YAML text. */
export function parseDocument(text: string): unknown {
  const trimmed = text.trimStart()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return JSON.parse(text)
  return parseYaml(text)
}

/** The URI of a document that has no file. A relative `$ref` cannot leave it. */
export const MEMORY = 'memory:root'

interface Target {
  readonly uri: string
  readonly pointer: string
  readonly value: unknown
}

/** The path of the file that the `$ref` in the document `from` names. */
function fileUri(file: string, ref: string, from: string): string {
  if (isAbsolute(file)) return file
  if (/^[a-z][a-z0-9+.-]*:/i.test(file)) {
    throw new Error(`Cannot load the remote $ref "${ref}". Bundle the schema first.`)
  }
  if (from === MEMORY) {
    throw new Error(`Cannot resolve the $ref "${ref}": pass the "file" option.`)
  }
  return resolve(dirname(from), file)
}

/** The root document and each file that a `$ref` loads. */
export class Documents {
  private readonly loaded = new Map<string, unknown>()

  constructor(
    readonly rootUri: string,
    root: unknown,
    private readonly load: (path: string) => unknown = path =>
      parseDocument(readFileSync(path, 'utf8')),
  ) {
    this.loaded.set(rootUri, root)
  }

  document(uri: string): unknown {
    if (!this.loaded.has(uri)) this.loaded.set(uri, this.load(uri))
    return this.loaded.get(uri)
  }

  /** Finds the target of a `$ref` that is in the document `from`. */
  target(ref: string, from: string): Target {
    const hash = ref.indexOf('#')
    const file = hash === -1 ? ref : ref.slice(0, hash)
    const pointer = hash === -1 ? '' : ref.slice(hash + 1)
    const uri = file === '' ? from : fileUri(file, ref, from)
    const value = pointerGet(this.document(uri), pointer)
    if (value === undefined) throw new Error(`The $ref "${ref}" points at nothing (in ${from}).`)
    return { uri, pointer, value }
  }

  /** Follows `$ref` on a parameter, a response, a request body or a path item. */
  deref(node: unknown, from: string): { value: Dict; uri: string } {
    let value = node
    let uri = from
    for (let hops = 0; isDict(value) && is.string(value['$ref']); hops++) {
      if (hops > 32) throw new Error(`The $ref chain at "${String(value['$ref'])}" does not end.`)
      const target = this.target(value['$ref'], uri)
      value = target.value
      uri = target.uri
    }
    return { value: isDict(value) ? value : {}, uri }
  }
}

/** One shared schema. Each action that needs it gets it in `$defs` under `name`. */
export interface Def {
  readonly name: string
  schema: JsonSchema
  readonly deps: Set<Def>
}

// Keywords that hold one schema, a list of schemas or a map of schemas. Each other keyword
// holds data (`enum`, `default`, `const`), which the converter must not rewrite.
const ONE = new Set([
  'additionalProperties',
  'additionalItems',
  'not',
  'if',
  'then',
  'else',
  'contains',
  'propertyNames',
  'unevaluatedProperties',
  'unevaluatedItems',
])
const LIST = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems'])
const MAP = new Set(['properties', 'patternProperties', 'dependentSchemas'])
// Keywords that hold data. With the lists above, this is JSON Schema 2020-12. The converter
// drops each other keyword: OpenAPI extras (`example`, `xml`, `discriminator`, `x-*`), `$id`
// and local `$defs` (wrong once the schema moves), and typing errors of the schema author.
const DATA = new Set([
  '$ref',
  'type',
  'enum',
  'const',
  'required',
  'items',
  'multipleOf',
  'maximum',
  'exclusiveMaximum',
  'minimum',
  'exclusiveMinimum',
  'maxLength',
  'minLength',
  'pattern',
  'maxItems',
  'minItems',
  'uniqueItems',
  'maxContains',
  'minContains',
  'maxProperties',
  'minProperties',
  'dependentRequired',
  'title',
  'description',
  'default',
  'deprecated',
  'readOnly',
  'writeOnly',
  'examples',
  'format',
  'contentEncoding',
  'contentMediaType',
])

type Kind = 'ref' | 'one' | 'list' | 'map' | 'data'

/** The kind of each keyword that the converter knows. It drops each other keyword. */
const KINDS = new Map<string, Kind>([
  ...[...DATA].map(key => [key, 'data'] as const),
  ...[...ONE, 'items'].map(key => [key, 'one'] as const),
  ...[...LIST].map(key => [key, 'list'] as const),
  ...[...MAP].map(key => [key, 'map'] as const),
  ['$ref', 'ref'],
])

/** The check of the value, for each kind that needs one. */
const FITS = new Map<Kind, (value: unknown) => boolean>([
  ['ref', value => is.string(value)],
  ['list', value => is.array(value)],
  ['map', isDict],
])

/** The kind of a keyword with this value. A value of the wrong type is data. */
function kindOf(key: string, value: unknown): Kind {
  if (key === 'items' && is.array(value)) return 'list'
  const kind = KINDS.get(key) ?? 'data'
  const fits = FITS.get(kind)?.(value) ?? true
  return fits ? kind : 'data'
}

/** The list form of `items` is the tuple of older drafts: `prefixItems` now. */
function listName(key: string): string {
  return key === 'items' ? 'prefixItems' : key
}

function distinct(values: readonly unknown[]): unknown[] {
  const seen = new Set<string>()
  return values.filter(value => {
    const key = JSON.stringify(value)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** The type of a Swagger 2 file. The `format` of the schema stays when it comes first. */
function fileType(out: Dict): Dict {
  return { type: 'string', format: out['format'] ?? 'binary' }
}

const DISTINCT = new Set(['required', 'enum'])
const LISTS_ONLY = new Set(['required', 'examples'])

/** Copies a keyword that holds data to `out`. Drops a keyword that it does not know. */
function copyData(out: Dict, key: string, value: unknown): void {
  if (!KINDS.has(key)) return
  if (is.array(value)) {
    out[key] = DISTINCT.has(key) ? distinct(value) : value
    return
  }
  // Swagger 2 and draft 3 also use `required: true` on a property: not a list, so drop it.
  if (LISTS_ONLY.has(key)) return
  if (key === 'type' && value === 'file') Object.assign(out, fileType(out))
  else out[key] = value
}

/** OpenAPI 3.0 has the draft 4 form: a boolean next to `minimum` or `maximum`. */
function repairLimit(out: Dict, flag: string, limit: string): void {
  if (!is.boolean(out[flag])) return
  if (out[flag] && is.number(out[limit])) {
    out[flag] = out[limit]
    delete out[limit]
  } else delete out[flag]
}

/** A schema with no keywords. */
function plainSchema(node: unknown): Dict | boolean {
  return is.boolean(node) ? node : {}
}

/** The last step for a schema: the limits, and `nullable` of the source `node`. */
function finished(out: Dict, node: Dict): Dict {
  repairLimit(out, 'exclusiveMinimum', 'minimum')
  repairLimit(out, 'exclusiveMaximum', 'maximum')
  return node['nullable'] === true || node['x-nullable'] === true ? nullable(out) : out
}

function withNullType(schema: Dict, types: readonly unknown[]): Dict {
  if (types.includes('null')) return schema
  const out: Dict = { ...schema, type: [...types, 'null'] }
  if (is.array(schema['enum']) && !schema['enum'].includes(null)) {
    out['enum'] = [...schema['enum'], null]
  }
  return out
}

/** Adds `null` to a schema (OpenAPI 3.0 `nullable`, Swagger `x-nullable`). */
export function nullable(schema: Dict): Dict {
  const type = schema['type']
  if (is.array(type)) return withNullType(schema, type)
  if (is.string(type)) return withNullType(schema, [type])
  const composed = ['$ref', 'oneOf', 'anyOf', 'allOf', 'enum', 'const'].some(key => key in schema)
  if (!composed) return schema
  const { description, ...rest } = schema
  return { ...(is.string(description) ? { description } : {}), anyOf: [rest, { type: 'null' }] }
}

/** The parts of a pointer that name its definition. */
function localName(pointer: string): string[] {
  const parts = pointer
    .split('/')
    .filter(part => part !== '')
    .map(part => decodeURIComponent(part).replaceAll('~1', '/').replaceAll('~0', '~'))
  const [a, b] = parts
  if (parts.length === 3 && a === 'components' && b === 'schemas') return parts.slice(2)
  if (parts.length === 2 && (a === 'definitions' || a === '$defs')) return parts.slice(1)
  return parts.slice(-2)
}

/**
 * Turns the schemas of a document into JSON Schema 2020-12. Each `$ref` becomes
 * `#/$defs/<name>`, and `bundle` adds the reachable definitions, so a result stands alone.
 * A definition is converted once. Each action shares the one object.
 */
export class Bundler {
  private readonly defs = new Map<string, Def>()
  private readonly names = new Set<string>()
  private readonly closures = new Map<Def, readonly Def[]>()

  constructor(readonly documents: Documents) {}

  /** Converts one schema. Each definition it points at goes into `refs`. */
  convert(node: unknown, uri: string, refs: Set<Def>): JsonSchema {
    const result = this.walk(node, uri, refs)
    if (is.boolean(result)) return result ? {} : { not: {} }
    return result
  }

  /** Adds `$defs`: each definition in `refs`, and each one that those need. */
  bundle(schema: JsonSchema, refs: ReadonlySet<Def>): JsonSchema {
    if (refs.size === 0) return schema
    const all = new Map<string, JsonSchema>()
    for (const ref of refs) for (const def of this.closure(ref)) all.set(def.name, def.schema)
    const names = [...all.keys()].sort()
    return { ...schema, $defs: Object.fromEntries(names.map(name => [name, all.get(name)!])) }
  }

  private closure(root: Def): readonly Def[] {
    const cached = this.closures.get(root)
    if (cached) return cached
    const seen = new Set<Def>([root])
    for (const def of seen) for (const dep of def.deps) seen.add(dep)
    const list = [...seen]
    this.closures.set(root, list)
    return list
  }

  private def(ref: string, from: string): Def {
    const target = this.documents.target(ref, from)
    const key = `${target.uri}#${target.pointer}`
    const known = this.defs.get(key)
    if (known) return known
    const def: Def = { name: this.defName(target.uri, target.pointer), schema: {}, deps: new Set() }
    // Stored before the walk, so a schema that points at itself ends.
    this.defs.set(key, def)
    def.schema = this.convert(target.value, target.uri, def.deps)
    return def
  }

  private defName(uri: string, pointer: string): string {
    const local = localName(pointer)
    if (uri !== this.documents.rootUri) {
      local.unshift(basename(uri).replace(/(\.schema)?\.(json|ya?ml)$/i, ''))
    }
    const name = local.join('.').replace(/[^A-Za-z0-9_.-]/g, '_') || 'schema'
    return unique(name, this.names, '_')
  }

  private walk(node: unknown, uri: string, refs: Set<Def>): Dict | boolean {
    if (!isDict(node)) return plainSchema(node)
    const out: Dict = {}
    for (const [key, value] of Object.entries(node)) {
      switch (kindOf(key, value)) {
        case 'ref': {
          const def = this.def(value as string, uri)
          refs.add(def)
          out['$ref'] = `#/$defs/${def.name}`
          break
        }
        case 'one':
          out[key] = this.walk(value, uri, refs)
          break
        case 'list':
          out[listName(key)] = (value as unknown[]).map(item => this.walk(item, uri, refs))
          break
        case 'map':
          out[key] = Object.fromEntries(
            Object.entries(value as Dict).map(([name, item]) => [name, this.walk(item, uri, refs)]),
          )
          break
        default:
          copyData(out, key, value)
      }
    }
    return finished(out, node)
  }
}
