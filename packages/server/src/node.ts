// The adapter for `node:http`, and the helpers that the Express and Fastify adapters share.
import {
  createServer,
  type IncomingMessage,
  type RequestListener,
  type Server,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import type { BiscuitHandler } from './handler.js'
import { problemOf } from './problem.js'

/** Thrown by `readRawBody` when the body is larger than the limit. */
export class BodyTooLargeError extends Error {
  constructor() {
    super('The body is too large.')
    this.name = 'BodyTooLargeError'
  }
}

/** Reads the exact bytes of a request that no parser read before. */
export function readRawBody(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let failed = false
    request.on('data', (chunk: Buffer) => {
      if (failed) return
      size += chunk.length
      if (size > maxBytes) {
        // Keep reading and drop the data, so the client can read the 413.
        failed = true
        chunks.length = 0
        reject(new BodyTooLargeError())
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks))
    })
    request.on('error', reject)
    request.resume()
  })
}

/** The path and the query of the request, as the client sent them. A mounted app keeps both. */
export function originalUrl(request: IncomingMessage & { originalUrl?: string }): string {
  return request.originalUrl ?? request.url ?? '/'
}

/** Builds the Fetch `Request` of a Node request. `body` holds the exact bytes. */
export function toFetchRequest(
  request: IncomingMessage & { originalUrl?: string },
  body: Uint8Array | undefined,
): Request {
  const url = new URL(originalUrl(request), originOfSocket(request))
  const headers = headersOf(request)
  const method = (request.method ?? 'GET').toUpperCase()
  if (method === 'GET' || method === 'HEAD' || !body?.length) {
    return new Request(url, { method, headers })
  }
  return new Request(url, { method, headers, body: new Uint8Array(body) })
}

/** The scheme of the socket, and the host that the client names. */
function originOfSocket(request: IncomingMessage): string {
  const encrypted = (request.socket as { encrypted?: boolean } | undefined)?.encrypted === true
  return `${encrypted ? 'https' : 'http'}://${request.headers.host ?? 'localhost'}`
}

function headersOf(request: IncomingMessage): Headers {
  const headers = new Headers()
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined || name.startsWith(':')) continue
    if (Array.isArray(value)) for (const item of value) headers.append(name, item)
    else headers.set(name, value)
  }
  return headers
}

/** Writes a Fetch `Response` to a Node response. */
export async function sendFetchResponse(response: Response, target: ServerResponse): Promise<void> {
  target.statusCode = response.status
  const cookies = response.headers.getSetCookie()
  response.headers.forEach((value, name) => {
    if (name !== 'set-cookie') target.setHeader(name, value)
  })
  if (cookies.length > 0) target.setHeader('set-cookie', cookies)
  target.end(Buffer.from(await response.arrayBuffer()))
}

export function sendProblem(
  target: ServerResponse,
  code: Parameters<typeof problemOf>[0],
  detail: string,
): void {
  const problem = problemOf(code, detail)
  target.statusCode = problem.status
  target.setHeader('content-type', 'application/problem+json; charset=utf-8')
  target.setHeader('cache-control', 'no-store')
  target.end(JSON.stringify(problem))
}

/** `true` when the path of the request is under the base path of the handler. */
export function underBasePath(handler: BiscuitHandler, url: string): boolean {
  const path = url.split('?')[0] ?? ''
  return (
    handler.basePath === '' || path === handler.basePath || path.startsWith(`${handler.basePath}/`)
  )
}

/**
 * A `node:http` listener. Each request goes to the handler.
 *
 * ```ts
 * createServer(nodeListener(handler)).listen(3000)
 * ```
 */
export function nodeListener(handler: BiscuitHandler): RequestListener {
  return (request, response) => {
    void (async () => {
      try {
        const body = await readRawBody(request, handler.maxBodyBytes)
        await sendFetchResponse(await handler(toFetchRequest(request, body)), response)
      } catch (error) {
        if (response.headersSent) response.destroy()
        else if (error instanceof BodyTooLargeError) {
          sendProblem(response, 'PAYLOAD_TOO_LARGE', 'The body is too large.')
        } else sendProblem(response, 'INVALID_INPUT', 'The request is not valid.')
      }
    })()
  }
}

export interface ListenOptions {
  /** Default 0: the system picks a free port. */
  readonly port?: number
  /** Default `127.0.0.1`. */
  readonly hostname?: string
}

export interface Listening {
  readonly server: Server
  readonly port: number
  /** `http://<hostname>:<port>`. */
  readonly url: string
  close(): Promise<void>
}

/** Starts a `node:http` server for the handler. */
export function listen(handler: BiscuitHandler, options: ListenOptions = {}): Promise<Listening> {
  const server = createServer(nodeListener(handler))
  const hostname = options.hostname ?? '127.0.0.1'
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, hostname, () => {
      const { port } = server.address() as AddressInfo
      const host = hostname.includes(':') ? `[${hostname}]` : hostname
      resolve({
        server,
        port,
        url: `http://${host}:${port}`,
        close: () =>
          new Promise<void>((done, fail) => {
            server.close(error => (error ? fail(error) : done()))
            server.closeAllConnections()
          }),
      })
    })
  })
}
