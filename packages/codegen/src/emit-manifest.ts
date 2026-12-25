import type { JsonSchema, OperationManifest } from '@biscuit-ts/core'
import { DefRegistry, defsOf, directRefs, withoutDefs } from './defs.js'
import { emitTypes } from './emit-types.js'
import { GENERATED_HEADER } from './header.js'
import { identifier, unique, words } from './util.js'

export interface EmitManifestOptions {
  /**
   * Where shared `$defs` go.
   * - `inline`: each schema holds its own `$defs`. Each file is plain data.
   * - `shared`: `defs.ts` holds each definition once, and a schema gets its `$defs` from it.
   * - `auto` (default): `shared` when the inline definitions are more than `sharedAbove` bytes.
   */
  readonly defs?: 'inline' | 'shared' | 'auto'
  /** The limit for `auto`, in bytes. Default 262144. */
  readonly sharedAbove?: number
  /** A group with more source than this splits into parts. Default 1048576. */
  readonly maxFileBytes?: number
  /** The extension of relative imports. Default `.js`. */
  readonly importExtension?: string
  /** The group of an action: its file and its export. Default: the second part of the name. */
  readonly group?: (operation: OperationManifest) => string
  /** Also write `types.ts` (see `emitTypes`). Default `false`. */
  readonly types?: boolean
}

const KEYS = [
  'kind',
  'name',
  'connector',
  'title',
  'description',
  'risk',
  'operation',
  'generated',
  'deprecated',
  'identities',
  'scopes',
  'method',
  'path',
  'params',
  'encoding',
  'bodyKey',
  'operationType',
  'field',
  'document',
  'pagination',
  'input',
  'output',
]

function fileName(group: string): string {
  return (
    words(group)
      .map(word => word.toLowerCase())
      .join('-') || 'operations'
  )
}

const TYPE_IMPORT = `import type { OperationManifest } from '@biscuit-ts/core'\n`

/** Writes the schemas and the operations. It knows which definitions the actions share. */
class SourceWriter {
  readonly registry = new DefRegistry()
  /** The schemas with a definition that clashes. They keep their own `$defs`. */
  private readonly whole = new Set<JsonSchema>()
  readonly shared: boolean

  constructor(operations: readonly OperationManifest[], options: EmitManifestOptions) {
    for (const operation of operations) {
      for (const schema of [operation.input, operation.output]) {
        if (schema && !this.registry.registerAll(schema)) this.whole.add(schema)
      }
    }
    this.shared = this.registry.byName.size > 0 && this.wantsShared(options)
  }

  private wantsShared(options: EmitManifestOptions): boolean {
    const mode = options.defs ?? 'auto'
    if (mode !== 'auto') return mode === 'shared'
    let inlineBytes = 0
    for (const def of this.registry.byName.values()) inlineBytes += def.json.length * def.uses
    return inlineBytes > (options.sharedAbove ?? 262_144)
  }

  private schema(schema: JsonSchema): { source: string; uses: boolean } {
    if (!this.shared || this.whole.has(schema) || Object.keys(defsOf(schema)).length === 0) {
      return { source: JSON.stringify(schema), uses: false }
    }
    const body = JSON.stringify(withoutDefs(schema))
    const roots = [...directRefs(schema)].sort().map(name => JSON.stringify(name))
    const defs = `"$defs":defs(${roots.join(',')})`
    const source = body === '{}' ? `{${defs}}` : `${body.slice(0, -1)},${defs}}`
    return { source, uses: true }
  }

  /** The source of one operation. `uses`: it needs the import of `defs`. */
  operation(operation: OperationManifest): { source: string; uses: boolean } {
    const record = operation as unknown as Record<string, unknown>
    const keys = [...KEYS, ...Object.keys(record).filter(key => !KEYS.includes(key))]
    let uses = false
    let lines = ''
    for (const key of keys) {
      const value = record[key]
      if (value === undefined) continue
      const written =
        key === 'input' || key === 'output'
          ? this.schema(value as JsonSchema)
          : { source: JSON.stringify(value), uses: false }
      uses ||= written.uses
      lines += `    ${key}: ${written.source},\n`
    }
    return { source: `  {\n${lines || '\n'}  },\n`, uses }
  }
}

/** The operations of each group, in the order of their first operation. */
function grouped(
  operations: readonly OperationManifest[],
  options: EmitManifestOptions,
): Map<string, OperationManifest[]> {
  const groups = new Map<string, OperationManifest[]>()
  for (const operation of operations) {
    const group = options.group?.(operation) ?? operation.name.split('.')[1] ?? 'operations'
    if (!groups.has(group)) groups.set(group, [])
    groups.get(group)!.push(operation)
  }
  return groups
}

interface Part {
  readonly sources: string[]
  bytes: number
  uses: boolean
}

