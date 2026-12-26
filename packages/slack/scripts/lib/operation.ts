// One method of the SDK as a row of the audit table and as an OpenAPI operation.
import { adminScopeByRule, classify, SKIPPED, type Classified } from './classify.ts'
import type { SdkMethod } from './methods.ts'
import { Unsupported, type DroppedKey, type Schema, type Sdk } from './sdk.ts'

export interface SwaggerOperation {
  readonly verb: 'GET' | 'POST'
  readonly scopes: readonly string[]
}

export interface MethodRow {
  method: string
  /** `action`: a generated action. `skipped`: no action, with the reason. */
  status: 'action' | 'skipped'
  skipReason?: string
  admin: boolean
  inSwagger2020: boolean
  access: 'read' | 'write'
  accessSource: string
  risk: string
  riskSource: string
  note?: string
  scopes: string[]
  /** `swagger`: the 2020 file. `rule`: the admin naming pattern, unverified. `none`: unknown. */
  scopeSource: 'swagger' | 'rule' | 'none'
  identities?: ('user' | 'install')[]
  /** `extracted`: from the SDK types. `fallback`: a permissive schema, with the reason. */
  inputSchema: 'extracted' | 'fallback'
  inputFallbackReason?: string
  /** Keys of the SDK type that JSON cannot hold (a `Buffer`). The action does not take them. */
  inputDroppedKeys?: string[]
  outputMissingReason?: string
  outputSchema: 'extracted' | 'none'
  pagination?: 'cursor' | 'page'
}

export interface ReadMethod {
  readonly row: MethodRow
  readonly operation: Schema
}

/** Keys that are not part of the input: the token is the credential of the connection. */
const OMIT = new Set(['token'])
/** Methods that only a user token can call. From the Slack docs, unverified. */
const USER_ONLY = /^(admin\.|search\.)/

function firstSentence(text: string): string {
  const match = /^(.+?[.!?])(\s|$)/.exec(text)
  const sentence = (match?.[1] ?? text).replace(/[.!?]$/, '')
  return sentence.length > 90 ? `${sentence.slice(0, 87)}...` : sentence
}

interface Input {
  readonly schema: Schema
  readonly dropped: readonly DroppedKey[]
  /** Why the schema is a permissive one. */
  readonly fallback?: string
}

/** Runs a read of the SDK types. The result is a text when JSON cannot hold the type. */
function orReason<T>(read: () => T): T | string {
  try {
    return read()
  } catch (error) {
    if (!(error instanceof Unsupported)) throw error
    return error.message
  }
}

function readInput(sdk: Sdk, item: SdkMethod): Input {
  const types = sdk.argsTypesOf(item.argsType)
  const flat = types
    ? orReason(() => sdk.flatObject(types, OMIT))
    : `the type ${item.argsType} is not exported`
  if (typeof flat !== 'string') return flat
  const description =
    'The arguments of the method, as the Slack docs list them. The schema could not be ' +
    `read from the SDK types (${flat}).`
  return {
    schema: { type: 'object', additionalProperties: true, description },
    dropped: [],
    fallback: flat,
  }
}

/** The schema of the answer, or the reason why there is none. */
function readOutput(sdk: Sdk, item: SdkMethod): Schema | string {
  const type = sdk.responseTypeOf(item.responseType)
  if (!type) return `the type ${item.responseType} is not exported`
  sdk.lenient = true
  try {
    return orReason(() => sdk.schema(type, 0))
  } finally {
    sdk.lenient = false
  }
}

function skipReasonOf(method: string, dropped: readonly DroppedKey[]): string | undefined {
  // A required key that JSON cannot hold: the action cannot make the call at all.
  const binary = dropped.filter(entry => entry.required).map(entry => entry.key)
  if (SKIPPED[method] !== undefined) return SKIPPED[method]
  if (binary.length === 0) return undefined
  return `Needs a binary multipart upload: the key \`${binary.join('`, `')}\` is a Buffer or a Stream in the SDK.`
}

/** The pagination, from the keys of the input and of the answer. */
function paginationOf(sdk: Sdk, item: SdkMethod, input: Schema): Schema | undefined {
  const properties = (input['properties'] ?? {}) as Record<string, Schema>
  if ('page' in properties && 'count' in properties) {
    // `search.*` and `files.*` take both. The page style needs no start cursor.
    return { style: 'page', pageParam: 'page', sizeParam: 'count' }
  }
  if (!('cursor' in properties)) return undefined
  const type = sdk.responseTypeOf(item.responseType)
  const keys = type ? sdk.checker.getPropertiesOfType(type) : []
  const top = keys.some(key => key.name === 'next_cursor')
  return {
    style: 'cursor',
    cursorParam: 'cursor',
    nextPath: top ? 'next_cursor' : 'response_metadata.next_cursor',
  }
}

