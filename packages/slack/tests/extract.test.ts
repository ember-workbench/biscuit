// The extraction of the schema, from a small SDK that is hand-made. The real SDK is not in the
// repository: `node scripts/extract.ts --check` compares with it on the computer of a developer.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { classify } from '../scripts/lib/classify.ts'
import type { Extracted } from '../scripts/extract.ts'

const METHODS = `
class Methods {
  readonly admin = {
    apps: {
      /** @description Clear an app. It is gone. */
      clear: bindApiCall<AppsClearArguments, PlainResponse>(this, 'admin.apps.clear'),
    },
  }
  readonly chat = {
    /**
     * @description Send a message
     * to a channel.
     * @see {@link https://docs.test/chat.post chat.post API reference}.
     * @deprecated Use the other one.
     */
    post: bindApiCall<PostArguments, PostResponse>(this, 'chat.post'),
    list: bindApiCallWithOptionalArgument<ListArguments, ListResponse>(this, 'chat.list'),
    /** Any text with {@link https://docs.test/x the label}. */
    unnamed: bindApiCall<GoneArguments, GoneResponse>(this),
  }
  readonly files = {
    find: bindApiCall<FindArguments, PlainResponse>(this, 'files.find'),
    text: bindApiCall<TextArguments, FunctionResponse>(this, 'files.text'),
    never: bindApiCall<NoArguments, PlainResponse>(this, 'files.never'),
    send: bindApiCall<SendArguments | FindArguments, PlainResponse>(this, 'files.send'),
    sendBinary: bindApiCall<SendArguments, PlainResponse>(this, 'files.sendBinary'),
    uploadV2: bindFilesUploadV2<SendArguments, PlainResponse>(this),
  }
  readonly other = somethingElse<A, B>(this, 'x')
}
`
const NAMES = ['admin.apps.clear', 'chat.list', 'chat.post', 'chat.unnamed']
const FILES = ['files.find', 'files.never', 'files.send', 'files.sendBinary', 'files.text']

const REQUESTS = `
type Base = { token?: string; /** The channel. */ channel: string }
type Brand = string & { __brand?: 'x' }
interface Block { type: 'section' | 'divider'; children?: Block[]; map?: Record<string, number> }
export type PostArguments = Base & (
  | { /** The text. */ text: string; blocks?: Block[] }
  | { blocks: Block[]; text?: string; gone?: undefined }
) & {
  brand?: Brand; flag?: boolean; one?: 1; level?: 1 | 2 | number; mixed?: 'a' | 1; both: 'a' | string
  pair?: [string, number?]; many?: [string, ...number[]]; nothing?: null; big?: bigint
  anything?: any; union?: string | any; shape?: object; key?: keyof Base; from?: () => void
  /** @deprecated Old. */ old?: \`a-\${string}\`; list?: string[]; never?: never; sym?: symbol
}
export interface ListArguments { cursor?: string; limit?: number }
export type FindArguments = { page?: number; count?: number }
export type TextArguments = string
export type NoArguments = undefined
export interface SendArguments { file: Buffer; name?: string }
export interface AppsClearArguments { app_id: string }
`
const RESPONSES = `
export type PostResponse = WebAPICallResult & { message?: Item; run?: () => void; same?: Second.Item }
export interface Item { ts?: string; reply?: Item; data?: { [key: string]: Item } }
namespace Second { export interface Item { x: Date } }
export type ListResponse = { next_cursor?: string }
export type PlainResponse = WebAPICallResult
export type FunctionResponse = () => void
import type { WebAPICallResult } from '../../WebClient'
`
const SWAGGER = {
  paths: {
    '/chat.post': { post: { security: [{ slackAuth: ['chat:write', 'none'] }] } },
    '/chat.list': { get: {} },
  },
}

const root = mkdtempSync(join(tmpdir(), 'biscuit-slack-test-'))
const sdk = join(root, 'slack', 'node-slack-sdk-web-api')
const write = (path: string, text: string): void => writeFileSync(join(sdk, path), text)

interface Operation {
  readonly requestBody: { content: Record<string, { schema: Record<string, unknown> }> }
  readonly responses: Record<string, unknown>
}

