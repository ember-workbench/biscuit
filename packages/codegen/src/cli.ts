import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { extname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { OperationManifest } from '@biscuit-ts/core'
import is from '@sindresorhus/is'
import { emitManifest, type EmitManifestOptions } from './emit-manifest.js'
import { readGraphql, type GraphqlOptions } from './graphql.js'
import { GENERATED_HEADER } from './header.js'
import { readOpenApi, type OpenApiOptions } from './openapi.js'
import { parseDocument } from './schema.js'

/** The config of `biscuit-codegen`: one connector. A config file can hold a list of them. */
export interface CodegenConfig {
  /** The connector id, for example `github`. */
  readonly connector: string
  /** The schema file. The path starts at the folder of the config file. */
  readonly source: { readonly path: string; readonly kind?: 'openapi' | 'graphql' }
  /** The folder for the generated files. */
  readonly out: string
  /** Options of `readOpenApi`. `connector` and `file` come from this config. */
  readonly openapi?: Omit<OpenApiOptions, 'connector' | 'file'>
  /** Options of `readGraphql`. `connector` comes from this config. */
  readonly graphql?: Omit<GraphqlOptions, 'connector'>
  /** Options of `emitManifest`. `types` is `true` by default here. */
  readonly emit?: EmitManifestOptions
}

/** Gives the config its type in a `biscuit.codegen.ts` file. */
export function defineConfig<T extends CodegenConfig | readonly CodegenConfig[]>(config: T): T {
  return config
}

export interface Generated {
  readonly operations: OperationManifest[]
  /** File name -> source, for the `out` folder. */
  readonly files: Map<string, string>
  readonly warnings: string[]
}

/** Reads the schema of one config and returns the files. It does not write them. */
export function generate(config: CodegenConfig, cwd = process.cwd()): Generated {
  const path = resolve(cwd, config.source.path)
  const text = readFileSync(path, 'utf8')
  const kind = config.source.kind ?? (/\.(graphqls?|gql)$/i.test(path) ? 'graphql' : 'openapi')
  const warnings: string[] = []
  const warn = (message: string): void => void warnings.push(message)
  const operations: OperationManifest[] =
    kind === 'graphql'
      ? readGraphql(text, { warn, ...config.graphql, connector: config.connector })
      : readOpenApi(parseDocument(text), {
          warn,
          ...config.openapi,
          connector: config.connector,
          file: path,
        })
  const files = emitManifest(operations, { types: true, ...config.emit })
  return { operations, files, warnings }
}

/** The files in `out` that differ from `files`: changed, missing, or generated and now gone. */
export function staleFiles(out: string, files: ReadonlyMap<string, string>): string[] {
  const stale: string[] = []
  for (const [name, source] of files) {
    const path = join(out, name)
    if (!existsSync(path) || readFileSync(path, 'utf8') !== source) stale.push(name)
  }
  return [...stale, ...orphans(out, files)].sort()
}

/** Generated files in `out` that the current output does not have. */
function orphans(out: string, files: ReadonlyMap<string, string>): string[] {
  if (!existsSync(out)) return []
  return readdirSync(out).filter(name => {
    if (files.has(name) || extname(name) !== '.ts') return false
    return readFileSync(join(out, name), 'utf8').startsWith(GENERATED_HEADER)
  })
}

/** Writes the files. Removes a generated file that the output does not have any more. */
export function writeFiles(out: string, files: ReadonlyMap<string, string>): string[] {
  mkdirSync(out, { recursive: true })
  const changed = staleFiles(out, files)
  for (const name of orphans(out, files)) rmSync(join(out, name))
  for (const name of changed) {
    const source = files.get(name)
    if (source !== undefined) writeFileSync(join(out, name), source)
  }
  return changed
}

const CONFIG_NAMES = ['ts', 'mts', 'mjs', 'js', 'json'].map(ext => `biscuit.codegen.${ext}`)

function isConfig(config: Partial<CodegenConfig> | undefined): boolean {
  return is.string(config?.connector) && is.string(config.source?.path) && is.string(config.out)
}

async function loadConfig(path: string): Promise<CodegenConfig[]> {
  let value: unknown
  if (extname(path) === '.json') value = JSON.parse(readFileSync(path, 'utf8'))
  else {
    const module = (await import(pathToFileURL(path).href)) as { default?: unknown }
    value = module.default
  }
  const list = is.array(value) ? value : [value]
  for (const item of list) {
    if (!isConfig(item as Partial<CodegenConfig> | undefined)) {
      throw new Error(`${path}: each config needs "connector", "source.path" and "out".`)
    }
  }
  return list as CodegenConfig[]
}

export interface CliIo {
  readonly cwd?: string
  readonly log?: (line: string) => void
  readonly error?: (line: string) => void
}

const USAGE = `Usage: biscuit-codegen [--config <file>] [--check]

Reads biscuit.codegen.{ts,mjs,json} and writes the generated actions of each connector.
  --config <file>  The config file. Default: biscuit.codegen.* in the current folder.
  --check          Write nothing. Fail when the files on disk are stale.`

interface Args {
  readonly check: boolean
  readonly config: string | undefined
}

/** Reads the arguments. Returns a text for `--help` or for the error when there is nothing to run. */
function readArgs(argv: readonly string[]): Args | { readonly help: string } | { bad: string } {
  let check = false
  let config: string | undefined
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    if (arg === '--check') check = true
    else if (CONFIG_FLAGS.has(arg)) config = argv[++index] ?? ''
    else if (arg.startsWith('--config=')) config = arg.slice('--config='.length)
    else if (HELP_FLAGS.has(arg)) return { help: USAGE }
    else return { bad: `Unknown argument: ${arg}\n${USAGE}` }
  }
  return config === '' ? { bad: `--config needs a file.\n${USAGE}` } : { check, config }
}

