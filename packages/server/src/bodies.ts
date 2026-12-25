// Reads the body of a request, with the size limit.
import { schemaIssues } from '@biscuit-ts/core'
import { HttpError } from './problem.js'
import type { Route } from './routes.js'

function tooLarge(): HttpError {
  return new HttpError('PAYLOAD_TOO_LARGE', 'The body is too large.')
}

/** Reads a body, and stops when it is over the limit. */
async function readCapped(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      reader.cancel().catch(() => undefined)
      throw tooLarge()
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

/** Refuses a request that declares a body over the limit. `false`: it declares no length. */
function declaresLength(request: Request, maxBytes: number): boolean {
  const declared = request.headers.get('content-length')
  if (Number(declared ?? '0') > maxBytes) throw tooLarge()
  return declared !== null
}

export async function readBytes(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const declared = declaresLength(request, maxBytes)
  // A body with no declared length can have no end, so the limit applies while it comes in.
  if (!declared && request.body && !request.bodyUsed) return readCapped(request.body, maxBytes)
  const bytes = new Uint8Array(await request.arrayBuffer())
  if (bytes.byteLength > maxBytes) throw tooLarge()
  return bytes
}

/**
 * The request for a handler that reads the body with no limit. A body with no declared length
 * is read here, so the result can be a new request. The body of `request` stays unread: a hook
 * of the host app can still read it.
 */
export async function limitedRequest(request: Request, maxBytes: number): Promise<Request> {
  if (declaresLength(request, maxBytes) || !request.body) return request
  try {
    return new Request(request, { body: await readBytes(request.clone(), maxBytes) })
  } catch (error) {
    // The source of the body stops only when the copy and the first request both let it go.
    request.body.cancel().catch(() => undefined)
    throw error
  }
}

function parseJson(request: Request, bytes: Uint8Array): unknown {
  const type = (request.headers.get('content-type') ?? '').replace(/;.*$/s, '')
  if (!/^application\/(.+\+)?json$/i.test(type.trim())) {
    throw new HttpError('UNSUPPORTED_MEDIA_TYPE', 'Send the body as application/json.')
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw new HttpError('INVALID_INPUT', 'The body is not valid JSON.')
  }
}

/** Reads the JSON body, and checks it against the schema of the route. No body: `{}`. */
export async function readJson<T>(request: Request, route: Route, maxBytes: number): Promise<T> {
  const spec = route.body
  const bytes = await readBytes(request, maxBytes)
  if (bytes.byteLength === 0 && spec?.required) {
    throw new HttpError('INVALID_INPUT', 'The request needs a JSON body.')
  }
  const body = bytes.byteLength === 0 ? {} : parseJson(request, bytes)
  const issues = spec?.schema ? schemaIssues(spec.schema, body) : []
  if (issues.length > 0) {
    throw new HttpError('INVALID_INPUT', 'The body does not match the schema.', {
      errors: issues.slice(0, 50),
    })
  }
  return body as T
}
