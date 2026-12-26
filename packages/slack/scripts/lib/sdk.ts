// Reads the official @slack/web-api TypeScript source and turns its types into JSON Schema.
// The TypeScript type checker does the work: no type is parsed by hand.
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import ts from 'typescript'
import { cleanDoc, readMethods, type SdkMethod } from './methods.ts'

export type Schema = { [key: string]: unknown }

/**
 * A stand-in for `WebClient.ts`, which the schema folder does not hold. The response types
 * import `WebAPICallResult` from it. Written by hand from the public shape of the SDK.
 */
const WEB_CLIENT_STUB = `
export interface WebAPICallResult {
  ok: boolean;
  error?: string;
  response_metadata?: {
    warnings?: string[];
    next_cursor?: string;
    scopes?: string[];
    acceptedScopes?: string[];
    retryAfter?: number;
    messages?: string[];
  };
}
export class WebClient {}
export type WebClientEvent = string;
`

/** A type that JSON cannot hold: a function, a `Buffer`, a `Stream`. */
export class Unsupported extends Error {}

function partsText(parts: readonly ts.SymbolDisplayPart[] | undefined): string {
  return (parts ?? []).map(part => part.text).join('')
}

/** A compiler host that finds `WEB_CLIENT_STUB` at one path, and each other file on the disk. */
function stubHost(options: ts.CompilerOptions, stubPath: string): ts.CompilerHost {
  const host = ts.createCompilerHost(options)
  const readFile = host.readFile.bind(host)
  const fileExists = host.fileExists.bind(host)
  const getSourceFile = host.getSourceFile.bind(host)
  host.fileExists = path => resolve(path) === stubPath || fileExists(path)
  host.readFile = path => (resolve(path) === stubPath ? WEB_CLIENT_STUB : readFile(path))
  host.getSourceFile = (path, languageVersion, ...rest) =>
    resolve(path) === stubPath
      ? ts.createSourceFile(path, WEB_CLIENT_STUB, languageVersion, true)
      : getSourceFile(path, languageVersion, ...rest)
  return host
}

/** What the shapes of an arguments type say about one key. */
interface Slot {
  /** The schemas of the key, by their JSON text. */
  readonly schemas: Map<string, Schema>
  requiredIn: number
  description?: string
  deprecated?: boolean
}

/** A key that JSON cannot hold. */
export interface DroppedKey {
  readonly key: string
  readonly required: boolean
  readonly reason: string
}

const isOptional = (symbol: ts.Symbol): boolean => Boolean(symbol.flags & ts.SymbolFlags.Optional)

function slotSchema(slot: Slot): Schema {
  return {
    ...unionOf([...slot.schemas.values()]),
    ...(slot.description ? { description: slot.description } : {}),
    ...(slot.deprecated ? { deprecated: true } : {}),
  }
}

/** The object schema of the keys of `count` shapes, with no property for a dropped key. */
function slotsSchema(
  slots: ReadonlyMap<string, Slot>,
  dropped: ReadonlySet<string>,
  count: number,
): Schema {
  const sorted = [...slots].sort(([a], [b]) => a.localeCompare(b))
  const required = sorted.filter(([, slot]) => slot.requiredIn === count).map(([name]) => name)
  const properties: Record<string, Schema> = {}
  for (const [name, slot] of sorted) if (!dropped.has(name)) properties[name] = slotSchema(slot)
  return { type: 'object', properties, ...(required.length > 0 ? { required } : {}) }
}

/** One schema for some constants. `undefined` when one of the other schemas accepts them. */
function constantsSchema(values: readonly unknown[], rest: readonly Schema[]): Schema | undefined {
  const [kind, ...others] = new Set(values.map(value => typeof value))
  const type = others.length === 0 ? { type: kind } : {}
  if (others.length === 0 && rest.some(schema => schema['type'] === kind)) return undefined
  if (values.length === 2 && values.includes(true) && values.includes(false)) {
    return { type: 'boolean' }
  }
  return values.length === 1 ? { ...type, const: values[0] } : { ...type, enum: values }
}

