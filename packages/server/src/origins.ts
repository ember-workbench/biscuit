// The CORS headers, and the check of the origin of a write (CSRF).
import type { CorsOptions } from './handler.js'
import { HttpError } from './problem.js'
import type { Setup } from './setup.js'

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

function preflightHeaders(cors: CorsOptions | undefined): Record<string, string> {
  const allowHeaders = cors?.allowHeaders ?? ['authorization', 'content-type']
  return {
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
    'access-control-allow-headers': allowHeaders.join(', '),
    'access-control-max-age': String(cors?.maxAge ?? 600),
  }
}

/** The CORS headers for a listed origin. No headers for each other origin. */
export function corsHeaders(
  { options: { cors }, corsOrigins }: Setup,
  request: Request,
  preflight: boolean,
): Record<string, string> {
  const origin = request.headers.get('origin')
  if (origin === null || !corsOrigins.has(origin)) return {}
  return {
    'access-control-allow-origin': origin,
    vary: 'Origin',
    ...(cors?.credentials === false ? {} : { 'access-control-allow-credentials': 'true' }),
    ...(preflight ? preflightHeaders(cors) : {}),
  }
}

/** Refuses a write that a page of another site sent (CSRF). */
export function checkOrigin(
  { publicOrigin, corsOrigins }: Setup,
  method: string,
  request: Request,
): void {
  if (SAFE_METHODS.has(method)) return
  const origin = request.headers.get('origin')
  if (origin === null) {
    // A client that is not a browser sends no Origin. A browser also says where it is.
    if (request.headers.get('sec-fetch-site') === 'cross-site') {
      throw new HttpError('CSRF', 'A page of another site cannot make this request.')
    }
    return
  }
  // The URL of the request comes from the Host header, so it does not count as proof.
  if (origin === publicOrigin || corsOrigins.has(origin)) return
  throw new HttpError('CSRF', 'This origin cannot make this request.')
}
