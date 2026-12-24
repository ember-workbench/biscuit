// The Fetch handler. It keeps no state between requests, so it can run as a function (NFR-5).
import {
  BiscuitError,
  schemaIssues,
  type ActionMeta,
  type Approval,
  type AuthSpec,
  type Biscuit,
  type Caller,
  type Connection,
  type ConnectionKind,
  type Json,
  type Query,
  type Risk,
} from '@biscuit-ts/core'
import is from '@sindresorhus/is'
import type { ActionsPage, ConnectionDetail, ConnectorSummary, SyncStatus } from './api.js'
import { openApiDocument } from './openapi.js'
import { HttpError, isExpected, toProblem } from './problem.js'
import { matchRoute, type OperationId, type Route } from './routes.js'
import { APPROVAL_STATES, RISKS } from './schemas.js'
import { cookieSession, hookSession, type SessionBinding, type SessionHooks } from './session.js'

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

const DEFAULT_MAX_BODY = 5 * 1024 * 1024
const DEFAULT_PAGE = 50
const MAX_PAGE = 200
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
const META_KEYS = [
  'name',
  'connector',
  'title',
  'description',
  'risk',
  'input',
  'output',
  'identities',
  'scopes',
  'generated',
  'operation',
  'deprecated',
] as const satisfies readonly (keyof ActionMeta)[]

interface Context {
  readonly request: Request
  readonly url: URL
  readonly route: Route
  readonly params: Readonly<Record<string, string>>
  /** Set for each route with `auth: 'caller'`. */
  readonly caller: Caller
  /** Values that must not be in the answer. Each is replaced in an error. */
  readonly redact: string[]
}

type RouteHandler = (context: Context) => Promise<Response>

function metaOf(action: ActionMeta): ActionMeta {
  const out: Record<string, unknown> = {}
  for (const key of META_KEYS) if (action[key] !== undefined) out[key] = action[key]
  return out as unknown as ActionMeta
}

function json(data: unknown, status = 200, headers?: Headers): Response {
  const out = headers ?? new Headers()
  out.set('content-type', 'application/json; charset=utf-8')
  return new Response(JSON.stringify(data), { status, headers: out })
}

function cookieHeaders(cookies: readonly string[]): Headers {
  const headers = new Headers()
  for (const cookie of cookies) headers.append('set-cookie', cookie)
  return headers
}