function unionOf(schemas: readonly Schema[]): Schema {
  const list = [...new Map(schemas.map(schema => [JSON.stringify(schema), schema])).values()]
  // `{}` accepts each value, so a union with it is `{}`.
  if (list.some(schema => Object.keys(schema).length === 0)) return {}
  const constants = list.filter(schema => 'const' in schema).map(schema => schema['const'])
  const rest = list.filter(schema => !('const' in schema))
  const merged = constants.length > 0 ? constantsSchema(constants, rest) : undefined
  const all = merged ? [...rest, merged] : rest
  return all.length === 1 ? all[0]! : { anyOf: all }
}

const { TypeFlags } = ts

/** The types with one plain schema, by their flags. */
const PLAIN: readonly (readonly [number, Schema])[] = [
  [TypeFlags.Any | TypeFlags.Unknown | TypeFlags.TypeParameter, {}],
  [TypeFlags.Null, { type: 'null' }],
  [TypeFlags.Boolean, { type: 'boolean' }],
  [TypeFlags.String | TypeFlags.TemplateLiteral | TypeFlags.StringMapping, { type: 'string' }],
  [TypeFlags.Number, { type: 'number' }],
  [TypeFlags.BigInt | TypeFlags.BigIntLiteral, { type: 'integer' }],
]

/** The types that JSON cannot hold, by their flags. */
const NOT_JSON: readonly (readonly [number, string])[] = [
  [TypeFlags.Never, 'never'],
  [TypeFlags.Undefined | TypeFlags.Void, 'undefined'],
  [TypeFlags.ESSymbol | TypeFlags.UniqueESSymbol, 'symbol'],
]

/** The rules that come last, for a type that is none of the shapes. */
const REST: readonly (readonly [number, Schema])[] = [
  [TypeFlags.NonPrimitive, { type: 'object' }],
  [TypeFlags.Index, { type: 'string' }],
  [TypeFlags.Conditional | TypeFlags.IndexedAccess | TypeFlags.Substitution, {}],
]

function byFlags<T>(type: ts.Type, rules: readonly (readonly [number, T])[]): T | undefined {
  return rules.find(([flags]) => type.flags & flags)?.[1]
}

function primitiveSchema(type: ts.Type): Schema | undefined {
  const reason = byFlags(type, NOT_JSON)
  if (reason) throw new Unsupported(reason)
  if (type.flags & TypeFlags.BooleanLiteral) {
    return { const: (type as ts.Type & { intrinsicName: string }).intrinsicName === 'true' }
  }
  if (type.isStringLiteral() || type.isNumberLiteral()) return { const: type.value }
  const plain = byFlags(type, PLAIN)
  return plain && { ...plain }
}

/** The primitive of `string & {}` and friends: a primitive with a brand. */
function brandedPrimitive(type: ts.Type): ts.Type | undefined {
  if (!type.isIntersection()) return undefined
  return type.types.find(item => item.flags & (TypeFlags.StringLike | TypeFlags.NumberLike))
}

const isAbsent = (type: ts.Type): boolean =>
  Boolean(type.flags & (TypeFlags.Undefined | TypeFlags.Void))

export class Sdk {
  readonly program: ts.Program
  readonly checker: ts.TypeChecker
  /** Shared definitions, by name. */
  readonly defs = new Map<string, Schema>()
  private readonly defNames = new Map<ts.Symbol, string>()
  private readonly usedNames = new Set<string>()
  private readonly requestExports: Map<string, ts.Symbol>
  private readonly responseExports: Map<string, ts.Symbol>

  readonly root: string
  /** Set while a response type is read. See `structure`. */
  lenient = false

