import type { GraphqlOperation, JsonSchema, Pagination } from '@biscuit-ts/core'
import is from '@sindresorhus/is'
import {
  buildSchema,
  getNamedType,
  isEnumType,
  isInputObjectType,
  isInterfaceType,
  isLeafType,
  isListType,
  isNonNullType,
  isObjectType,
  isRequiredArgument,
  isScalarType,
  isUnionType,
  type GraphQLArgument,
  type GraphQLField,
  type GraphQLInputField,
  type GraphQLInputObjectType,
  type GraphQLInputType,
  type GraphQLNamedType,
  type GraphQLObjectType,
  type GraphQLInterfaceType,
  type GraphQLOutputType,
  type GraphQLSchema,
} from 'graphql'
import { documentName, graphqlName } from './names.js'
import {
  chosenPagination,
  chosenRisk,
  keep,
  Namer,
  type GraphqlSourceOperation,
  type ReadOptions,
} from './options.js'
import { defined, filledList, humanize } from './util.js'

export interface GraphqlOptions extends ReadOptions<GraphqlSourceOperation> {
  /**
   * How many levels of nested objects a document selects. Default 1: the scalars of the
   * return type, and the scalars of each object that it holds.
   */
  readonly depth?: number
  /** The JSON Schema of each custom scalar. A scalar with no entry accepts any value. */
  readonly scalars?: Readonly<Record<string, JsonSchema>>
  /** Set to `true` to select deprecated fields too. Default `false`. */
  readonly deprecatedFields?: boolean
}

const SCALARS: Readonly<Record<string, JsonSchema>> = {
  String: { type: 'string' },
  ID: { type: 'string' },
  Int: { type: 'integer' },
  Float: { type: 'number' },
  Boolean: { type: 'boolean' },
  DateTime: { type: 'string', format: 'date-time' },
  Date: { type: 'string', format: 'date' },
  UUID: { type: 'string' },
}

type Composite = GraphQLObjectType | GraphQLInterfaceType

interface Selection {
  /** The lines of the selection set, without braces. Empty for a scalar or an enum. */
  readonly lines: string[]
  readonly schema: JsonSchema
}

function withNull(schema: JsonSchema): JsonSchema {
  const type = schema['type']
  if (is.string(type)) {
    const enumeration = schema['enum']
    return {
      ...schema,
      type: [type, 'null'],
      ...(is.array(enumeration) ? { enum: [...enumeration, null] } : {}),
    }
  }
  if (Object.keys(schema).length === 0) return schema
  return { anyOf: [schema, { type: 'null' }] }
}

function indent(lines: readonly string[]): string[] {
  return lines.map(line => `  ${line}`)
}

/**
 * Reads GraphQL SDL and returns one data action for each field of `Query` and `Mutation`.
 * Each action has a document that selects the scalars of the return type.
 */
export function readGraphql(sdl: string, options: GraphqlOptions): GraphqlOperation[] {
  return new GraphqlReader(buildSchema(sdl), options).read()
}

function descriptionOf(node: { readonly description?: string | null | undefined }): JsonSchema {
  return node.description ? { description: node.description } : {}
}

/** Adds the description, the default value and `deprecated` of an argument or an input field. */
function withTexts(schema: JsonSchema, node: GraphQLArgument | GraphQLInputField): JsonSchema {
  const extra: Record<string, unknown> = { ...descriptionOf(node) }
  if (node.defaultValue !== undefined) extra['default'] = node.defaultValue
  if (node.deprecationReason != null) extra['deprecated'] = true
  return Object.keys(extra).length > 0 ? { ...schema, ...extra } : schema
}

function inputObject(
  type: GraphQLInputObjectType,
  properties: Record<string, JsonSchema>,
): JsonSchema {
  const required = Object.values(type.getFields())
    .filter(field => isNonNullType(field.type) && field.defaultValue === undefined)
    .map(field => field.name)
  return {
    type: 'object',
    ...descriptionOf(type),
    properties,
    ...defined({ required: filledList(required) }),
    additionalProperties: false,
    ...(type.isOneOf ? { minProperties: 1, maxProperties: 1 } : {}),
  }
}

