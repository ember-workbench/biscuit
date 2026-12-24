// The Fetch handler. It keeps no state between requests, so it can run as a function (NFR-5).
import type { Approval, Biscuit, Caller, Connection, ConnectionKind, Json } from '@biscuit-ts/core'
import is from '@sindresorhus/is'
import { mcpMount } from './mcp-mount.js'
import { operationsOf } from './operations.js'
import { checkOrigin, corsHeaders } from './origins.js'
import { HttpError, isExpected, toProblem } from './problem.js'
import { matchRoute, type OperationId, type Route, type RouteMatch } from './routes.js'
import type { SessionHooks } from './session.js'
import { readSetup, type Setup } from './setup.js'

export interface CorsOptions {
  /** The origins that can call the API from a browser, for example `https://app.example.com`. */
  readonly origins: readonly string[]
  /** Lets the browser send cookies. Default `true`. */
  readonly credentials?: boolean
  /** The request headers a browser can send. Default `authorization, content-type`. */
  readonly allowHeaders?: readonly string[]
  /** Seconds that a browser keeps the preflight answer. Default 600. */
  readonly maxAge?: number
}

/** The result of the OAuth callback, for `afterConnect`. */
export interface ConnectResult {
  readonly connector: string
  /** Set on success. */
  readonly connectionId?: string
  /** Set on failure: a code in lower case, for example `refused` or `session_mismatch`. */
  readonly error?: string
}

export interface ManageContext {
  readonly operation: 'start' | 'token' | 'remove'
  /** The connection to remove. */
  readonly connection?: Connection
}

/**
 * The options of `createMcpHandler` of `@biscuit-ts/mcp`, with no `authenticate`: the MCP
 * endpoint uses the `authenticate` of the handler.
 */
export interface McpMountOptions {
  /** The realm of the `WWW-Authenticate` header. Default `biscuit`. */
  readonly realm?: string
  /** The URL of the OAuth protected resource metadata (RFC 9728). */
  readonly resourceMetadataUrl?: string
  readonly name?: string
  readonly version?: string
  readonly instructions?: string
  /** The options of `createTools` of `@biscuit-ts/tools`, for example `actions`. */
  readonly [option: string]: unknown
}

export interface HandlerOptions {
  /** Where the routes are. Default `/biscuit`. */
  readonly basePath?: string
  /** The host app says who the caller is. `null`: the answer is 401. */
  authenticate(request: Request): Promise<Caller | null> | Caller | null
  /** Who can approve or reject. With no hook, both routes answer 403. */
  canApprove?(caller: Caller, approval: Approval): boolean | Promise<boolean>
  /**
   * Who can start a flow, paste a token or remove a connection. With no hook, a caller can
   * manage only their own `user` connections.
   */
  canManageConnections?(
    caller: Caller,
    connectorId: string,
    kind: ConnectionKind,
    context: ManageContext,
  ): boolean | Promise<boolean>
  /**
   * Who can send `settings` with a new connection, and which settings. A setting such as a base
   * URL tells the server where to send requests, so check each value (for example against a list
   * of hosts). With no hook, a request with `settings` gets 403.
   */
  canSetConnectionSettings?(
    caller: Caller,
    connectorId: string,
    settings: Readonly<Record<string, Json>>,
  ): boolean | Promise<boolean>
  /** The public URL of the host app, with no base path: `https://app.example.com`. */
  readonly publicUrl: string
  /** Keeps the OAuth `state` in the session of the host app. Default: a signed cookie. */
  readonly session?: SessionHooks
  /** Signs the default cookie. 16 characters or more. Needed for OAuth with no `session`. */
  readonly sessionSecret?: string
  /**
   * Where the browser goes after the OAuth callback. The handler adds `connector` and
   * `connection`, or `error`. With no value, the callback answers JSON.
   */
  readonly afterConnect?: string | ((result: ConnectResult) => string)
  readonly cors?: CorsOptions
  /**
   * Serves the MCP endpoint of `@biscuit-ts/mcp` at `<basePath>/mcp`. `true`, or its options.
   * The package is an optional peer. The handler loads it at the first MCP request.
   */
  readonly mcp?: boolean | McpMountOptions
  /** The largest request body. Default 5 MiB. */
  readonly maxBodyBytes?: number
  /** Gets each error that is not the fault of the caller. Default: nothing. */
  onError?(error: unknown, context: { request: Request; route?: OperationId }): void
  readonly now?: () => Date
}

/** `(request) => Promise<Response>`, with the facts that an adapter needs. */
export interface BiscuitHandler {
  (request: Request): Promise<Response>
  readonly basePath: string
  readonly maxBodyBytes: number
}

