import { isArray, isNullOrUndefined, isPlainObject, isString } from '@sindresorhus/is'
import { BiscuitError } from './errors.js'
import { getPath } from './util.js'
import type {
  Action,
  ActionContext,
  ActionMeta,
  GraphqlOperation,
  HttpRequest,
  OperationManifest,
  Pagination,
  RestOperation,
} from './types.js'

export interface GraphqlActionOptions {
  /** The GraphQL URL, absolute or relative to the base URL of the connector. Default `graphql`. */
  readonly endpoint?: string
}

function inputObject(name: string, input: unknown): Record<string, unknown> {
  if (isNullOrUndefined(input)) return {}
  if (!isPlainObject(input)) {
    throw new BiscuitError('INVALID_INPUT', `${name}: the input must be an object.`, {
      details: { errors: [{ path: '', message: 'must be an object' }] },
    })
  }
  return input
}

function pathValue(op: RestOperation, key: string, value: unknown): string {
  const text = isNullOrUndefined(value) ? '' : String(value)
  // `.` and `..` survive encoding and would move the request to another path.
  if (text === '' || text === '.' || text === '..') {
    throw new BiscuitError(
      'INVALID_INPUT',
      `${op.name}: the path value "${key}" is missing or invalid.`,
      {
        details: { errors: [{ path: `/${key}`, message: 'missing or invalid path value' }] },
      },
    )
  }
  return encodeURIComponent(text)
}

function toFormData(op: RestOperation, body: unknown): FormData {
  if (!isPlainObject(body)) {
    throw new BiscuitError('INVALID_INPUT', `${op.name}: a multipart body must be an object.`)
  }
  const form = new FormData()
  const append = (key: string, value: unknown): void => {
    if (isNullOrUndefined(value)) return
    if (value instanceof Blob) form.append(key, value)
    else if (isString(value)) form.append(key, value)
    else if (isPlainObject(value) || isArray(value)) form.append(key, JSON.stringify(value))
    else form.append(key, String(value))
  }
  for (const [key, value] of Object.entries(body)) {
    if (isArray(value) && value.every(item => !isPlainObject(item) && !isArray(item))) {
      for (const item of value) append(key, item)
    } else {
      append(key, value)
    }
  }
  return form
}

/** The input values by the place where they go. */
interface Places {
  readonly query: Record<string, unknown>
  readonly headers: Record<string, string>
  readonly body: Record<string, unknown>
}

function placeOf(op: RestOperation, key: string): string {
  if (key === op.bodyKey) return 'body'
  return (Object.hasOwn(op.params, key) ? op.params[key] : undefined) ?? 'body'
}

function placesOf(
  op: RestOperation,
  input: Record<string, unknown>,
  pathKeys: ReadonlySet<string>,
): Places {
  const places: Places = { query: {}, headers: {}, body: {} }
  for (const [key, value] of Object.entries(input)) {
    if (pathKeys.has(key) || value === undefined) continue
    const place = placeOf(op, key)
    if (place === 'query') places.query[key] = value
    else if (place === 'header') places.headers[key] = String(value)
    else if (place === 'body') places.body[key] = value
    // A `path` key that the template does not use is dropped.
  }
  return places
}

/** The body in the encoding of the operation. */
function encoded(op: RestOperation, body: unknown): Pick<HttpRequest, 'json' | 'form' | 'body'> {
  const encoding = op.encoding ?? 'json'
  if (encoding === 'json') return { json: body }
  if (encoding !== 'form') return { body: toFormData(op, body) }
  if (!isPlainObject(body)) {
    throw new BiscuitError('INVALID_INPUT', `${op.name}: a form body must be an object.`)
  }
  return { form: body }
}