  constructor(root: string, packageDir: string) {
    this.root = root
    const require = createRequire(join(packageDir, 'package.json'))
    const nodeTypes = dirname(require.resolve('@types/node/package.json'))
    const options: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      types: [],
      paths: {
        '@slack/types': [
          join(dirname(require.resolve('@slack/types/package.json')), 'dist/index.d.ts'),
        ],
      },
    }
    const roots = [
      resolve(root, 'types/request/index.ts'),
      resolve(root, 'types/response/index.ts'),
      join(nodeTypes, 'index.d.ts'),
    ]
    for (const path of roots) if (!existsSync(path)) throw new Error(`Missing ${path}`)
    this.program = ts.createProgram(
      roots,
      options,
      stubHost(options, resolve(root, 'WebClient.ts')),
    )
    this.checker = this.program.getTypeChecker()
    this.requestExports = this.exportsOf(roots[0]!)
    this.responseExports = this.exportsOf(roots[1]!)
  }

  private exportsOf(path: string): Map<string, ts.Symbol> {
    const file = this.program.getSourceFile(path)
    const symbol = file && this.checker.getSymbolAtLocation(file)
    if (!symbol) throw new Error(`No module symbol for ${path}`)
    return new Map(this.checker.getExportsOfModule(symbol).map(item => [item.name, item]))
  }

  /** Reads the method table of `methods.ts`: each `bindApiCall<Args, Response>(this, 'name')`. */
  methods(): SdkMethod[] {
    const path = resolve(this.root, 'methods.ts')
    const source = ts.createSourceFile(
      path,
      readFileSync(path, 'utf8'),
      ts.ScriptTarget.ES2022,
      true,
    )
    return readMethods(source)
  }

  /** The types of an arguments expression: one exported name, or a union of names. */
  argsTypesOf(expression: string): ts.Type[] | undefined {
    const out: ts.Type[] = []
    for (const name of expression.split('|').map(part => part.trim())) {
      const symbol = this.requestExports.get(name)
      if (!symbol) return undefined
      out.push(this.checker.getDeclaredTypeOfSymbol(this.resolveAlias(symbol)))
    }
    return out
  }

  responseTypeOf(name: string): ts.Type | undefined {
    const symbol = this.responseExports.get(name)
    return symbol && this.checker.getDeclaredTypeOfSymbol(this.resolveAlias(symbol))
  }

  private resolveAlias(symbol: ts.Symbol): ts.Symbol {
    return symbol.flags & ts.SymbolFlags.Alias ? this.checker.getAliasedSymbol(symbol) : symbol
  }

  // ───────────── The flat input object of a method ─────────────

  /** The object types that a value of the type can be: the members of each union, crossed. */
  private variants(type: ts.Type, depth = 0): ts.Type[] {
    if (type.isUnion()) {
      return type.types
        .filter(member => !isAbsent(member))
        .flatMap(member => this.variants(member, depth + 1))
    }
    return [type]
  }

  /**
   * One flat object schema for an arguments type. A union of argument shapes becomes one
   * object: a key is required only when each shape requires it, and a key has each type that
   * a shape gives it. Rules between keys ("pass `text` or `blocks`") are lost on purpose: a
   * model reads a flat object better than a union of 24 shapes, and Slack checks the rest.
   */
  flatObject(
    types: readonly ts.Type[],
    omit: ReadonlySet<string>,
  ): { schema: Schema; dropped: DroppedKey[] } {
    const variants = types.flatMap(type => this.variants(type))
    if (variants.length === 0) throw new Unsupported('no object shape')
    const slots = new Map<string, Slot>()
    const droppedIn = new Map<string, { count: number; reason: string }>()
    const add = (prop: ts.Symbol): void => {
      try {
        this.addKey(slots, prop)
      } catch (error) {
        if (!(error instanceof Unsupported)) throw error
        // A key that JSON cannot hold (a `Buffer`): the action cannot send it.
        const entry = droppedIn.get(prop.name) ?? { count: 0, reason: error.message }
        if (!isOptional(prop)) entry.count += 1
        droppedIn.set(prop.name, entry)
      }
    }
    for (const variant of variants) {
      for (const prop of this.keysOf(variant)) if (!omit.has(prop.name)) add(prop)
    }
    const dropped = [...droppedIn].map(([key, { count, reason }]) => ({
      key,
      required: count === variants.length,
      reason,
    }))
    return { schema: slotsSchema(slots, new Set(droppedIn.keys()), variants.length), dropped }
  }

  /** The keys of one shape of an arguments type. */
  private keysOf(variant: ts.Type): ts.Symbol[] {
    // `object`: an argument object with no known key.
    if (variant.flags & TypeFlags.NonPrimitive) return []
    if (!(variant.flags & (TypeFlags.Object | TypeFlags.Intersection))) {
      throw new Unsupported(`arguments are not an object: ${this.checker.typeToString(variant)}`)
    }
    return this.checker.getPropertiesOfType(variant)
  }

  private addKey(slots: Map<string, Slot>, prop: ts.Symbol): void {
    const schema = this.propertySchema(this.checker.getTypeOfSymbol(prop))
    if (!schema) return
    const slot: Slot = slots.get(prop.name) ?? { schemas: new Map(), requiredIn: 0 }
    slots.set(prop.name, slot)
    const key = JSON.stringify(schema)
    if (!slot.schemas.has(key)) slot.schemas.set(key, schema)
    if (!isOptional(prop)) slot.requiredIn += 1
    const doc = this.docOf(prop)
    slot.description ??= doc.description
    slot.deprecated ??= doc.deprecated
  }

  // ───────────── Types to JSON Schema ─────────────

  private docOf(symbol: ts.Symbol): { description?: string; deprecated?: boolean } {
    const tags = symbol.getJsDocTags(this.checker)
    const tagged = tags.find(tag => tag.name === 'description')
    const text = cleanDoc(
      tagged ? partsText(tagged.text) : partsText(symbol.getDocumentationComment(this.checker)),
    )
    const deprecated = tags.some(tag => tag.name === 'deprecated')
    return { ...(text ? { description: text } : {}), ...(deprecated ? { deprecated } : {}) }
  }

  /** The schema of a property type. `undefined` for `never` and `undefined`: no such key. */
  private propertySchema(type: ts.Type): Schema | undefined {
    if (type.flags & (TypeFlags.Never | TypeFlags.Undefined | TypeFlags.Void)) {
      return undefined
    }
    return this.schema(type, 0)
  }

  private defName(symbol: ts.Symbol): string {
    const file = symbol.declarations?.[0]?.getSourceFile().fileName ?? ''
    const response = /types\/response\/(\w+)\.ts$/.exec(file)?.[1]
    const base = (
      response && response !== symbol.name ? response + symbol.name : symbol.name
    ).replace(/[^A-Za-z0-9_]/g, '')
    let name = base || 'Type'
    for (let index = 2; this.usedNames.has(name); index++) name = `${base}${index}`
    this.usedNames.add(name)
    this.defNames.set(symbol, name)
    return name
  }

  /** The symbol that names a type, when it is worth a shared definition. */
  private named(type: ts.Type): ts.Symbol | undefined {
    if (type.aliasSymbol) return type.aliasTypeArguments?.length ? undefined : type.aliasSymbol
    const symbol = type.getSymbol()
    if (!symbol || !(type.flags & TypeFlags.Object)) return undefined
    if (!(symbol.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.Class))) return undefined
    const reference = type as ts.TypeReference
    if (reference.typeArguments?.length) return undefined
    return symbol
  }

  private external(symbol: ts.Symbol | undefined): boolean {
    const file = symbol?.declarations?.[0]?.getSourceFile()
    // A mapped type (`Partial`, `Record`) has an anonymous symbol in the library. It is plain data.
    if (!file || !symbol || !(symbol.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.Class))) {
      return false
    }
    return (
      this.program.isSourceFileDefaultLibrary(file) ||
      /node_modules\/@types\/node\//.test(file.fileName)
    )
  }

  schema(type: ts.Type, depth: number): Schema {
    if (depth > 40) return {}
    const primitive = primitiveSchema(type)
    if (primitive) return primitive
    const symbol = this.named(type)
    if (symbol && !this.external(symbol) && !this.checker.isArrayType(type)) {
      return { $ref: `#/components/schemas/${this.define(symbol, type, depth)}` }
    }
    return this.structure(type, depth + 1)
  }

  /** The name of the shared definition of a type. The first use writes the definition. */
  private define(symbol: ts.Symbol, type: ts.Type, depth: number): string {
    const known = this.defNames.get(symbol)
    if (known) return known
    const name = this.defName(symbol)
    const doc = this.docOf(symbol)
    try {
      const body = this.structure(type, depth + 1)
      this.defs.set(name, { ...body, ...(doc.description && !body['description'] ? doc : {}) })
    } catch (error) {
      this.defNames.delete(symbol)
      this.usedNames.delete(name)
      throw error
    }
    return name
  }

  private structure(type: ts.Type, depth: number): Schema {
    const { checker } = this
    if (type.isUnion()) {
      const members = type.types.filter(member => !isAbsent(member))
      return unionOf(members.map(member => this.schema(member, depth)))
    }
    if (checker.isTupleType(type)) return this.tuple(type as ts.TupleTypeReference, depth)
    if (checker.isArrayType(type)) {
      const [element] = checker.getTypeArguments(type as ts.TypeReference)
      return { type: 'array', items: element ? this.schema(element, depth) : {} }
    }
    const primitive = brandedPrimitive(type)
    if (primitive) return this.schema(primitive, depth)
    if (type.flags & (TypeFlags.Object | TypeFlags.Intersection)) return this.object(type, depth)
    const schema = byFlags(type, REST)
    if (!schema) throw new Unsupported(`no rule for ${checker.typeToString(type)}`)
    return { ...schema }
  }

  private tuple(type: ts.TupleTypeReference, depth: number): Schema {
    const elements = this.checker.getTypeArguments(type)
    const flagsOf = type.target.elementFlags
    const min = flagsOf.filter(flag => flag & ts.ElementFlags.Required).length
    const open = flagsOf.some(flag => flag & ts.ElementFlags.Variable)
    return {
      type: 'array',
      items: unionOf(elements.map(element => this.schema(element, depth))),
      ...(min > 0 ? { minItems: min } : {}),
      ...(open ? {} : { maxItems: elements.length }),
    }
  }

  /** Refuses a class of a library and a function. */
  private assertData(type: ts.Type): void {
    const symbol = type.getSymbol() ?? type.aliasSymbol
    if (this.external(symbol)) {
      throw new Unsupported(`${symbol?.name ?? 'a library type'} is not JSON`)
    }
    if (type.getCallSignatures().length > 0 || type.getConstructSignatures().length > 0) {
      throw new Unsupported('a function is not JSON')
    }
  }

  private object(type: ts.Type, depth: number): Schema {
    this.assertData(type)
    const properties: Record<string, Schema> = {}
    const required: string[] = []
    for (const prop of this.checker.getPropertiesOfType(type)) {
      const schema = this.valueSchema(prop)
      if (!schema) continue
      properties[prop.name] = { ...schema, ...this.docOf(prop) }
      if (!isOptional(prop)) required.push(prop.name)
    }
    const index = this.checker.getIndexInfosOfType(type)[0]
    return {
      type: 'object',
      ...(Object.keys(properties).length > 0 ? { properties } : {}),
      ...(required.length > 0 ? { required } : {}),
      ...(index ? { additionalProperties: this.schema(index.type, depth) } : {}),
    }
  }

  /** The schema of a key of an object. */
  private valueSchema(prop: ts.Symbol): Schema | undefined {
    try {
      return this.propertySchema(this.checker.getTypeOfSymbol(prop))
    } catch (error) {
      // In a response, a key with a type that JSON cannot hold accepts any value.
      if (this.lenient && error instanceof Unsupported) return {}
      throw error
    }
  }

  /** The definitions that a schema uses, and the ones those use. */
  closure(schemas: readonly unknown[]): Record<string, Schema> {
    const out = new Map<string, Schema>()
    const follow = (ref: string): void => {
      const name = ref.slice('#/components/schemas/'.length)
      const def = this.defs.get(name)
      if (!def || out.has(name)) return
      out.set(name, def)
      walk(def)
    }
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) return void value.forEach(walk)
      if (value === null || typeof value !== 'object') return
      for (const [key, item] of Object.entries(value)) {
        if (key === '$ref' && typeof item === 'string') follow(item)
        else walk(item)
      }
    }
    walk(schemas)
    return Object.fromEntries([...out].sort(([a], [b]) => a.localeCompare(b)))
  }
}
