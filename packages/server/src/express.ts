// The adapter for Express 4 and 5, and for Connect: a `(req, res, next)` middleware.
import type { IncomingMessage, ServerResponse } from 'node:http'
import is from '@sindresorhus/is'
import type { BiscuitHandler } from './handler.js'
import {
  BodyTooLargeError,
  originalUrl,
  readRawBody,
  sendFetchResponse,
  sendProblem,
  toFetchRequest,
  underBasePath,
} from './node.js'

/** The parts of an Express or Connect request that the adapter reads. */
export type ExpressLikeRequest = IncomingMessage & {
  originalUrl?: string
  /** Set by a body parser that ran before. */
  body?: unknown
  /** Set by a `verify` hook of the host app: the exact bytes. */
  rawBody?: unknown
  /** Set by `body-parser` after it read the stream. */
  _body?: boolean
}

export type ExpressLikeMiddleware = (
  request: ExpressLikeRequest,
  response: ServerResponse,
  next: (error?: unknown) => void,
) => void

const WEBHOOK_HELP =
  'A body parser read the webhook body before Biscuit. Mount Biscuit before express.json().'

function bytesOf(value: unknown): Buffer | undefined {
  if (is.buffer(value)) return value
  if (is.uint8Array(value)) return Buffer.from(value)
  if (is.string(value)) return Buffer.from(value, 'utf8')
  return undefined
}

/** For the JSON routes, the parsed value is enough. */
function bytesOfParsed({ body, headers }: ExpressLikeRequest): Buffer | undefined {
  if (is.nullOrUndefined(body)) return undefined
  // A parser gives `{}` to a request with no body.
  if (is.emptyObject(body) && headers['content-length'] === undefined) return undefined
  return Buffer.from(JSON.stringify(body), 'utf8')
}

/**
 * Finds the body. `'lost'` means: a parser read a webhook body, and the exact bytes are gone.
 * A signature covers the exact bytes, so the adapter never builds them again from parsed JSON.
 */
async function bodyOf(
  request: ExpressLikeRequest,
  handler: BiscuitHandler,
): Promise<Buffer | undefined | 'lost'> {
  const kept = bytesOf(request.rawBody)
  if (kept) return kept
  const consumed = request._body === true || request.readableEnded || request.destroyed
  if (!consumed) return readRawBody(request, handler.maxBodyBytes)
  // `express.raw()` and `express.text()` keep the bytes.
  const parsed = bytesOf(request.body)
  if (parsed) return parsed
  const path = (originalUrl(request).split('?')[0] ?? '').slice(handler.basePath.length)
  if (path.startsWith('/webhooks/')) return 'lost'
  return bytesOfParsed(request)
}

/**
 * An Express or Connect middleware for the handler.
 *
 * ```ts
 * app.use(expressMiddleware(handler)) // before express.json()
 * ```
 *
 * A request outside the base path goes to `next()`.
 */
export function expressMiddleware(handler: BiscuitHandler): ExpressLikeMiddleware {
  return (request, response, next) => {
    if (!underBasePath(handler, originalUrl(request))) {
      next()
      return
    }
    void (async () => {
      try {
        const body = await bodyOf(request, handler)
        if (body === 'lost') {
          sendProblem(response, 'CONFIG', WEBHOOK_HELP)
          return
        }
        if (body && body.length > handler.maxBodyBytes) throw new BodyTooLargeError()
        await sendFetchResponse(await handler(toFetchRequest(request, body)), response)
      } catch (error) {
        if (error instanceof BodyTooLargeError && !response.headersSent) {
          sendProblem(response, 'PAYLOAD_TOO_LARGE', 'The body is too large.')
        } else next(error)
      }
    })()
  }
}