/** Builds the HTTP request of a REST operation from its input. */
export function restRequest(op: RestOperation, rawInput: unknown): HttpRequest {
  const input = inputObject(op.name, rawInput)
  const pathKeys = new Set<string>()
  const url = op.path.replace(/\{([^{}]+)\}/g, (_match, key: string) => {
    pathKeys.add(key)
    return pathValue(op, key, input[key])
  })
  const { query, headers, body: fields } = placesOf(op, input, pathKeys)
  const hasBody = op.bodyKey ? input[op.bodyKey] !== undefined : Object.keys(fields).length > 0
  const body: unknown = op.bodyKey ? input[op.bodyKey] : fields
  return { method: op.method, url, query, headers, ...(hasBody ? encoded(op, body) : {}) }
}

/** Turns a REST data action into an action that runs. */
export function restAction(op: RestOperation): Action & RestOperation {
  return {
    ...op,
    async run(context: ActionContext, input: unknown): Promise<unknown> {
      const request = restRequest(op, input)
      const response = await context.http.request({ ...request, signal: context.signal })
      return response.data
    },
  }
}

/** Turns a GraphQL data action into an action that runs. */
export function graphqlAction(
  op: GraphqlOperation,
  options: GraphqlActionOptions = {},
): Action & GraphqlOperation {
  const endpoint = options.endpoint ?? 'graphql'
  return {
    ...op,
    async run(context: ActionContext, input: unknown): Promise<unknown> {
      const variables = inputObject(op.name, input)
      const response = await context.http.request<{
        data?: Record<string, unknown> | null
        errors?: readonly { message?: unknown; path?: unknown; extensions?: unknown }[]
      }>({
        method: 'POST',
        url: endpoint,
        json: { query: op.document, variables },
        signal: context.signal,
      })
      const payload = response.data
      if (!isPlainObject(payload)) {
        throw new BiscuitError('UPSTREAM', `${op.name}: the GraphQL response is not an object.`, {
          status: response.status,
        })
      }
      if (isArray(payload.errors) && payload.errors.length > 0) {
        const errors = payload.errors.slice(0, 10).map(error => ({
          message: String(error?.message ?? 'Unknown error').slice(0, 300),
          ...(isArray(error?.path) ? { path: error.path.join('.') } : {}),
        }))
        throw new BiscuitError('UPSTREAM', `${op.name}: GraphQL error: ${errors[0]?.message}`, {
          status: response.status,
          details: { errors },
        })
      }
      return payload.data?.[op.field]
    },
  }
}

/** Turns each entry of a generated manifest into an action. */
export function actionsFrom(
  manifest: readonly OperationManifest[],
  options: { readonly graphql?: GraphqlActionOptions } = {},
): Action[] {
  return manifest.map(op =>
    op.kind === 'rest' ? restAction(op) : graphqlAction(op, options.graphql),
  )
}

export interface PaginateOptions {
  /** Stops after this many pages. Default: no limit. */
  readonly maxPages?: number
}

function itemsOf(output: unknown, itemsPath?: string): unknown[] | undefined {
  if (itemsPath) {
    const items = getPath(output, itemsPath)
    return isArray(items) ? items : undefined
  }
  if (isArray(output)) return output
  if (isPlainObject(output)) {
    const arrays = Object.values(output).filter(value => isArray(value))
    if (arrays.length === 1) return arrays[0]
  }
  return undefined
}

function nextLink(header: string | null): string | undefined {
  if (!header) return undefined
  for (const part of header.split(',')) {
    const match = /^\s*<([^>]+)>\s*;(.*)$/.exec(part)
    if (match?.[1] && /\brel\s*=\s*"?[^";]*\bnext\b/i.test(match[2] ?? '')) return match[1]
  }
  return undefined
}

/** An action to read page by page, with its context and its first input. */
interface Pages<O> {
  readonly action: Action<never, O>
  readonly context: ActionContext
  readonly input: Record<string, unknown>
  readonly maxPages: number
}

type Paged<O> = AsyncGenerator<O, void, undefined>
type Run<O> = (context: ActionContext, input: unknown) => Promise<O>

