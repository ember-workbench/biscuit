// The OpenAPI document of the SDK, and the report of the extraction.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createGenerator } from 'ts-json-schema-generator'
import { operationIds, readEndpoints, type Endpoint } from './endpoints.ts'
import { operationOf, type ReportEntry } from './operation.ts'
import { isDict, isString, REF, Schemas, type Dict } from './schemas.ts'

function schemasOf(folder: string): Schemas {
  const generator = createGenerator({
    path: join(folder, 'api-endpoints', '*.ts'),
    tsconfig: join(folder, 'tsconfig.json'),
    expose: 'export',
    jsDoc: 'extended',
    topRef: false,
    additionalProperties: false,
    skipTypeCheck: true,
    sortProps: true,
    strictTuples: false,
    encodeRefs: true,
    discriminatorType: 'json-schema',
    functions: 'hide',
  })
  return new Schemas(generator)
}

interface Operations {
  readonly paths: Record<string, Dict>
  readonly entries: ReportEntry[]
  /** The endpoints with the method and the path of another one. */
  readonly variantsOfOne: Dict[]
}

/** One operation for each method and path. */
function readOperations(endpoints: readonly Endpoint[], schemas: Schemas): Operations {
  const ids = operationIds(endpoints)
  const paths: Record<string, Dict> = {}
  const entries: ReportEntry[] = []
  const variantsOfOne: Dict[] = []
  for (const endpoint of endpoints) {
    const { name, module, method, path, headers } = endpoint
    const item = (paths[path] ??= {})
    if (isDict(item[method.toLowerCase()])) {
      // Two SDK endpoints with one method and path: the second is a variant of the first
      // (a streaming response). An OpenAPI document holds one operation for each method and path.
      variantsOfOne.push({
        endpoint: name,
        module,
        operation: `${method} ${path}`,
        headers,
        note: 'The same method and path as another endpoint. Not a separate operation.',
      })
      continue
    }
    const { operation, entry } = operationOf(endpoint, ids.get(endpoint)!, schemas)
    item[method.toLowerCase()] = operation
    entries.push(entry)
  }
  return { paths, entries, variantsOfOne }
}

/** Definition names go into `$ref` paths and TypeScript names: keep them plain. */
function plainNames(names: readonly string[]): Map<string, string> {
  const rename = new Map<string, string>()
  const taken = new Set<string>()
  for (const name of [...names].sort()) {
    let plain = name.replaceAll(/[^A-Za-z0-9_]+/g, '_').replaceAll(/^_+|_+$/g, '') || 'Type'
    while (taken.has(plain)) plain += '_'
    taken.add(plain)
    rename.set(name, plain)
  }
  return rename
}

/** Points each `$ref` at `components.schemas`. */
function withComponentRefs(value: unknown, rename: ReadonlyMap<string, string>): unknown {
  if (Array.isArray(value)) return value.map(item => withComponentRefs(item, rename))
  if (!isDict(value)) return value
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [
      key,
      key === '$ref' && isString(inner)
        ? componentRef(inner, rename)
        : withComponentRefs(inner, rename),
    ]),
  )
}

function componentRef(ref: string, rename: ReadonlyMap<string, string>): string {
  if (!ref.startsWith(REF)) return ref
  const name = decodeURIComponent(ref.slice(REF.length))
  return `#/components/schemas/${rename.get(name) ?? name}`
}

/** The API version and the base URL of the SDK. */
function sdkConstants(sdkRoot: string): { version: string; baseUrl: string } {
  const clientText = readFileSync(join(sdkRoot, 'Client.ts'), 'utf8')
  const version = /static readonly defaultNotionVersion = "([^"]+)"/.exec(clientText)?.[1]
  if (!version) throw new Error('Client.ts: no defaultNotionVersion')
  const baseUrl = /DEFAULT_BASE_URL = "([^"]+)"/.exec(
    readFileSync(join(sdkRoot, 'constants.ts'), 'utf8'),
  )?.[1]
  if (!baseUrl) throw new Error('constants.ts: no DEFAULT_BASE_URL')

  return { version, baseUrl }
}

interface Facts {
  readonly version: string
  readonly baseUrl: string
}

function documentOf({ version, baseUrl }: Facts, paths: unknown, components: Dict): Dict {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Notion API (extracted from @notionhq/client)',
      version,
      description:
        'Written by packages/notion/scripts/extract.ts from the TypeScript of the official ' +
        'Notion SDK. Do not edit. `info.version` is the default Notion-Version of the SDK.',
    },
    servers: [{ url: `${baseUrl}/v1` }],
    paths: paths,
    components: {
      schemas: components,
      securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
    },
  }
}

function reportOf(
  { version, baseUrl }: Facts,
  { entries, variantsOfOne }: Operations,
  endpoints: number,
  sharedSchemas: number,
) {
  return {
    source: '@notionhq/client api-endpoints/*.ts (makenotion/notion-sdk-js)',
    notionVersion: version,
    baseUrl: `${baseUrl}/v1`,
    endpoints,
    operations: entries.length,
    inputExtracted: entries.filter(entry => entry.input === 'extracted').length,
    inputPermissive: entries
      .filter(entry => entry.input === 'permissive')
      .map(entry => entry.endpoint),
    outputExtracted: entries.filter(entry => entry.output === 'extracted').length,
    flattenedUnions: entries.filter(entry => entry.variants > 1).map(entry => entry.endpoint),
    sharedSchemas,
    variantsOfOneOperation: variantsOfOne,
    entries,
  }
}

export type Report = ReturnType<typeof reportOf>

/** Reads the copy of the SDK in `folder`, and the constants of the SDK in `sdkRoot`. */
export function build(
  sdkRoot: string,
  folder: string,
  files: readonly string[],
): { document: Dict; report: Report } {
  const endpoints = readEndpoints(folder, files)
  const schemas = schemasOf(folder)
  const operations = readOperations(endpoints, schemas)
  const rename = plainNames(Object.keys(schemas.definitions))
  const components: Dict = {}
  for (const [name, plain] of [...rename].sort((a, b) => a[1].localeCompare(b[1]))) {
    components[plain] = withComponentRefs(schemas.definitions[name], rename)
  }
  const facts = sdkConstants(sdkRoot)
  const paths = withComponentRefs(operations.paths, rename)
  return {
    document: documentOf(facts, paths, components),
    report: reportOf(facts, operations, endpoints.length, Object.keys(components).length),
  }
}
