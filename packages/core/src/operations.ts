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

/** Builds the HTTP request of a REST operation from its input. */
export function restRequest(op: RestOperation, rawInput: unknown): HttpRequest {
  const input = inputObject(op.name, rawInput)
  const query: Record<string, unknown> = {}
  const headers: Record<string, string> = {}
  const bodyFields: Record<string, unknown> = {}
  const pathKeys = new Set<string>()

  const url = op.path.replace(/\{([^{}]+)\}/g, (_match, key: string) => {
    pathKeys.add(key)
    return pathValue(op, key, input[key])
  })

  for (const [key, value] of Object.entries(input)) {
    if (pathKeys.has(key) || value === undefined) continue
    const place =
      key === op.bodyKey
        ? 'body'
        : ((Object.hasOwn(op.params, key) ? op.params[key] : undefined) ?? 'body')
    if (place === 'query') query[key] = value
    else if (place === 'header') headers[key] = String(value)
    else if (place === 'body') bodyFields[key] = value
    // A `path` key that the template does not use is dropped.
  }

  const hasBody = op.bodyKey ? input[op.bodyKey] !== undefined : Object.keys(bodyFields).length > 0
  const body: unknown = op.bodyKey ? input[op.bodyKey] : bodyFields
  const request: {
    -readonly [K in keyof HttpRequest]: HttpRequest[K]
  } = { method: op.method, url, query, headers }
  if (hasBody) {
    const encoding = op.encoding ?? 'json'
    if (encoding === 'json') {
      request.json = body
    } else if (encoding === 'form') {
      if (!isPlainObject(body)) {
        throw new BiscuitError('INVALID_INPUT', `${op.name}: a form body must be an object.`)
      }
      request.form = body
    } else {
      request.body = toFormData(op, body)
    }
  }
  return request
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
  const run = action.run as (context: ActionContext, input: unknown) => Promise<O>
  const maxPages = options.maxPages ?? Number.POSITIVE_INFINITY
  const spec = action.pagination
  let current: Record<string, unknown> = { ...input }
  let pages = 0

  if (!spec) {
    yield await run(context, current)
    return
  }

  if (spec.style === 'link-header') {
    const meta = action as ActionMeta as Partial<RestOperation>
    if (meta.kind !== 'rest' || !meta.path) {
      throw new BiscuitError('CONFIG', `${action.name}: link-header paging needs a REST operation.`)
    }
    let request: HttpRequest | undefined = restRequest(meta as RestOperation, current)
    const seen = new Set<string>()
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
    return
  }

  if (spec.style === 'page') {
    let page = Number(current[spec.pageParam] ?? 1)
    if (!Number.isFinite(page)) page = 1
    const size = spec.sizeParam ? Number(current[spec.sizeParam]) : Number.NaN
    while (pages < maxPages) {
      current = { ...current, [spec.pageParam]: page }
      const output = await run(context, current)
      pages += 1
      const items = itemsOf(output)
      if (items?.length === 0 && pages > 1) return
      yield output
      if (!items || items.length === 0) return
      if (Number.isFinite(size) && items.length < size) return
      page += 1
    }
    return
  }

  const seen = new Set<string>()
  while (pages < maxPages) {
    const output = await run(context, current)
    pages += 1
    yield output
    if (spec.hasMorePath && getPath(output, spec.hasMorePath) !== true) return
    const next = getPath(output, spec.nextPath)
    if (isNullOrUndefined(next) || next === '') return
    const key = String(next)
    if (seen.has(key)) return
    seen.add(key)
    current = { ...current, [spec.cursorParam]: next }
  }
}