/** Follows the `next` URL of the `link` header. */
async function* linkPages<O>({ action, context, input, maxPages }: Pages<O>): Paged<O> {
  const meta = action as ActionMeta as Partial<RestOperation>
  if (meta.kind !== 'rest' || !meta.path) {
    throw new BiscuitError('CONFIG', `${action.name}: link-header paging needs a REST operation.`)
  }
  let request: HttpRequest | undefined = restRequest(meta as RestOperation, input)
  const seen = new Set<string>()
  let pages = 0
  while (request && pages < maxPages) {
    const response = await context.http.request<O>({ ...request, signal: context.signal })
    pages += 1
    yield response.data
    const next = nextLink(response.headers.get('link'))
    if (!next || seen.has(next)) return
    seen.add(next)
    // The next URL holds the whole query. Only the headers of the first request go with it.
    request = { method: request.method, url: next, headers: request.headers }
  }
}

/** `true` when a page with these items has no page after it. */
function isLastPage(items: unknown[] | undefined, size: number): boolean {
  if (!items || items.length === 0) return true
  return Number.isFinite(size) && items.length < size
}

/** The number of the page that the caller asks for. Else 1. */
function firstPage(asked: unknown): number {
  const page = Number(asked ?? 1)
  return Number.isFinite(page) ? page : 1
}

/** Counts the pages, until one has no items or fewer than the size. */
async function* numberedPages<O>(
  { action, context, input, maxPages }: Pages<O>,
  spec: Extract<Pagination, { style: 'page' }>,
): Paged<O> {
  const run = action.run as Run<O>
  let current = input
  let page = firstPage(current[spec.pageParam])
  const size = spec.sizeParam ? Number(current[spec.sizeParam]) : Number.NaN
  let pages = 0
  while (pages < maxPages) {
    current = { ...current, [spec.pageParam]: page }
    const output = await run(context, current)
    pages += 1
    const items = itemsOf(output)
    if (items?.length === 0 && pages > 1) return
    yield output
    if (isLastPage(items, size)) return
    page += 1
  }
}

/** The cursor of the next page, or `undefined` after the last page. */
function nextCursor(output: unknown, spec: Extract<Pagination, { style: 'cursor' }>): unknown {
  if (spec.hasMorePath && getPath(output, spec.hasMorePath) !== true) return undefined
  const next = getPath(output, spec.nextPath)
  return next === '' ? undefined : next
}

/** Sends the cursor of each page with the call for the next one. */
async function* cursorPages<O>(
  { action, context, input, maxPages }: Pages<O>,
  spec: Extract<Pagination, { style: 'cursor' }>,
): Paged<O> {
  const run = action.run as Run<O>
  let current = input
  const seen = new Set<string>()
  let pages = 0
  while (pages < maxPages) {
    const output = await run(context, current)
    pages += 1
    yield output
    const next = nextCursor(output, spec)
    if (isNullOrUndefined(next)) return
    const key = String(next)
    if (seen.has(key)) return
    seen.add(key)
    current = { ...current, [spec.cursorParam]: next }
  }
}

/**
 * Runs an action page by page and yields the output of each page. It follows the `pagination`
 * of the action. An action with no `pagination` yields one page.
 * It calls `action.run` directly: no policy hook runs, so use it for reads.
 */
export async function* paginate<O = unknown>(
  action: Action<never, O> & { readonly pagination?: Pagination },
  context: ActionContext,
  input?: Readonly<Record<string, unknown>>,
  options: PaginateOptions = {},
): AsyncGenerator<O, void, undefined> {
  const spec = action.pagination
  const pages: Pages<O> = {
    action,
    context,
    input: { ...input },
    maxPages: options.maxPages ?? Number.POSITIVE_INFINITY,
  }
  if (!spec) {
    const run = action.run as Run<O>
    yield await run(context, pages.input)
  } else if (spec.style === 'link-header') {
    yield* linkPages(pages)
  } else if (spec.style === 'page') {
    yield* numberedPages(pages, spec)
  } else {
    yield* cursorPages(pages, spec)
  }
}