/** The document of one action. Its variables have the names of the arguments. */
function documentText(
  operationType: 'query' | 'mutation',
  field: GraphQLField<unknown, unknown>,
  selected: readonly string[],
): string {
  const variables = inBrackets(field.args.map(arg => `$${arg.name}: ${String(arg.type)}`))
  const call = field.name + inBrackets(field.args.map(arg => `${arg.name}: $${arg.name}`))
  const body = selected.length > 0 ? [`${call} {`, ...indent(selected), '}'] : [call]
  const head = `${operationType} ${documentName(field.name)}${variables}`
  return [`${head} {`, ...indent(body), '}'].join('\n')
}

function inBrackets(parts: readonly string[]): string {
  return parts.length > 0 ? `(${parts.join(', ')})` : ''
}

/** Relay pages: the connection field has the arguments `after` and `first`. */
function detectedPages(
  field: GraphQLField<unknown, unknown>,
  itemsPath: string,
): Pagination | undefined {
  const names = field.args.map(arg => arg.name)
  if (!names.includes('after') || !names.includes('first')) return undefined
  return {
    style: 'cursor',
    cursorParam: 'after',
    nextPath: 'pageInfo.endCursor',
    itemsPath,
    hasMorePath: 'pageInfo.hasNextPage',
  }
}

/** The operation, as the overrides see it. */
function sourceOf(
  connector: string,
  operationType: 'query' | 'mutation',
  field: GraphQLField<unknown, unknown>,
  connection: boolean,
): GraphqlSourceOperation {
  const description = field.description?.trim() || undefined
  return {
    kind: 'graphql',
    // The parity id uses the fixed words `Query` and `Mutation`, whatever the schema calls them.
    operation: `${operationType === 'query' ? 'Query' : 'Mutation'}.${field.name}`,
    operationType,
    field: field.name,
    returnType: String(field.type),
    ...defined({ description }),
    deprecated: field.deprecationReason != null,
    defaultName: graphqlName(connector, { operationType, field: field.name, connection }),
  }
}

class GraphqlReader {
  private readonly depth: number
  private readonly scalars: Readonly<Record<string, JsonSchema>>
  private readonly defs = new Map<string, { schema: JsonSchema; deps: Set<string> }>()
  private readonly namer: Namer<GraphqlSourceOperation>

  constructor(
    private readonly schema: GraphQLSchema,
    private readonly options: GraphqlOptions,
  ) {
    this.depth = options.depth ?? 1
    this.scalars = { ...SCALARS, ...options.scalars }
    this.namer = new Namer(options)
  }

  read(): GraphqlOperation[] {
    const out: GraphqlOperation[] = []
    const roots = [
      ['query', this.schema.getQueryType()],
      ['mutation', this.schema.getMutationType()],
    ] as const
    for (const [operationType, root] of roots) {
      if (!root) continue
      for (const field of Object.values(root.getFields())) {
        const operation = this.operation(operationType, field)
        if (operation) out.push(operation)
      }
    }
    return out
  }

  private operation(
    operationType: 'query' | 'mutation',
    field: GraphQLField<unknown, unknown>,
  ): GraphqlOperation | undefined {
    const { options } = this
    const named = getNamedType(field.type)
    const connection = this.connection(named)
    const source = sourceOf(options.connector, operationType, field, connection !== undefined)
    if (!keep(source, options)) return undefined
    const name = this.namer.name(source)

    const detected = connection && detectedPages(field, connection.items)
    const input = this.input(field.args)
    const selection = this.select(field.type, this.depth)
    const pagination = chosenPagination(options, source, detected)

    return {
      kind: 'graphql',
      name,
      connector: options.connector,
      title: humanize(field.name),
      description: source.description ?? `Runs the ${field.name} ${operationType}.`,
      risk: chosenRisk(options, source),
      input,
      ...(options.output === false ? {} : { output: selection.schema }),
      generated: true,
      operation: source.operation,
      ...defined({ deprecated: source.deprecated || undefined }),
      operationType,
      document: documentText(operationType, field, selection.lines),
      field: field.name,
      ...defined({ pagination }),
    }
  }

  // ───────────── input ─────────────

  /** One property for each argument. The input object is the variables. */
  private input(args: readonly GraphQLArgument[]): JsonSchema {
    const properties: Record<string, JsonSchema> = {}
    const refs = new Set<string>()
    for (const arg of args) {
      properties[arg.name] = withTexts(this.inputSchema(arg.type, refs), arg)
    }
    const required = filledList(args.filter(isRequiredArgument).map(arg => arg.name))
    return this.bundle(
      {
        type: 'object',
        properties,
        ...defined({ required }),
        additionalProperties: false,
      },
      refs,
    )
  }