function scopesOf(
  method: string,
  access: Classified['access'],
  known: readonly string[],
): Pick<MethodRow, 'scopes' | 'scopeSource'> {
  if (known.length > 0) return { scopes: [...known], scopeSource: 'swagger' }
  const scope = adminScopeByRule(method, access)
  return scope ? { scopes: [scope], scopeSource: 'rule' } : { scopes: [], scopeSource: 'none' }
}

/** Reads one method of the SDK. The order of the calls gives the names of the shared schemas. */
export function readMethod(
  sdk: Sdk,
  item: SdkMethod,
  swagger: SwaggerOperation | undefined,
): ReadMethod {
  const { method } = item
  const kind = classify(method, swagger?.verb)
  const input = readInput(sdk, item)
  const output = readOutput(sdk, item)
  const pagination = paginationOf(sdk, item, input.schema)
  const skipReason = skipReasonOf(method, input.dropped)
  const row: MethodRow = {
    method,
    status: skipReason ? 'skipped' : 'action',
    ...(skipReason ? { skipReason } : {}),
    admin: method.startsWith('admin.'),
    inSwagger2020: Boolean(swagger),
    ...kindRow(kind),
    ...scopesOf(method, kind.access, swagger?.scopes ?? []),
    ...(USER_ONLY.test(method) ? { identities: ['user'] } : {}),
    ...inputRow(input),
    ...(typeof output === 'string'
      ? { outputSchema: 'none', outputMissingReason: output }
      : { outputSchema: 'extracted' }),
    ...(pagination ? { pagination: pagination['style'] as 'cursor' | 'page' } : {}),
  }
  return { row, operation: operationOf(item, row, { input: input.schema, output, pagination }) }
}

function kindRow(kind: Classified): Omit<Classified, 'note'> & { note?: string } {
  const { access, accessSource, risk, riskSource, note } = kind
  return { access, accessSource, risk, riskSource, ...(note ? { note } : {}) }
}

function inputRow({
  dropped,
  fallback,
}: Input): Pick<MethodRow, 'inputSchema' | 'inputFallbackReason' | 'inputDroppedKeys'> {
  return {
    inputSchema: fallback ? 'fallback' : 'extracted',
    ...(fallback ? { inputFallbackReason: fallback } : {}),
    ...(dropped.length > 0 ? { inputDroppedKeys: dropped.map(entry => entry.key) } : {}),
  }
}

interface Shapes {
  readonly input: Schema
  readonly output: Schema | string
  readonly pagination: Schema | undefined
}

function operationOf(item: SdkMethod, row: MethodRow, shapes: Shapes): Schema {
  const { method } = item
  const { input, output, pagination } = shapes
  const description = item.description ?? `Calls the Slack method ${method}.`
  return {
    operationId: method,
    tags: [method.split('.')[0]],
    summary: firstSentence(description),
    description: `${description} Slack method: \`${method}\`.`,
    ...(item.docs ? { externalDocs: { url: item.docs } } : {}),
    ...(item.deprecated ? { deprecated: true } : {}),
    requestBody: {
      required: !item.optionalArgs,
      content: { 'application/x-www-form-urlencoded': { schema: input } },
    },
    responses: {
      '200': {
        description: 'Slack answers 200 also for a failure: then `ok` is `false`.',
        ...(typeof output === 'string'
          ? {}
          : { content: { 'application/json': { schema: output } } }),
      },
    },
    ...(row.scopes.length > 0 ? { security: [{ slackAuth: row.scopes }] } : {}),
    'x-biscuit': extensionOf(row, pagination),
  }
}

function extensionOf(row: MethodRow, pagination: Schema | undefined): Schema {
  return {
    status: row.status,
    ...(row.skipReason ? { skipReason: row.skipReason } : {}),
    risk: row.risk,
    admin: row.admin,
    ...(row.identities ? { identities: row.identities } : {}),
    ...(pagination ? { pagination } : {}),
    inputSchema: row.inputSchema,
    scopeSource: row.scopeSource,
  }
}
