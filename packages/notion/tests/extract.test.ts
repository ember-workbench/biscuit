// The extraction of the schema, from a small SDK that is hand-made. The real SDK is not in the
// repository: `node scripts/extract.ts --check` compares with it on the computer of a developer.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { copySdk } from '../scripts/lib/copy.ts'
import { build } from '../scripts/lib/document.ts'

const PAGES = `
type Shared<T> = { /** Kept. */ kind: 'a' | 'b'; value: T }
export type CreatePageParameters = {
  // @internal The parent. */
  // cspell:ignore zz
  parent: string
  // The title.
  title?: string
  filter?: string[]
} & ({ a: 'x'; one: Shared<string> } | { a: 'y'; two: Shared<number> })
export type CreatePageResponse = { id: string }
/**
 * Create a
 * page.
 */
export const createPage = {
  method: 'post',
  pathParams: [],
  queryParams: ['filter'],
  bodyParams: ['parent', 'title', 'a', 'one', 'two', 'gone'],
  path: () => \`pages\`,
} as const
export type CreatePageStreamParameters = CreatePageParameters
export const createPageStream = {
  method: 'post',
  headers: { accept: 'text/event-stream' },
  path: () => 'pages',
}
export type GetPageParameters = { page_id: string; extra?: string }
export type GetPageResponse = Shared<string>
export const getPage = {
  method: 'get',
  pathParams: ['page_id'],
  path: (p: GetPageParameters) => \`pages/\${p.page_id}\`,
}
export const notAnEndpoint = { method: 'get' }
export const other = 1
`
const FILE_UPLOADS = `
export type SendFileUploadParameters = { id: string; file: string }
export const sendFileUpload = {
  method: 'post',
  pathParams: ['id'],
  formDataParams: ['file'],
  path: (p: SendFileUploadParameters) => \`file_uploads/\${p.id}/send\`,
}
export type ListParameters = string
export const list = {
  method: 'post',
  pathParams: ['id'],
  bodyParams: ['x'],
  path: (p: { id: string }) => \`file_uploads/\${p.id}\`,
}
export type UpdateParameters = { id: string; x: 1 } | { id: string; x: 2 }
export const update = {
  method: 'patch',
  pathParams: ['id'],
  path: (p: { id: string }) => \`file_uploads/\${p.id}\`,
}
`

describe('the extraction of a small SDK', () => {
  const root = mkdtempSync(join(tmpdir(), 'biscuit-notion-test-'))
  let result: ReturnType<typeof build>
  const operation = (path: string, method: string) => {
    const paths = result.document['paths'] as Record<string, Record<string, unknown>>
    return paths[path]?.[method]
  }
  const notes = () =>
    Object.fromEntries(result.report.entries.map(entry => [entry.endpoint, entry.notes]))

  beforeAll(() => {
    const sdk = join(root, 'sdk')
    mkdirSync(join(sdk, 'api-endpoints'), { recursive: true })
    writeFileSync(join(sdk, 'api-endpoints', 'pages.ts'), PAGES)
    writeFileSync(join(sdk, 'api-endpoints', 'file-uploads.ts'), FILE_UPLOADS)
    writeFileSync(
      join(sdk, 'Client.ts'),
      'class Client { static readonly defaultNotionVersion = "2026-01-01" }',
    )
    writeFileSync(join(sdk, 'constants.ts'), 'const DEFAULT_BASE_URL = "https://api.test"')
    result = build(sdk, root, copySdk(sdk, root))
  }, 60_000)
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it('flattens a union body, and keeps what each variant needs', () => {
    expect(operation('/pages', 'post')).toEqual({
      operationId: 'pages/create',
      tags: ['pages'],
      summary: 'Create a page',
      parameters: [
        {
          name: 'filter',
          in: 'query',
          required: false,
          schema: { type: 'array', items: { type: 'string' } },
        },
      ],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {
                parent: { type: 'string', description: expect.stringContaining('The parent.') },
                title: { type: 'string', description: 'The title.' },
                a: { type: 'string', enum: ['x', 'y'] },
                one: expect.objectContaining({ required: ['kind', 'value'] }),
                two: expect.objectContaining({ required: ['kind', 'value'] }),
              },
              additionalProperties: false,
              required: ['parent', 'a'],
              anyOf: [{ required: ['one'] }, { required: ['two'] }],
            },
          },
        },
      },
      responses: {
        '200': {
          description: 'OK',
          content: { 'application/json': { schema: expect.anything() } },
        },
      },
      'x-notion-sdk': { endpoint: 'createPage', module: 'pages' },
    })
  })

  it('keeps one operation for one method and path', () => {
    expect(result.report.variantsOfOneOperation).toEqual([
      {
        endpoint: 'createPageStream',
        module: 'pages',
        operation: 'POST /pages',
        headers: { accept: 'text/event-stream' },
        note: 'The same method and path as another endpoint. Not a separate operation.',
      },
    ])
    expect(result.report).toMatchObject({
      notionVersion: '2026-01-01',
      baseUrl: 'https://api.test/v1',
      endpoints: 6,
      operations: 5,
      inputPermissive: ['list'],
      flattenedUnions: ['update', 'createPage'],
    })
  })

  it('notes each difference between the type and the lists', () => {
    expect(notes()).toEqual({
      createPage: [
        'the key "gone" is in a list and not in the type',
        'flattened 2 variants of the request type',
      ],
      getPage: ['dropped "extra": in the type and in no parameter list'],
      sendFileUpload: [expect.stringContaining('output: ')],
      list: [
        expect.stringContaining('input: a request type that is not an object'),
        expect.stringContaining('output: '),
      ],
      update: [
        'the SDK lists no body keys: 1 keys of the type go in the body',
        'flattened 2 variants of the request type',
        expect.stringContaining('output: '),
      ],
    })
  })

  it('accepts any value for a type that it cannot convert', () => {
    expect(operation('/file_uploads/{id}', 'post')).toMatchObject({
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      requestBody: {
        content: {
          'application/json': {
            schema: {
              properties: { x: { description: expect.stringContaining('Any JSON value.') } },
              additionalProperties: true,
            },
          },
        },
      },
    })
  })

  it('sends form data as multipart', () => {
    expect(operation('/file_uploads/{id}/send', 'post')).toMatchObject({
      operationId: 'fileUploads/send',
      requestBody: { content: { 'multipart/form-data': { schema: { required: ['file'] } } } },
      'x-notion-sdk': { formDataParams: ['file'] },
    })
  })
})