  private scalar(name: string): JsonSchema {
    return this.scalars[name] ?? {}
  }

  private inputSchema(type: GraphQLInputType, refs: Set<string>): JsonSchema {
    if (isNonNullType(type)) return this.inputInner(type.ofType, refs)
    return withNull(this.inputInner(type, refs))
  }

  private inputInner(type: GraphQLInputType, refs: Set<string>): JsonSchema {
    if (isNonNullType(type)) return this.inputInner(type.ofType, refs)
    if (isListType(type)) return { type: 'array', items: this.inputSchema(type.ofType, refs) }
    if (isScalarType(type)) return this.scalar(type.name)
    this.define(type)
    refs.add(type.name)
    return { $ref: `#/$defs/${type.name}` }
  }

  /** Writes the definition of an enum or an input object, once. */
  private define(type: GraphQLNamedType): void {
    if (this.defs.has(type.name)) return
    const def = { schema: {} as JsonSchema, deps: new Set<string>() }
    this.defs.set(type.name, def)
    if (isEnumType(type)) {
      def.schema = {
        type: 'string',
        enum: type.getValues().map(value => value.name),
        ...descriptionOf(type),
      }
    } else if (isInputObjectType(type)) {
      const properties: Record<string, JsonSchema> = {}
      for (const field of Object.values(type.getFields())) {
        properties[field.name] = withTexts(this.inputSchema(field.type, def.deps), field)
      }
      def.schema = inputObject(type, properties)
    }
  }

  private bundle(schema: JsonSchema, refs: ReadonlySet<string>): JsonSchema {
    if (refs.size === 0) return schema
    const seen = new Set(refs)
    for (const name of seen) for (const dep of this.defs.get(name)!.deps) seen.add(dep)
    const names = [...seen].sort()
    return {
      ...schema,
      $defs: Object.fromEntries(names.map(name => [name, this.defs.get(name)!.schema])),
    }
  }

  // ───────────── output ─────────────

  /** A Relay connection: a `*Connection` type with `pageInfo`, and `nodes` or `edges`. */
  private connection(
    type: GraphQLNamedType,
  ): { items: 'nodes' | 'edges'; type: GraphQLObjectType } | undefined {
    if (!isObjectType(type) || !type.name.endsWith('Connection')) return undefined
    const fields = type.getFields()
    if (!fields['pageInfo']) return undefined
    if (fields['nodes']) return { items: 'nodes', type }
    if (fields['edges']) return { items: 'edges', type }
    return undefined
  }

  private leafSchema(type: GraphQLNamedType): JsonSchema {
    if (isEnumType(type)) {
      return { type: 'string', enum: type.getValues().map(value => value.name) }
    }
    return this.scalar(type.name)
  }

  /** Applies the list and non-null wrappers of `type` to the schema of its named type. */
  private wrap(type: GraphQLOutputType, inner: JsonSchema): JsonSchema {
    if (isNonNullType(type)) return this.wrapInner(type.ofType, inner)
    return withNull(this.wrapInner(type, inner))
  }

  private wrapInner(type: GraphQLOutputType, inner: JsonSchema): JsonSchema {
    if (isNonNullType(type)) return this.wrapInner(type.ofType, inner)
    if (isListType(type)) return { type: 'array', items: this.wrap(type.ofType, inner) }
    return inner
  }

  private select(type: GraphQLOutputType, depth: number): Selection {
    const named = getNamedType(type)
    const inner = this.selectNamed(named, depth, true)
    return { lines: inner.lines, schema: this.wrap(type, inner.schema) }
  }

  private selectNamed(type: GraphQLNamedType, depth: number, root: boolean): Selection {
    if (isLeafType(type)) return { lines: [], schema: this.leafSchema(type) }
    const connection = root ? this.connection(type) : undefined
    if (connection) return this.selectConnection(connection)
    if (isUnionType(type)) return this.selectUnion(type.getTypes(), depth)
    if (isObjectType(type) || isInterfaceType(type)) return this.selectFields(type, depth)
    return { lines: ['__typename'], schema: { type: 'object' } }
  }

