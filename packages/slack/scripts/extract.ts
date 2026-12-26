// Builds the Slack schema of the connector from the official SDK source.
//
//   node scripts/extract.ts            writes the files
//   node scripts/extract.ts --check    writes nothing, fails when a file on disk is stale
//
// Inputs (in $BISCUIT_SCHEMAS/slack, default /home/user/biscuit-schemas/slack):
//   node-slack-sdk-web-api/   @slack/web-api 8.7.0: methods.ts and the request/response types
//   slack_web_openapi_v2.json the last official OpenAPI file (2020): scopes and HTTP verbs
// Outputs:
//   schema/.generated/web-api.openapi.json  one POST operation for each SDK method
//   data/methods.json                       the audit table: access, risk, scopes, schema source
//   src/.generated/skipped.ts               the methods with no action, and why
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as prettier from 'prettier'
import { documentOf, skippedText, tableOf } from './lib/document.ts'
import { readMethod, type MethodRow, type SwaggerOperation } from './lib/operation.ts'
import { Sdk } from './lib/sdk.ts'

export type { MethodRow }

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const schemas = resolve(process.env['BISCUIT_SCHEMAS'] ?? '/home/user/biscuit-schemas', 'slack')
const sdkDir = join(schemas, 'node-slack-sdk-web-api')
const swaggerPath = join(schemas, 'slack_web_openapi_v2.json')
const openapiOut = join(packageDir, 'schema/.generated/web-api.openapi.json')
const tableOut = join(packageDir, 'data/methods.json')
const skippedOut = join(packageDir, 'src/.generated/skipped.ts')

export const SDK_VERSION = '8.7.0'

/** The scopes of an operation. `none` is how the file marks a method that needs no scope. */
function scopesOf(security: readonly Record<string, string[]>[]): string[] {
  const scopes = new Set(security.flatMap(entry => Object.values(entry).flat()))
  return [...scopes].filter(scope => scope !== 'none')
}

function readSwagger(): Map<string, SwaggerOperation> {
  const document = JSON.parse(readFileSync(swaggerPath, 'utf8')) as {
    paths: Record<string, Record<string, { security?: Record<string, string[]>[] }>>
  }
  const out = new Map<string, SwaggerOperation>()
  for (const [path, item] of Object.entries(document.paths)) {
    for (const verb of ['get', 'post'] as const) {
      const operation = item[verb]
      if (!operation) continue
      out.set(path.slice(1), {
        verb: verb === 'get' ? 'GET' : 'POST',
        scopes: scopesOf(operation.security ?? []),
      })
    }
  }
  return out
}

export interface Extracted {
  openapi: string
  table: string
  skipped: string
  rows: MethodRow[]
}

/** Fails when the method table of the SDK and the list next to it are not the same. */
function checkNames(found: readonly string[]): void {
  const listed = readFileSync(join(sdkDir, 'method-list.txt'), 'utf8').trim().split('\n').sort()
  if (JSON.stringify(listed) === JSON.stringify(found)) return
  const missing = listed.filter(name => !found.includes(name))
  const extra = found.filter(name => !listed.includes(name))
  throw new Error(
    `methods.ts and method-list.txt differ. Missing: ${missing.join(', ')}. Extra: ${extra.join(', ')}.`,
  )
}

export async function extract(): Promise<Extracted> {
  const sdk = new Sdk(sdkDir, packageDir)
  const swagger = readSwagger()
  // `files.uploadV2` is a helper of the SDK that makes three HTTP calls. It is not a Slack
  // method and not in the 324. `src/upload.ts` has a hand-written action for it.
  const methods = sdk
    .methods()
    .filter(item => !item.composite)
    .sort((a, b) => (a.method < b.method ? -1 : a.method > b.method ? 1 : 0))
  checkNames(methods.map(item => item.method))

  const read = methods.map(item => readMethod(sdk, item, swagger.get(item.method)))
  const rows = read.map(item => item.row)
  const document = documentOf(SDK_VERSION, read, sdk.closure(read.map(item => item.operation)))
  const options = (await prettier.resolveConfig(tableOut)) ?? {}
  const table = await prettier.format(JSON.stringify(tableOf(SDK_VERSION, rows)), {
    ...options,
    parser: 'json',
  })
  return {
    openapi: `${JSON.stringify(document, null, 1)}\n`,
    table,
    skipped: skippedText(rows),
    rows,
  }
}

function summary(rows: readonly MethodRow[]): string {
  const count = (test: (row: MethodRow) => boolean): number => rows.filter(test).length
  const risks = ['read', 'write', 'public', 'destructive'].map(
    risk => `${risk} ${count(row => row.status !== 'skipped' && row.risk === risk)}`,
  )
  return [
    `${rows.length} methods`,
    `input schema: ${count(row => row.inputSchema === 'extracted')} extracted, ` +
      `${count(row => row.inputSchema === 'fallback')} fallback`,
    `output schema: ${count(row => row.outputSchema === 'extracted')} extracted`,
    `skipped ${count(row => row.status === 'skipped')}`,
    `risk of the actions: ${risks.join(', ')}`,
  ].join('\n')
}

async function main(): Promise<void> {
  const check = process.argv.includes('--check')
  const result = await extract()
  const files: [string, string][] = [
    [openapiOut, result.openapi],
    [tableOut, result.table],
    [skippedOut, result.skipped],
  ]
  const stale = files.filter(
    ([path, text]) => !existsSync(path) || readFileSync(path, 'utf8') !== text,
  )
  if (check) {
    for (const [path] of stale) console.error(`stale: ${path}`)
    if (stale.length > 0) process.exitCode = 1
    else console.log('The extracted Slack schema is current.')
    return
  }
  for (const [path, text] of stale) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  console.log(summary(result.rows))
  console.log(`${stale.length} file(s) written`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