describe('the extraction of a small SDK', () => {
  let extract: () => Promise<Extracted>
  let result: Extracted
  let document: {
    paths: Record<string, { post: Operation }>
    components: { schemas: Record<string, unknown> }
  }
  const operation = (method: string) => document.paths[`/${method}`]?.post
  const input = (method: string) =>
    operation(method)?.requestBody.content['application/x-www-form-urlencoded']?.schema
  const row = (method: string) => result.rows.find(item => item.method === method)

  beforeAll(async () => {
    vi.stubEnv('BISCUIT_SCHEMAS', root)
    for (const kind of ['request', 'response'])
      mkdirSync(join(sdk, 'types', kind), { recursive: true })
    write('methods.ts', METHODS)
    write('method-list.txt', `${[...FILES, ...NAMES].join('\n')}\n`)
    write('types/request/index.ts', REQUESTS)
    write('types/response/index.ts', "export * from './items'\n")
    write('types/response/items.ts', RESPONSES)
    writeFileSync(join(root, 'slack', 'slack_web_openapi_v2.json'), JSON.stringify(SWAGGER))
    ;({ extract } = await import('../scripts/extract.ts'))
    result = await extract()
    document = JSON.parse(result.openapi) as typeof document
  }, 60_000)
  afterAll(() => {
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })

  it('makes one flat object of a union of arguments', () => {
    const text = { type: 'string' }
    expect(input('chat.post')).toEqual({
      type: 'object',
      properties: {
        anything: {},
        big: { type: 'integer' },
        blocks: { type: 'array', items: { $ref: '#/components/schemas/Block' } },
        both: text,
        brand: { $ref: '#/components/schemas/Brand' },
        channel: text,
        flag: { type: 'boolean' },
        key: { type: 'string', enum: ['token', 'channel'] },
        level: { type: 'number' },
        list: { type: 'array', items: text },
        many: { type: 'array', items: { anyOf: [text, { type: 'number' }] }, minItems: 1 },
        mixed: { enum: [1, 'a'] },
        nothing: { type: 'null' },
        old: { type: 'string', deprecated: true },
        one: { type: 'number', const: 1 },
        pair: {
          type: 'array',
          items: { anyOf: [text, { type: 'number' }] },
          minItems: 1,
          maxItems: 2,
        },
        shape: { type: 'object' },
        text,
        union: {},
      },
      // A key is required only when each shape requires it.
      required: ['both', 'channel'],
    })
    expect(row('chat.post')?.inputDroppedKeys).toEqual(['from', 'sym'])
  })

  it('writes the texts, the link and the scopes of a method', () => {
    expect(operation('chat.post')).toMatchObject({
      summary: 'Send a message to a channel',
      description: 'Send a message to a channel. Slack method: `chat.post`.',
      externalDocs: { url: 'https://docs.test/chat.post' },
      deprecated: true,
      requestBody: { required: true },
      security: [{ slackAuth: ['chat:write'] }],
      'x-biscuit': { status: 'action', risk: 'write', scopeSource: 'swagger' },
    })
    expect(operation('admin.apps.clear')).toMatchObject({
      summary: 'Clear an app',
      security: [{ slackAuth: ['admin.apps:write'] }],
      'x-biscuit': {
        risk: 'destructive',
        admin: true,
        identities: ['user'],
        scopeSource: 'rule',
      },
    })
    expect(operation('files.find')).not.toHaveProperty('security')
    expect(result.openapi).toContain('"chat:write": "chat:write"')
  })

  it('finds the pagination in the input and in the answer', () => {
    expect(operation('chat.list')).toMatchObject({
      requestBody: { required: false },
      'x-biscuit': {
        pagination: { style: 'cursor', cursorParam: 'cursor', nextPath: 'next_cursor' },
      },
    })
    expect(operation('files.find')).toMatchObject({
      'x-biscuit': { pagination: { style: 'page', pageParam: 'page', sizeParam: 'count' } },
    })
    expect(row('chat.list')).toMatchObject({ pagination: 'cursor', access: 'read' })
  })

  it('accepts any input for a type that it cannot read, and says why', () => {
    const reasons = Object.fromEntries(
      result.rows
        .filter(item => item.inputSchema === 'fallback')
        .map(item => [item.method, item.inputFallbackReason]),
    )
    expect(reasons).toEqual({
      'chat.unnamed': 'the type GoneArguments is not exported',
      'files.never': 'arguments are not an object: undefined',
      'files.text': 'arguments are not an object: string',
    })
    expect(input('files.text')).toEqual({
      type: 'object',
      additionalProperties: true,
      description: expect.stringContaining('(arguments are not an object: string)') as unknown,
    })
    expect(row('files.text')).toMatchObject({
      outputSchema: 'none',
      outputMissingReason: 'a function is not JSON',
    })
    expect(row('chat.unnamed')?.outputMissingReason).toBe('the type GoneResponse is not exported')
  })

  it('skips a method that needs a binary key', () => {
    expect(row('files.sendBinary')).toMatchObject({
      status: 'skipped',
      skipReason: expect.stringContaining('the key `file` is a Buffer') as unknown,
      inputDroppedKeys: ['file'],
    })
    // One of the two shapes has no `file`, so the action can make the call.
    expect(row('files.send')).toMatchObject({ status: 'action', inputDroppedKeys: ['file'] })
    expect(result.skipped).toContain('"POST /files.sendBinary": "Needs a binary')
    expect(row('files.uploadV2')).toBeUndefined()
  })

  it('writes one shared schema for each named type', () => {
    const item = { $ref: '#/components/schemas/itemsItem' }
    const { schemas } = document.components
    expect(Object.keys(schemas)).toEqual([
      'Block',
      'Brand',
      'itemsItem',
      'itemsItem2',
      'itemsListResponse',
      'itemsPostResponse',
      'WebAPICallResult',
    ])
    expect(schemas['itemsItem']).toEqual({
      type: 'object',
      properties: {
        ts: { type: 'string' },
        reply: item,
        data: { type: 'object', additionalProperties: item },
      },
    })
    // In an answer, a type that JSON cannot hold accepts any value.
    expect(schemas['itemsItem2']).toEqual({
      type: 'object',
      properties: { x: {} },
      required: ['x'],
    })
    expect(schemas['itemsPostResponse']).toMatchObject({ properties: { run: {} } })
  })

  it('stops when the list of the methods is another one', async () => {
    write('method-list.txt', 'chat.post\nchat.gone\n')
    await expect(extract()).rejects.toThrow(
      'Missing: chat.gone. Extra: admin.apps.clear, chat.list',
    )
  })
})

describe('the risk of a method', () => {
  it('takes the review, then the verb, then the name', () => {
    expect(classify('api.test', undefined)).toMatchObject({ risk: 'read', riskSource: 'review' })
    expect(classify('chat.delete', 'POST')).toMatchObject({
      accessSource: 'swagger',
      risk: 'destructive',
      riskSource: 'review',
    })
    expect(classify('admin.x.set', undefined)).toMatchObject({ riskSource: 'rule:admin-write' })
    expect(classify('pins.add', undefined)).toMatchObject({ riskSource: 'rule:public-list' })
    expect(classify('team.info', undefined)).toMatchObject({ riskSource: 'access:rule' })
  })
})
