// The parts of an HTTP request that do not change between two tries.
import { isArray, isFunction, isNullOrUndefined, isPlainObject, isString } from '@sindresorhus/is'
import { BiscuitError } from './errors.js'
import type { HttpClientOptions } from './http.js'
import type { HttpRequest } from './types.js'

function appendQuery(url: URL, query: Readonly<Record<string, unknown>> | undefined): void {
  for (const [key, value] of Object.entries(query ?? {})) {
    for (const item of isArray(value) ? value : [value]) {
      if (!isNullOrUndefined(item)) url.searchParams.append(key, scalar(item))
    }
  }
}

function scalar(value: unknown): string {
  return isString(value)
    ? value
    : isPlainObject(value) || isArray(value)
      ? JSON.stringify(value)
      : String(value)
}

function resolveUrl(base: string, url: string): URL {
  try {
    if (/^https?:\/\//i.test(url)) return new URL(url)
    if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('//')) {
      throw new BiscuitError('INVALID_INPUT', 'A request URL must be http, https or relative.')
    }
    return new URL(`${base.replace(/\/+$/, '')}/${url.replace(/^\/+/, '')}`)
  } catch (error) {
    if (error instanceof BiscuitError) throw error
    throw new BiscuitError('CONFIG', 'The request URL or the base URL of the connector is invalid.')
  }
}

/** Sets the content type, when the caller and the connector set none. */
function defaultType(headers: Headers, type: string): void {
  if (!headers.has('content-type')) headers.set('content-type', type)
}

/** The body of the request: `json`, else `form`, else `body`. */
function bodyOf(input: HttpRequest, headers: Headers): BodyInit | undefined {
  if (input.json !== undefined) {
    const body = JSON.stringify(input.json)
    defaultType(headers, 'application/json')
    return body
  }
  if (input.form !== undefined) {
    const form = new URL('http://form.invalid')
    appendQuery(form, input.form)
    const body = form.searchParams.toString()
    defaultType(headers, 'application/x-www-form-urlencoded')
    return body
  }
  return input.body
}

/** The headers of the request. A header of the caller wins over one of the connector. */
function headersOf(connector: HttpClientOptions['connector'], input: HttpRequest): Headers {
  const headers = new Headers({ accept: 'application/json' })
  for (const [key, value] of Object.entries(connector.headers ?? {})) headers.set(key, value)
  for (const [key, value] of Object.entries(input.headers ?? {})) headers.set(key, value)
  return headers
}

export interface Call {
  readonly method: string
  readonly target: URL
  readonly headers: Headers
  readonly body: BodyInit | undefined
  /** `false` for a stream: it can be read one time only. */
  readonly canResend: boolean
  /** The method and the URL for an error, with no query: a query can hold a key. */
  readonly label: string
  readonly withAuth: boolean
  readonly signal: AbortSignal | undefined
}

export function callOf({ connector, connection }: HttpClientOptions, input: HttpRequest): Call {
  const method = (input.method ?? 'GET').toUpperCase()
  const base = isFunction(connector.baseUrl) ? connector.baseUrl(connection) : connector.baseUrl
  const target = resolveUrl(base, input.url)
  appendQuery(target, input.query)
  const sameOrigin = target.origin === resolveUrl(base, '').origin
  const headers = headersOf(connector, input)
  const body = bodyOf(input, headers)
  return {
    method,
    target,
    headers,
    body,
    canResend: !(body instanceof ReadableStream),
    label: `${method} ${target.origin}${target.pathname}`,
    withAuth: input.auth ?? sameOrigin,
    signal: input.signal,
  }
}