/** Splits a group by size. Each part keeps the order of the schema. */
function partsOf(
  list: readonly OperationManifest[],
  writer: SourceWriter,
  maxBytes: number,
): Part[] {
  const parts: Part[] = []
  for (const operation of list) {
    const { source, uses } = writer.operation(operation)
    let part = parts.at(-1)
    if (!part || (part.bytes > 0 && part.bytes + source.length > maxBytes)) {
      part = { sources: [], bytes: 0, uses: false }
      parts.push(part)
    }
    part.sources.push(source)
    part.bytes += source.length
    part.uses ||= uses
  }
  return parts
}

function moduleSource(name: string, part: Part, extension: string): string {
  return (
    `${GENERATED_HEADER}\n${TYPE_IMPORT}` +
    (part.uses ? `import { defs } from './defs${extension}'\n` : '') +
    `\nexport const ${name}: readonly OperationManifest[] = [\n${part.sources.join('')}]\n`
  )
}

/** The module that joins the parts of one group. */
function joinSource(name: string, partFiles: readonly string[], extension: string): string {
  const imports = partFiles.map(
    (part, i) => `import { part as part${i + 1} } from './${part}${extension}'\n`,
  )
  const spreads = partFiles.map((_, i) => `...part${i + 1}`)
  return (
    `${GENERATED_HEADER}\n${TYPE_IMPORT}${imports.join('')}` +
    `\nexport const ${name}: readonly OperationManifest[] = [${spreads.join(', ')}]\n`
  )
}

interface Export {
  readonly file: string
  readonly name: string
}

function indexSource(exports: readonly Export[], extension: string, types: boolean): string {
  const imports = exports.map(
    ({ file, name }) => `import { ${name} } from './${file}${extension}'\n`,
  )
  return (
    `${GENERATED_HEADER}\n${TYPE_IMPORT}${imports.join('')}` +
    `\nexport { ${exports.map(({ name }) => name).join(', ')} }\n` +
    (types ? `export type * from './types${extension}'\n` : '') +
    `\n/** Each generated operation, group after group. */\n` +
    `export const operations: readonly OperationManifest[] = [\n` +
    exports.map(({ name }) => `  ...${name},\n`).join('') +
    `]\n`
  )
}

/** Adds the module of one group. A group with more parts has a module for each part too. */
function addGroup(
  files: Map<string, string>,
  { file, name }: Export,
  parts: readonly Part[],
  extension: string,
): void {
  if (parts.length === 1) {
    files.set(`${file}.ts`, moduleSource(name, parts[0]!, extension))
    return
  }
  const partFiles = parts.map((_, index) => `${file}.${index + 1}`)
  parts.forEach((part, index) => {
    files.set(`${partFiles[index]}.ts`, moduleSource('part', part, extension))
  })
  files.set(`${file}.ts`, joinSource(name, partFiles, extension))
}

/**
 * Writes the manifest as TypeScript modules: one module for each group (the second part of
 * the action name), `index.ts`, and `defs.ts` when definitions are shared.
 * Returns file name -> source. It does not touch the disk.
 */
export function emitManifest(
  operations: readonly OperationManifest[],
  options: EmitManifestOptions = {},
): Map<string, string> {
  const extension = options.importExtension ?? '.js'
  const files = new Map<string, string>()
  const writer = new SourceWriter(operations, options)

  const usedFiles = new Set(['index', 'defs', 'types'])
  const usedExports = new Set<string>()
  const exports: Export[] = []
  for (const [group, list] of grouped(operations, options)) {
    const file = unique(fileName(group), usedFiles, '-')
    const name = unique(identifier(group), usedExports, '_')
    exports.push({ file, name })
    const parts = partsOf(list, writer, options.maxFileBytes ?? 1_048_576)
    addGroup(files, { file, name }, parts, extension)
  }

  if (writer.shared) files.set('defs.ts', defsSource(writer.registry))
  if (options.types) files.set('types.ts', emitTypes(operations))
  files.set('index.ts', indexSource(exports, extension, Boolean(options.types)))
  return files
}

function defsSource(registry: DefRegistry): string {
  const names = [...registry.byName.keys()].sort()
  const all = names.map(name => `  ${JSON.stringify(name)}: ${registry.byName.get(name)!.json},\n`)
  const deps: string[] = []
  for (const name of names) {
    const direct = [...directRefs(registry.byName.get(name)!.schema, new Set(), false)].sort()
    if (direct.length > 0) deps.push(`  ${JSON.stringify(name)}: ${JSON.stringify(direct)},\n`)
  }
  return `${GENERATED_HEADER}
import type { JsonSchema } from '@biscuit-ts/core'

/** Each shared definition, once. */
const all: Readonly<Record<string, JsonSchema>> = {
${all.join('')}}

/** The definitions that each definition points at. */
const deps: Readonly<Record<string, readonly string[]>> = {
${deps.join('')}}

/**
 * Returns the \`$defs\` of a schema: each named definition, and each one that those need.
 * So each schema stands alone, and the source holds each definition once.
 */
export function defs(...roots: string[]): Record<string, JsonSchema> {
  const names = new Set(roots)
  for (const name of names) for (const dep of deps[name] ?? []) names.add(dep)
  return Object.fromEntries([...names].sort().map(name => [name, all[name]!]))
}
`
}