  private selectConnection(connection: {
    items: 'nodes' | 'edges'
    type: GraphQLObjectType
  }): Selection {
    const fields = connection.type.getFields()
    const itemsField = fields[connection.items]!
    const lines: string[] = []
    let items: Selection
    if (connection.items === 'nodes') {
      items = this.selectNamed(getNamedType(itemsField.type), this.depth, false)
    } else {
      // An edge: its scalars (`cursor`) and its `node`.
      const edge = getNamedType(itemsField.type)
      items = isObjectType(edge)
        ? this.selectFields(edge, this.depth + 1)
        : this.selectNamed(edge, this.depth, false)
    }
    lines.push(`${connection.items} {`, ...indent(items.lines), '}')
    const page = this.selectPageInfo(getNamedType(fields['pageInfo']!.type))
    lines.push('pageInfo {', ...indent(page.lines), '}')
    return {
      lines,
      schema: {
        type: 'object',
        properties: {
          [connection.items]: this.wrap(itemsField.type, items.schema),
          pageInfo: this.wrap(fields['pageInfo']!.type, page.schema),
        },
        required: [connection.items, 'pageInfo'],
      },
    }
  }

  private selectPageInfo(pageInfo: GraphQLNamedType): Selection {
    const fields = isObjectType(pageInfo) ? pageInfo.getFields() : {}
    const lines: string[] = []
    const properties: Record<string, JsonSchema> = {}
    for (const key of ['hasNextPage', 'endCursor']) {
      const field = fields[key]
      if (!field) continue
      lines.push(key)
      properties[key] = this.wrap(field.type, this.leafSchema(getNamedType(field.type)))
    }
    if (lines.length === 0) lines.push('__typename')
    return { lines, schema: { type: 'object', properties } }
  }

  private selectUnion(members: readonly GraphQLObjectType[], depth: number): Selection {
    const lines = ['__typename']
    const variants: JsonSchema[] = []
    // Two members can have one field name with two types. GraphQL refuses that in one
    // selection, so the later member leaves the field out.
    const shapes = new Map<string, string>()
    for (const member of members) {
      const selected = this.selectFields(member, depth, shapes)
      const own = selected.lines.filter(line => line !== '__typename')
      if (own.length > 0) lines.push(`... on ${member.name} {`, ...indent(own), '}')
      variants.push({
        ...selected.schema,
        properties: {
          __typename: { const: member.name },
          ...(selected.schema['properties'] as object),
        },
      })
    }
    return { lines, schema: variants.length === 1 ? variants[0]! : { anyOf: variants } }
  }

  /** `false`: a selection cannot have the field, or an earlier member has it with another type. */
  private takes(field: GraphQLField<unknown, unknown>, shapes?: Map<string, string>): boolean {
    if (field.args.some(isRequiredArgument)) return false
    if (field.deprecationReason != null && !this.options.deprecatedFields) return false
    if (!shapes) return true
    const shape = String(field.type)
    const known = shapes.get(field.name) ?? shape
    if (known !== shape) return false
    shapes.set(field.name, shape)
    return true
  }

  /** The scalars and enums of a type, and its nested objects while `depth` is above 0. */
  private selectFields(type: Composite, depth: number, shapes?: Map<string, string>): Selection {
    const lines: string[] = []
    const properties: Record<string, JsonSchema> = {}
    const required: string[] = []
    for (const field of Object.values(type.getFields())) {
      if (!this.takes(field, shapes)) continue
      const named = getNamedType(field.type)
      let schema: JsonSchema
      if (isLeafType(named)) {
        lines.push(field.name)
        schema = this.leafSchema(named)
      } else {
        // A nested connection is a second page of data: leave it to its own action.
        if (depth <= 0 || this.connection(named)) continue
        const nested = this.selectNamed(named, depth - 1, false)
        lines.push(`${field.name} {`, ...indent(nested.lines), '}')
        schema = nested.schema
      }
      properties[field.name] = this.wrap(field.type, schema)
      if (isNonNullType(field.type)) required.push(field.name)
    }
    return fieldsSelection(type, lines, properties, required)
  }
}

function fieldsSelection(
  type: Composite,
  lines: string[],
  properties: Record<string, JsonSchema>,
  required: readonly string[],
): Selection {
  if (isInterfaceType(type) || lines.length === 0) {
    lines.unshift('__typename')
    properties['__typename'] = { type: 'string' }
  }
  return {
    lines,
    schema: { type: 'object', properties, ...defined({ required: filledList(required) }) },
  }
}
