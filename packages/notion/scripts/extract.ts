// Reads the official Notion SDK (`@notionhq/client`, TypeScript) and writes an OpenAPI 3.1
// document for `@biscuit-ts/codegen`. Notion publishes no complete OpenAPI file, so the SDK's
// generated endpoint modules are the best machine-readable source.
//
//   node scripts/extract.ts            writes schema/.generated/notion-sdk.openapi.json and the report
//   node scripts/extract.ts --check    writes nothing; fails when the files on disk are stale
//
// The SDK folder is `$BISCUIT_SCHEMAS/notion/notion-sdk-js` (default /home/user/biscuit-schemas).
//
// What comes from where:
// - method, path and the place of each key (path, query, body, form data): the endpoint const.
// - the schema of each key: the exported `<Endpoint>Parameters` type, through the type checker
//   (`ts-json-schema-generator`). Named SDK types become shared `components.schemas` entries.
// - the output schema: the exported `<Endpoint>Response` type.
// - the summary: the JSDoc comment of the endpoint const.
//
// A request type that is a union of objects is flattened to one object, because a Biscuit
// action input is one flat object. Each key takes the union of its schemas over the variants.
// A key is required when each variant requires it. An `anyOf` of `required` lists keeps the
// keys that each variant needs. The flat schema accepts a mix of keys of two variants, which
// the TypeScript union does not. The report counts these endpoints.
//
// An endpoint whose type cannot be converted gets a permissive schema (each key accepts any
// value) and an entry in the report. Nothing is invented.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { copySdk } from './lib/copy.ts'
import { build } from './lib/document.ts'

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = resolve(here, '..')
const schemasRoot = process.env['BISCUIT_SCHEMAS'] ?? '/home/user/biscuit-schemas'
const sdkRoot = join(schemasRoot, 'notion', 'notion-sdk-js')
const outFile = join(packageRoot, 'schema', '.generated', 'notion-sdk.openapi.json')
const reportFile = join(packageRoot, 'schema', '.generated', 'extraction-report.json')

type Output = readonly [path: string, text: string]

/** Compares the outputs with the files on disk. Returns the exit code. */
function check(outputs: readonly Output[]): number {
  const stale = outputs.filter(
    ([path, text]) => !existsSync(path) || readFileSync(path, 'utf8') !== text,
  )
  for (const [path] of stale) console.error(`stale: ${path}`)
  if (stale.length === 0) console.log('notion: the extracted schema is current')
  return stale.length > 0 ? 1 : 0
}

function main(): number {
  if (!existsSync(join(sdkRoot, 'api-endpoints'))) {
    console.error(`No Notion SDK at ${sdkRoot}. Set BISCUIT_SCHEMAS.`)
    return 2
  }
  const folder = mkdtempSync(join(tmpdir(), 'biscuit-notion-sdk-'))
  try {
    const files = copySdk(sdkRoot, folder)
    const { document, report } = build(sdkRoot, folder, files)
    const outputs: Output[] = [
      [outFile, `${JSON.stringify(document)}\n`],
      [reportFile, `${JSON.stringify(report, null, 2)}\n`],
    ]
    if (process.argv.includes('--check')) return check(outputs)
    mkdirSync(dirname(outFile), { recursive: true })
    for (const [path, text] of outputs) writeFileSync(path, text)
    console.log(
      `notion: ${report.endpoints} endpoints, ${report.operations} operations, ` +
        `${report.inputExtracted} extracted inputs, ${report.inputPermissive.length} permissive, ` +
        `${report.sharedSchemas} shared schemas, ${outputs[0]![1].length} bytes`,
    )
    return 0
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
}

process.exitCode = main()