/** The path after the base path. `undefined`: the request is not for the handler. */
function relativePath(basePath: string, pathname: string): string | undefined {
  if (basePath !== '' && pathname !== basePath && !pathname.startsWith(`${basePath}/`)) {
    return undefined
  }
  return pathname.slice(basePath.length) || '/'
}

/** The headers of each answer. */
function finish(response: Response, extra: Record<string, string>): Response {
  for (const [name, value] of Object.entries(extra)) response.headers.set(name, value)
  response.headers.set('cache-control', 'no-store')
  response.headers.set('x-content-type-options', 'nosniff')
  return response
}

function failure(error: unknown, redact: readonly string[], now: () => Date): Response {
  const { problem, headers } = toProblem(error, now)
  let text = JSON.stringify(problem)
  for (const secret of redact) {
    if (secret.length < 4) continue
    text = text.replaceAll(JSON.stringify(secret).slice(1, -1), '[redacted]')
  }
  return new Response(text, {
    status: problem.status,
    headers: { ...headers, 'content-type': 'application/problem+json; charset=utf-8' },
  })
}

/** The answer for a path that has no route with this method. */
function noRoute(method: string, match: Exclude<RouteMatch, { kind: 'match' }>): Response {
  if (match.kind === 'malformed') throw new HttpError('INVALID_INPUT', 'The path is not valid.')
  if (match.kind === 'none') throw new HttpError('NOT_FOUND', 'No such route.')
  const allow = [...match.allow, 'OPTIONS'].join(', ')
  if (method === 'OPTIONS') return new Response(null, { status: 204, headers: { allow } })
  throw new HttpError('METHOD_NOT_ALLOWED', `Use ${match.allow.join(' or ')}.`, {
    headers: { allow },
  })
}

/** Gives an error that is not the fault of the caller to the hook of the host app. */
function report(
  options: HandlerOptions,
  error: unknown,
  request: Request,
  route?: OperationId,
): void {
  if (isExpected(error)) return
  // A failing error hook must not change the answer. An `async` hook can also reject.
  const ignore = (): void => undefined
  try {
    const done: unknown = options.onError?.(error, {
      request,
      ...(route === undefined ? {} : { route }),
    })
    Promise.resolve(done).catch(ignore)
  } catch {
    ignore()
  }
}

/** The caller of a route. Only routes with `auth: 'caller'` read it. */
async function callerOf({ options }: Setup, route: Route, request: Request): Promise<Caller> {
  if (route.auth !== 'caller') return null as unknown as Caller
  const caller = await options.authenticate(request)
  if (!caller || !is.nonEmptyString(caller.tenant) || caller.tenant.trim() === '') {
    throw new HttpError('UNAUTHENTICATED', 'The request has no valid caller.')
  }
  return caller
}

/** What the answer to one request needs, also after an error. */
interface Trace {
  cors: Record<string, string>
  route?: OperationId
  readonly redact: string[]
}

/**
 * Makes the Fetch handler of the web process.
 *
 * ```ts
 * const handler = createHandler(biscuit, { publicUrl, authenticate, sessionSecret })
 * const response = await handler(request)
 * ```
 */
export function createHandler(biscuit: Biscuit, options: HandlerOptions): BiscuitHandler {
  const setup = readSetup(biscuit, options)
  const { basePath, maxBodyBytes } = setup
  const mcp = mcpMount(setup)
  const operations = operationsOf(setup, (error, request, route) => {
    report(options, error, request, route)
  })

  async function answer(request: Request, method: string, trace: Trace): Promise<Response> {
    const url = new URL(request.url)
    trace.cors = corsHeaders(setup, request, method === 'OPTIONS')
    const path = relativePath(basePath, url.pathname)
    if (path === undefined) throw new HttpError('NOT_FOUND', 'No such route.')
    if (options.mcp && path.replace(/\/$/, '') === '/mcp' && method !== 'OPTIONS') {
      // The MCP endpoint does its own 401 and 405. The origin rule is the same as for a write.
      checkOrigin(setup, method, request)
      return mcp(request)
    }
    const match = matchRoute(method, path)
    if (match.kind !== 'match') return noRoute(method, match)
    const { route, params } = match
    trace.route = route.id
    // A webhook has a signature and no cookie, so the origin check does not apply.
    if (route.auth !== 'signature') checkOrigin(setup, method, request)
    const caller = await callerOf(setup, route, request)
    return operations[route.id]({ request, url, route, params, caller, redact: trace.redact })
  }

  async function handle(request: Request): Promise<Response> {
    const method = request.method.toUpperCase()
    const trace: Trace = { cors: {}, redact: [] }
    try {
      return finish(await answer(request, method, trace), trace.cors)
    } catch (error) {
      report(options, error, request, trace.route)
      return finish(failure(error, trace.redact, setup.now), trace.cors)
    }
  }

  return Object.assign(handle, { basePath, maxBodyBytes })
}