function originOf(value: string): string | undefined {
  try {
    const { origin } = new URL(value)
    return origin === 'null' ? undefined : origin
  } catch {
    return undefined
  }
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
      throw new HttpError('PAYLOAD_TOO_LARGE', 'The body is too large.')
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

function sameRequester(approval: Approval, caller: Caller): boolean {
  if (approval.caller.userId !== undefined || caller.userId !== undefined) {
    return approval.caller.userId === caller.userId
  }
  return approval.caller.agent !== undefined && approval.caller.agent === caller.agent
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
  const basePath = `/${(options.basePath ?? '/biscuit').replaceAll(/^\/+|\/+$/g, '')}`.replace(
    /^\/$/,
    '',
  )
  const publicOrigin = originOf(options.publicUrl)
  if (publicOrigin === undefined) {
    throw new BiscuitError('CONFIG', 'createHandler: `publicUrl` must be an absolute URL.')
  }
  if (!is.function(options.authenticate)) {
    throw new BiscuitError('CONFIG', 'createHandler: `authenticate` must be a function.')
  }
  if (options.sessionSecret !== undefined && options.sessionSecret.length < 16) {
    throw new BiscuitError('CONFIG', 'createHandler: `sessionSecret` needs 16 characters or more.')
  }
  const publicBase = options.publicUrl.replace(/\/+$/, '')
  const apiUrl = `${publicBase}${basePath}`
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY
  const now = options.now ?? (() => new Date())
  const corsOrigins = new Set<string>()
  for (const origin of options.cors?.origins ?? []) {
    const normal = originOf(origin)
    if (normal === undefined) {
      throw new BiscuitError('CONFIG', `createHandler: "${origin}" is not an origin.`)
    }
    corsOrigins.add(normal)
  }
  const session: SessionBinding | undefined = options.session
    ? hookSession(options.session)
    : options.sessionSecret === undefined
      ? undefined
      : cookieSession({
          secret: options.sessionSecret,
          secure: publicOrigin.startsWith('https:'),
          now,
        })

  const callbackUrl = (connector: string): string =>
    `${apiUrl}/connections/${encodeURIComponent(connector)}/callback`

  function report(error: unknown, request: Request, route?: OperationId): void {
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

  // ── Bodies ──

  async function readBytes(request: Request): Promise<Uint8Array<ArrayBuffer>> {
    const declared = request.headers.get('content-length')
    if (Number(declared ?? '0') > maxBodyBytes) {
      throw new HttpError('PAYLOAD_TOO_LARGE', 'The body is too large.')
    }
    // A body with no declared length can have no end, so the limit applies while it comes in.
    if (declared === null && request.body && !request.bodyUsed) {
      return readCapped(request.body, maxBodyBytes)
    }
    const bytes = new Uint8Array(await request.arrayBuffer())
    if (bytes.byteLength > maxBodyBytes) {
      throw new HttpError('PAYLOAD_TOO_LARGE', 'The body is too large.')
    }
    return bytes
  }

  async function readJson<T>(context: Context): Promise<T> {
    const spec = context.route.body
    const bytes = await readBytes(context.request)
    let body: unknown
    if (bytes.byteLength === 0) {
      if (spec?.required) throw new HttpError('INVALID_INPUT', 'The request needs a JSON body.')
      body = {}
    } else {
      const type = (context.request.headers.get('content-type') ?? '').split(';')[0] ?? ''
      if (!/^application\/(.+\+)?json$/i.test(type.trim())) {
        throw new HttpError('UNSUPPORTED_MEDIA_TYPE', 'Send the body as application/json.')
      }
      try {
        body = JSON.parse(new TextDecoder().decode(bytes))
      } catch {
        throw new HttpError('INVALID_INPUT', 'The body is not valid JSON.')
      }
    }
    if (spec?.schema) {
      const issues = schemaIssues(spec.schema, body)
      if (issues.length > 0) {
        throw new HttpError('INVALID_INPUT', 'The body does not match the schema.', {
          errors: issues.slice(0, 50),
        })
      }
    }
    return body as T
  }

  function enumParam<T extends string>(
    url: URL,
    name: string,
    values: readonly T[],
  ): T | undefined {
    const value = url.searchParams.get(name)
    if (value === null || value === '') return undefined
    if (!(values as readonly string[]).includes(value)) {
      throw new HttpError('INVALID_INPUT', `"${name}" must be one of: ${values.join(', ')}.`, {
        errors: [{ path: `/${name}`, message: `Must be one of: ${values.join(', ')}.` }],
      })
    }
    return value as T
  }

  // ── Policy of the routes ──

  function connectorOf(id: string) {
    const connector = biscuit.connectors.get(id)
    if (!connector) throw new BiscuitError('NOT_FOUND', `No connector "${id}".`)
    return connector
  }

  function pickAuth(
    connectorId: string,
    flow: 'redirect' | 'token',
    kind: ConnectionKind | undefined,
  ): { index: number; spec: AuthSpec } {
    const connector = connectorOf(connectorId)
    const index = connector.auth.findIndex(
      spec => flowOf(spec) === flow && (kind === undefined || spec.kind === kind),
    )
    const spec = connector.auth[index]
    if (!spec) {
      throw new BiscuitError(
        'INVALID_INPUT',
        `Connector "${connectorId}" has no auth of that kind for this flow.`,
      )
    }
    return { index, spec }
  }

  async function mustManage(
    caller: Caller,
    connectorId: string,
    kind: ConnectionKind,
    context: ManageContext,
  ): Promise<void> {
    let allowed: boolean
    if (options.canManageConnections) {
      allowed = (await options.canManageConnections(caller, connectorId, kind, context)) === true
    } else {
      // Fail closed: with no hook, a person manages only their own grant.
      allowed =
        kind === 'user' &&
        caller.userId !== undefined &&
        (context.connection === undefined || context.connection.userId === caller.userId)
    }
    if (!allowed) {
      throw new HttpError('FORBIDDEN', 'This caller cannot manage that connection.')
    }
  }

  // Fail closed: settings can point the server at a URL, so the host app must allow them.
  async function mustAllowSettings(
    caller: Caller,
    connectorId: string,
    settings: Readonly<Record<string, Json>> | undefined,
  ): Promise<void> {
    if (settings === undefined) return
    const allowed =
      options.canSetConnectionSettings !== undefined &&
      (await options.canSetConnectionSettings(caller, connectorId, settings)) === true
    if (!allowed) {
      throw new HttpError('FORBIDDEN', 'This caller cannot send settings for a connection.')
    }
  }

  async function canDecide(caller: Caller, approval: Approval): Promise<boolean> {
    if (!options.canApprove) return false
    return (await options.canApprove(caller, approval)) === true
  }

  async function canSee(caller: Caller, approval: Approval): Promise<boolean> {
    return sameRequester(approval, caller) || (await canDecide(caller, approval))
  }

  async function visibleApproval(caller: Caller, id: string): Promise<Approval> {
    const approval = await biscuit.approvals.get(caller, id)
    if (!(await canSee(caller, approval))) {
      throw new BiscuitError('NOT_FOUND', `No approval "${id}".`)
    }
    return approval
  }

  async function mustDecide(caller: Caller, id: string): Promise<void> {
    const approval = await biscuit.approvals.get(caller, id)
    if (await canDecide(caller, approval)) return
    // A caller who cannot see it learns nothing about it.
    if (!sameRequester(approval, caller))
      throw new BiscuitError('NOT_FOUND', `No approval "${id}".`)
    throw new HttpError('FORBIDDEN', 'This caller cannot decide approvals.')
  }

  // ── The OAuth callback ──

  function afterConnect(result: ConnectResult): string | undefined {
    const target = options.afterConnect
    if (target === undefined) return undefined
    if (is.function(target)) return new URL(target(result), `${publicBase}/`).toString()
    const url = new URL(target, `${publicBase}/`)
    url.searchParams.set('connector', result.connector)
    if (result.connectionId !== undefined) url.searchParams.set('connection', result.connectionId)
    if (result.error !== undefined) url.searchParams.set('error', result.error)
    return url.toString()
  }

  async function callback(context: Context): Promise<Response> {
    const { request, url } = context
    const connector = context.params.connector as string
    let cookies: readonly string[] = []
    try {
      if (!session) {
        throw new BiscuitError('CONFIG', 'OAuth needs `sessionSecret` or `session` hooks.')
      }
      connectorOf(connector)
      const query = Object.fromEntries(url.searchParams)
      const state = query.state
      if (!is.nonEmptyString(state)) {
        throw new BiscuitError('INVALID_INPUT', 'The callback has no state.')
      }
      const caller = await options.authenticate(request)
      const verdict = await session.check(request, connector, state, caller)
      if (verdict !== 'ok') {
        throw new HttpError('SESSION_MISMATCH', 'This browser did not start the flow.')
      }
      // The state is used one time, so the cookie goes away with it.
      cookies = await session.clear(request, connector)
      const connection = await biscuit.connections.complete(connector, query, {
        redirectUri: callbackUrl(connector),
      })
      const location = afterConnect({ connector, connectionId: connection.id })
      if (location === undefined) return json({ connection }, 200, cookieHeaders(cookies))
      const headers = cookieHeaders(cookies)
      headers.set('location', location)
      return new Response(null, { status: 303, headers })
    } catch (error) {
      // Only the code goes in the URL. A message of a service stays on the server.
      const { problem } = toProblem(error, now)
      const location = afterConnect({ connector, error: problem.code.toLowerCase() })
      // With no `afterConnect`, the caller of this function writes the problem.
      if (location === undefined) throw error
      report(error, request, 'completeConnection')
      const headers = cookieHeaders(cookies)
      headers.set('location', location)
      return new Response(null, { status: 303, headers })
    }
  }

  // ── Routes ──

  const handlers: Record<OperationId, RouteHandler> = {
    health: async () => json({ status: 'ok' }),

    openapi: async () => json(openApiDocument({ serverUrl: apiUrl })),

    async listConnectors({ caller }) {
      const counts = new Map<string, number>()
      for (const connection of await biscuit.connections.list(caller)) {
        if (connection.status === 'removed') continue
        counts.set(connection.connector, (counts.get(connection.connector) ?? 0) + 1)
      }
      const connectors: ConnectorSummary[] = []
      for (const connector of biscuit.connectors.values()) {
        const risks: Record<Risk, number> = { read: 0, write: 0, destructive: 0, public: 0 }
        for (const action of connector.actions) risks[action.risk] += 1
        const auth = connector.auth.map((spec, index) => ({
          index,
          type: spec.type,
          kind: spec.kind,
          ...(spec.type === 'oauth2' ? {} : { label: spec.label }),
          flow: flowOf(spec),
        }))
        connectors.push({
          id: connector.id,
          name: connector.name,
          ...(connector.description === undefined ? {} : { description: connector.description }),
          auth,
          actions: connector.actions.length,
          risks,
          types: connector.types.length,
          nativeTypes: connector.types.map(type => ({
            name: type.name,
            title: type.title,
            ...(type.shared === undefined ? {} : { shared: type.shared }),
          })),
          connections: counts.get(connector.id) ?? 0,
          webhooks: connector.webhooks !== undefined,
          ...(connector.webhooks
            ? { webhookUrl: `${apiUrl}/webhooks/${encodeURIComponent(connector.id)}` }
            : {}),
          ...(auth.some(item => item.flow === 'redirect')
            ? { callbackUrl: callbackUrl(connector.id) }
            : {}),
        })
      }
      return json({ connectors })
    },

    async listActions({ url }) {
      const connector = url.searchParams.get('connector') || undefined
      const risk = enumParam(url, 'risk', RISKS)
      const search = url.searchParams.get('search') || undefined
      const limitText = url.searchParams.get('limit')
      const cursorText = url.searchParams.get('cursor')
      let limit = DEFAULT_PAGE
      if (limitText !== null && limitText !== '') {
        limit = Number(limitText)
        if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) {
          throw new HttpError(
            'INVALID_INPUT',
            `"limit" must be a whole number from 1 to ${MAX_PAGE}.`,
          )
        }
      }
      let offset = 0
      if (cursorText !== null && cursorText !== '') {
        if (!/^\d{1,9}$/.test(cursorText)) {
          throw new HttpError('INVALID_INPUT', '"cursor" is not valid.')
        }
        offset = Number(cursorText)
      }
      const all = biscuit.actions({
        ...(connector === undefined ? {} : { connector }),
        ...(risk === undefined ? {} : { risk }),
        ...(search === undefined ? {} : { search }),
      })
      const end = offset + limit
      const page: ActionsPage = {
        actions: all.slice(offset, end).map(metaOf),
        total: all.length,
        ...(end < all.length ? { cursor: String(end) } : {}),
      }
      return json(page)
    },

    getAction: async ({ params }) =>
      json({ action: metaOf(biscuit.action(params.name as string)) }),

    async runAction(context) {
      const body = await readJson<{ input?: unknown; connectionId?: string }>(context)
      const result = await biscuit.run(context.params.name as string, body.input, context.caller, {
        ...(body.connectionId === undefined ? {} : { connectionId: body.connectionId }),
        signal: context.request.signal,
      })
      return json(result, result.status === 'pending' ? 202 : 200)
    },

    async query(context) {
      const query = await readJson<Query>(context)
      return json(await biscuit.query(query, context.caller))
    },

    async getRecord({ params, caller }) {
      const ref = recordRef(params)
      const record = await biscuit.get(ref, caller)
      if (!record) throw new BiscuitError('NOT_FOUND', 'No such record.')
      return json({ record })
    },

    getRecordLinks: async ({ params, caller }) =>
      json({ links: await biscuit.links(recordRef(params), caller) }),

    async listApprovals({ url, caller }) {
      const state = enumParam(url, 'state', APPROVAL_STATES)
      const all = await biscuit.approvals.list(caller, state === undefined ? undefined : { state })
      const seen = await Promise.all(all.map(approval => canSee(caller, approval)))
      return json({ approvals: all.filter((_approval, index) => seen[index]) })
    },

    getApproval: async ({ params, caller }) =>
      json({ approval: await visibleApproval(caller, params.id as string) }),

    async approveApproval({ params, caller }) {
      const id = params.id as string
      await mustDecide(caller, id)
      return json({ approval: await biscuit.approvals.approve(id, caller) })
    },

    async rejectApproval(context) {
      const id = context.params.id as string
      await mustDecide(context.caller, id)
      const body = await readJson<{ reason?: string }>(context)
      return json({ approval: await biscuit.approvals.reject(id, context.caller, body.reason) })
    },

    async listConnections({ url, caller }) {
      const connector = url.searchParams.get('connector') || undefined
      const connections = await biscuit.connections.list(
        caller,
        connector === undefined ? undefined : { connector },
      )
      return json({ connections })
    },

    async getConnection({ params, caller }) {
      const connection = await biscuit.connections.get(caller, params.id as string)
      const states = await biscuit.store.listSyncStates(connection.id)
      const sync: SyncStatus[] = states.map(({ cursor: _cursor, ...status }) => status)
      const detail: ConnectionDetail = { connection, sync }
      return json(detail)
    },

    async startConnection(context) {
      const connector = context.params.connector as string
      const body = await readJson<{ kind?: ConnectionKind; settings?: Record<string, Json> }>(
        context,
      )
      const { index, spec } = pickAuth(connector, 'redirect', body.kind)
      await mustManage(context.caller, connector, spec.kind, { operation: 'start' })
      await mustAllowSettings(context.caller, connector, body.settings)
      if (!session) {
        throw new BiscuitError('CONFIG', 'OAuth needs `sessionSecret` or `session` hooks.')
      }
      const { url, state } = await biscuit.connections.start(connector, {
        caller: context.caller,
        redirectUri: callbackUrl(connector),
        authIndex: index,
        ...(body.settings ? { settings: body.settings } : {}),
      })
      const cookies = await session.save(context.request, {
        connector,
        state,
        caller: context.caller,
      })
      return json({ url }, 200, cookieHeaders(cookies))
    },

    completeConnection: callback,

    async createConnectionWithToken(context) {
      const connector = context.params.connector as string
      const body = await readJson<{
        token: string
        kind?: ConnectionKind
        extra?: Record<string, string>
        settings?: Record<string, Json>
      }>(context)
      context.redact.push(body.token, ...Object.values(body.extra ?? {}))
      const { spec } = pickAuth(connector, 'token', body.kind)
      await mustManage(context.caller, connector, spec.kind, { operation: 'token' })
      await mustAllowSettings(context.caller, connector, body.settings)
      const connection = await biscuit.connections.createWithToken(connector, {
        caller: context.caller,
        kind: spec.kind,
        credentials: { accessToken: body.token, ...(body.extra ? { extra: body.extra } : {}) },
        ...(body.settings ? { settings: body.settings } : {}),
      })
      return json({ connection }, 201)
    },

    async removeConnection({ params, caller }) {
      const connection = await biscuit.connections.get(caller, params.id as string)
      await mustManage(caller, connection.connector, connection.kind, {
        operation: 'remove',
        connection,
      })
      await biscuit.connections.remove(caller, connection.id)
      return new Response(null, { status: 204 })
    },

    async receiveWebhook({ request, url, params }) {
      // The bytes go to the connector as they came. `ignoreBOM` keeps a byte order mark.
      const bytes = await readBytes(request)
      const rawBody = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)
      const headers: Record<string, string> = {}
      request.headers.forEach((value, name) => {
        headers[name.toLowerCase()] = value
      })
      const out = await biscuit.webhook(params.connector as string, {
        headers,
        rawBody,
        query: Object.fromEntries(url.searchParams),
      })
      return new Response(out.body, {
        status: out.status,
        headers: { 'content-type': out.contentType ?? 'text/plain; charset=utf-8' },
      })
    },
  }

  // ── MCP ──

  type FetchHandler = (request: Request) => Promise<Response>
  let mcpHandler: Promise<FetchHandler> | undefined
  /** The request of the host app, for each request that the handler made again. */
  const firstRequests = new WeakMap<Request, Request>()

  function loadMcp(): Promise<FetchHandler> {
    // The import runs only with the `mcp` option, so the package stays an optional peer.
    mcpHandler ??= import('@biscuit-ts/mcp').then(
      ({ createMcpHandler }) =>
        createMcpHandler(biscuit, {
          ...(is.plainObject(options.mcp) ? options.mcp : {}),
          authenticate: request => options.authenticate(firstRequests.get(request) ?? request),
        }),
      () => {
        mcpHandler = undefined
        throw new BiscuitError('CONFIG', 'The `mcp` option needs the package @biscuit-ts/mcp.')
      },
    )
    return mcpHandler
  }

  async function mcp(request: Request): Promise<Response> {
    const declared = request.headers.get('content-length')
    if (Number(declared ?? '0') > maxBodyBytes) {
      throw new HttpError('PAYLOAD_TOO_LARGE', 'The body is too large.')
    }
    let limited = request
    if (declared === null && request.body) {
      limited = new Request(request, { body: await readBytes(request) })
      firstRequests.set(limited, request)
    }
    const response = await (await loadMcp())(limited)
    // A new response: its headers can change.
    return new Response(response.body, response)
  }

  // ── Origins ──

  function corsHeaders(request: Request, preflight: boolean): Record<string, string> {
    const origin = request.headers.get('origin')
    if (origin === null || !corsOrigins.has(origin)) return {}
    const headers: Record<string, string> = {
      'access-control-allow-origin': origin,
      vary: 'Origin',
    }
    if (options.cors?.credentials !== false) headers['access-control-allow-credentials'] = 'true'
    if (preflight) {
      headers['access-control-allow-methods'] = 'GET, POST, DELETE, OPTIONS'
      headers['access-control-allow-headers'] = (
        options.cors?.allowHeaders ?? ['authorization', 'content-type']
      ).join(', ')
      headers['access-control-max-age'] = String(options.cors?.maxAge ?? 600)
    }
    return headers
  }

  /** Refuses a write that a page of another site sent (CSRF). */
  function checkOrigin(request: Request): void {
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

  function relativePath(pathname: string): string | undefined {
    if (basePath !== '' && pathname !== basePath && !pathname.startsWith(`${basePath}/`)) {
      return undefined
    }
    return pathname.slice(basePath.length) || '/'
  }

  function finish(response: Response, extra: Record<string, string>): Response {
    for (const [name, value] of Object.entries(extra)) response.headers.set(name, value)
    response.headers.set('cache-control', 'no-store')
    response.headers.set('x-content-type-options', 'nosniff')
    return response
  }

  function failure(error: unknown, redact: readonly string[]): Response {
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

  async function handle(request: Request): Promise<Response> {
    const method = request.method.toUpperCase()
    const redact: string[] = []
    let cors: Record<string, string> = {}
    let routeId: OperationId | undefined
    try {
      const url = new URL(request.url)
      cors = corsHeaders(request, method === 'OPTIONS')
      const path = relativePath(url.pathname)
      if (path === undefined) throw new HttpError('NOT_FOUND', 'No such route.')
      if (options.mcp && path.replace(/\/$/, '') === '/mcp' && method !== 'OPTIONS') {
        // The MCP endpoint does its own 401 and 405. The origin rule is the same as for a write.
        if (!SAFE_METHODS.has(method)) checkOrigin(request)
        return finish(await mcp(request), cors)
      }
      const match = matchRoute(method, path)
      if (match.kind === 'malformed') throw new HttpError('INVALID_INPUT', 'The path is not valid.')
      if (match.kind === 'none') throw new HttpError('NOT_FOUND', 'No such route.')
      if (match.kind === 'method') {
        const allow = [...match.allow, 'OPTIONS'].join(', ')
        if (method === 'OPTIONS') {
          return finish(new Response(null, { status: 204, headers: { allow } }), cors)
        }
        throw new HttpError('METHOD_NOT_ALLOWED', `Use ${match.allow.join(' or ')}.`, {
          headers: { allow },
        })
      }
      const { route, params } = match
      routeId = route.id
      // A webhook has a signature and no cookie, so the origin check does not apply.
      if (!SAFE_METHODS.has(method) && route.auth !== 'signature') checkOrigin(request)
      let caller: Caller | null = null
      if (route.auth === 'caller') {
        caller = await options.authenticate(request)
        if (!caller || !is.nonEmptyString(caller.tenant) || caller.tenant.trim() === '') {
          throw new HttpError('UNAUTHENTICATED', 'The request has no valid caller.')
        }
      }
      const context: Context = {
        request,
        url,
        route,
        params,
        // Only routes with `auth: 'caller'` read it.
        caller: caller as Caller,
        redact,
      }
      return finish(await handlers[route.id](context), cors)
    } catch (error) {
      report(error, request, routeId)
      return finish(failure(error, redact), cors)
    }
  }

  return Object.assign(handle, { basePath, maxBodyBytes })
}

function flowOf(spec: AuthSpec): 'redirect' | 'token' | 'none' {
  if (spec.type === 'oauth2') return 'redirect'
  if (spec.type === 'token') return 'token'
  return spec.startUrl ? 'redirect' : 'none'
}

function recordRef(params: Readonly<Record<string, string>>): {
  connector: string
  type: string
  id: string
} {
  return {
    connector: params.connector as string,
    type: params.type as string,
    id: params.id as string,
  }
}