const CONFIG_FLAGS = new Set(['--config', '-c'])
const HELP_FLAGS = new Set(['--help', '-h'])

/** The path of the config file that the caller names, or of the default one in `cwd`. */
function findConfig(cwd: string, name: string | undefined): { path: string } | { bad: string } {
  if (name === undefined) {
    const path = CONFIG_NAMES.map(file => join(cwd, file)).find(file => existsSync(file))
    return path ? { path } : { bad: `No biscuit.codegen.* file in ${cwd}.` }
  }
  const path = resolve(cwd, name)
  return existsSync(path) ? { path } : { bad: `No config file at ${path}.` }
}

interface Run {
  readonly check: boolean
  readonly log: (line: string) => void
  readonly error: (line: string) => void
}

/** Generates one connector: writes the files, or checks them. Returns the count of stale files. */
function runConfig(config: CodegenConfig, base: string, { check, log, error }: Run): number {
  const { operations, files, warnings } = generate(config, base)
  const out = resolve(base, config.out)
  for (const warning of warnings) error(`warning: ${config.connector}: ${warning}`)
  const count = `${config.connector}: ${operations.length} operations`
  if (!check) {
    const changed = writeFiles(out, files)
    log(`${count}, ${files.size} files, ${changed.length} changed (${config.out})`)
    return 0
  }
  const names = staleFiles(out, files)
  for (const name of names) error(`stale: ${join(config.out, name)}`)
  if (names.length === 0) log(`${count}, current`)
  return names.length
}

function withDefaults(io: CliIo): Required<CliIo> {
  return {
    cwd: io.cwd ?? process.cwd(),
    log: io.log ?? (line => console.log(line)),
    error: io.error ?? (line => console.error(line)),
  }
}

function messageOf(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught)
}

/** Runs the CLI. Returns the exit code. */
export async function runCli(argv: readonly string[], io: CliIo = {}): Promise<number> {
  const { cwd, log, error } = withDefaults(io)
  const args = readArgs(argv)
  if ('help' in args) {
    log(args.help)
    return 0
  }
  const found = 'bad' in args ? args : findConfig(cwd, args.config)
  if ('bad' in found) {
    error(found.bad)
    return 2
  }
  try {
    const { check } = args as Args
    return await runConfigs(found.path, { check, log, error })
  } catch (caught) {
    error(messageOf(caught))
    return 1
  }
}

/** Runs each config of the file. Returns the exit code. */
async function runConfigs(path: string, run: Run): Promise<number> {
  const configs = await loadConfig(path)
  const base = resolve(path, '..')
  let stale = 0
  for (const config of configs) stale += runConfig(config, base, run)
  if (stale === 0) return 0
  run.error(`${stale} generated file(s) are stale. Run biscuit-codegen.`)
  return 1
}
