// Reads a request the way a server does, and makes a `Response` from the answer of a route.
import { isPlainObject, isString } from '@sindresorhus/is'
import type { FakeGraphqlCall, FakeRequest } from './fake-service.js'
import { Fixture } from './fixtures.js'
import { parseGraphqlOperation } from './graphql-operation.js'
import { isReply, type FakeReply } from './reply.js'

function replyResponse({ status, headers: given, body }: FakeReply): Response {
  const headers = new Headers(given as Record<string, string>)
  if (body === undefined || status === 204 || status === 304) {
    return new Response(null, { status, headers })
  }
  if (isString(body) && headers.has('content-type')) return new Response(body, { status, headers })
  if (!headers.has('content-type')) headers.set('content-type', 'application/json')
  return new Response(JSON.stringify(body), { status, headers })
}

export function toResponse(value: unknown): Response {
  if (value instanceof Response) return value
  if (value instanceof Fixture) return replyResponse(value.reply())
  if (isReply(value)) return replyResponse(value)
  if (value === undefined) return new Response(null, { status: 204 })
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

/** The text of a body, when it is not a form. */
async function bodyText(raw: unknown): Promise<string | undefined> {
  if (isString(raw)) return raw
  if (raw instanceof URLSearchParams) return raw.toString()
  if (raw instanceof Blob) return raw.text()
  if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) {
    return new TextDecoder().decode(raw as ArrayBuffer)
  }
  return undefined
}

async function readBody(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): Promise<Pick<FakeRequest, 'text' | 'form'>> {
  const raw = init?.body
  if (raw instanceof FormData) return { text: undefined, form: raw }
  if (raw === undefined && input instanceof Request && input.body) {
    return { text: await input.clone().text(), form: undefined }
  }
  return { text: await bodyText(raw), form: undefined }
}

function parseBody(text: string | undefined, headers: Headers): unknown {
  if (text === undefined) return undefined
  const type = (headers.get('content-type') ?? '').toLowerCase()
  if (type.includes('json')) {
    try {
      return JSON.parse(text) as unknown
    } catch {
      return text
    }
  }
  if (type.includes('urlencoded')) return Object.fromEntries(new URLSearchParams(text))
  return text
}

/** The GraphQL call in the body of a request, when it has one. */
function graphqlCallOf(method: string, body: unknown): FakeGraphqlCall | undefined {
  if (method !== 'POST' || !isPlainObject(body) || !isString(body.query)) return undefined
  const operationName = isString(body.operationName) ? body.operationName : undefined
  const parsed = parseGraphqlOperation(body.query, operationName)
  if (!parsed) return undefined
  return {
    query: body.query,
    variables: isPlainObject(body.variables) ? body.variables : {},
    ...parsed,
  }
}

/** The method, the URL and the headers. The `init` of `fetch` wins over a `Request`. */
function headOf(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): Pick<FakeRequest, 'url' | 'method' | 'headers'> {
  const given = input instanceof Request ? input : undefined
  const url = new URL(given ? given.url : String(input))
  const method = (init?.method ?? given?.method ?? 'GET').toUpperCase()
  const headers = new Headers(given?.headers)
  new Headers(init?.headers).forEach((value, key) => headers.set(key, value))
  return { url, method, headers }
}

/** The part of a request that does not depend on the routes. */
export type SentRequest = Omit<FakeRequest, 'path' | 'params' | 'route' | 'simulated'>

export async function readRequest(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): Promise<SentRequest> {
  const { url, method, headers } = headOf(input, init)
  const { text, form } = await readBody(input, init)
  const body = parseBody(text, headers)
  const graphql = graphqlCallOf(method, body)
  return { method, url, query: url.searchParams, headers, body, text, form, graphql }
}
