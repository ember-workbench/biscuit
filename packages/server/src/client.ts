// A typed client of the API. No dependency and no Node API: it runs in a browser.
// It is the reference for the Rails and Django clients.
import type {
  ActionMeta,
  Approval,
  Connection,
  ConnectionKind,
  Json,
  Link,
  Query,
  QueryPage,
  RecordRef,
  Risk,
  StoredRecord,
} from '@biscuit-ts/core'
import type {
  ActionsPage,
  ConnectionDetail,
  ConnectorSummary,
  Problem,
  RunResponse,
} from './api.js'

export type {
  ActionsPage,
  ConnectionDetail,
  ConnectorAuthSummary,
  ConnectorSummary,
  NativeTypeSummary,
  Problem,
  RunResponse,
  SyncStatus,
} from './api.js'

type HeaderSource =
  Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>)

export interface ClientOptions {
  /** The URL of the API with the base path: `https://app.example.com/biscuit`. */
  readonly baseUrl: string
  /** Default: the global `fetch`. */
  readonly fetch?: typeof fetch
  /** Headers of each request, for example `authorization`. A function runs for each request. */
  readonly headers?: HeaderSource
  /** For a browser that sends a session cookie to another origin: `'include'`. */
  readonly credentials?: 'omit' | 'same-origin' | 'include'
}

/** Thrown for each answer that is not 2xx. */
export class BiscuitApiError extends Error {
  /** The HTTP status. */
  readonly status: number
  /** `NOT_FOUND`, `REFUSED`, `UNAUTHENTICATED`, … or `UNKNOWN` when the answer is no problem. */
  readonly code: string
  readonly problem?: Problem

  constructor(status: number, problem: Problem | undefined) {
    super(problem?.detail ?? problem?.title ?? `The request failed with status ${status}.`)
    this.name = 'BiscuitApiError'
    this.status = status
    this.code = problem?.code ?? 'UNKNOWN'
    if (problem) this.problem = problem
  }
}

export interface ActionsFilter {
  readonly connector?: string
  readonly risk?: Risk
  readonly search?: string
  readonly limit?: number
  readonly cursor?: string
}

export interface BiscuitClient {
  health(): Promise<{ status: 'ok' }>
  /** The OpenAPI document of the server. */
  openapi(): Promise<Record<string, unknown>>
  readonly connectors: {
    list(): Promise<ConnectorSummary[]>
  }
  readonly actions: {
    list(filter?: ActionsFilter): Promise<ActionsPage>
    /** Each page, until the last one. */
    all(filter?: Omit<ActionsFilter, 'cursor'>): AsyncGenerator<ActionMeta, void, undefined>
    get(name: string): Promise<ActionMeta>
    run<O = unknown>(
      name: string,
      input?: unknown,
      options?: { connectionId?: string },
    ): Promise<RunResponse<O>>
  }
  query(query: Query): Promise<QueryPage>
  readonly records: {
    /** `undefined` when there is no such record, or the caller cannot see it. */
    get(ref: RecordRef): Promise<StoredRecord | undefined>
    links(ref: RecordRef): Promise<Link[]>
  }
  readonly approvals: {
    list(filter?: { state?: Approval['state'] }): Promise<Approval[]>
    get(id: string): Promise<Approval>
    approve(id: string): Promise<Approval>
    reject(id: string, reason?: string): Promise<Approval>
  }
  readonly connections: {
    list(filter?: { connector?: string }): Promise<Connection[]>
    get(id: string): Promise<ConnectionDetail>
    /** Returns the URL of the service. Send the browser there. */
    start(
      connector: string,
      options?: { kind?: ConnectionKind; settings?: Record<string, Json> },
    ): Promise<{ url: string }>
    /** The OAuth redirect URL. The service sends the browser there: do not fetch it. */
    callbackUrl(connector: string): string
    createWithToken(
      connector: string,
      options: {
        token: string
        kind?: ConnectionKind
        extra?: Record<string, string>
        /** Non-secret settings of this one connection, for example a base URL. */
        settings?: Record<string, Json>
      },
    ): Promise<Connection>
    remove(id: string): Promise<void>
  }
  readonly webhooks: {
    /** Sends a webhook as a service does. For tests and for a relay. */
    deliver(
      connector: string,
      delivery: { body: string; headers?: Record<string, string>; query?: Record<string, string> },
    ): Promise<{ status: number; body: string }>
  }
}

const seg = encodeURIComponent

function search(params: Record<string, string | number | undefined>): string {
  const query = new URLSearchParams()
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') query.set(name, String(value))
  }
  const text = query.toString()
  return text === '' ? '' : `?${text}`
}

/** The problem of an answer. `undefined`: the answer is no problem document. */
async function problemIn(response: Response): Promise<Problem | undefined> {
  try {
    const parsed = (await response.json()) as Partial<Problem> | null
    if (parsed?.code === undefined || parsed.title === undefined) return undefined
    return parsed as Problem
  } catch {
    return undefined
  }
}

/** Sends one request, and gives the parsed answer. Throws for each answer that is not 2xx. */
type Call = <T>(method: string, path: string, body?: unknown) => Promise<T>

function callWith(options: ClientOptions, base: string, send: typeof fetch): Call {
  async function headersOf(body: unknown): Promise<Record<string, string>> {
    const source = options.headers
    const own = source instanceof Function ? await source() : (source ?? {})
    const headers: Record<string, string> = { accept: 'application/json', ...own }
    if (body !== undefined) headers['content-type'] = 'application/json'
    return headers
  }

  return async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await send(`${base}${path}`, {
      method,
      headers: await headersOf(body),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(options.credentials === undefined ? {} : { credentials: options.credentials }),
    })
    if (!response.ok) throw new BiscuitApiError(response.status, await problemIn(response))
    if (response.status === 204) return undefined as T
    return (await response.json()) as T
  }
}

function actionsOf(call: Call): BiscuitClient['actions'] {
  const actions: BiscuitClient['actions'] = {
    list: (filter = {}) => call('GET', `/actions${search({ ...filter })}`),
    async *all(filter = {}) {
      let cursor: string | undefined
      do {
        const page: ActionsPage = await actions.list({ ...filter, cursor })
        yield* page.actions
        cursor = page.cursor
      } while (cursor !== undefined)
    },
    get: async name => (await call<{ action: ActionMeta }>('GET', `/actions/${seg(name)}`)).action,
    run: (name, input, run = {}) =>
      call('POST', `/actions/${seg(name)}/run`, {
        ...(input === undefined ? {} : { input }),
        ...(run.connectionId === undefined ? {} : { connectionId: run.connectionId }),
      }),
  }
  return actions
}

function recordsOf(call: Call): BiscuitClient['records'] {
  const pathOf = (ref: RecordRef): string =>
    `/records/${seg(ref.connector)}/${seg(ref.type)}/${seg(ref.id)}`
  return {
    async get(ref) {
      try {
        return (await call<{ record: StoredRecord }>('GET', pathOf(ref))).record
      } catch (error) {
        if (error instanceof BiscuitApiError && error.code === 'NOT_FOUND') return undefined
        throw error
      }
    },
    links: async ref => (await call<{ links: Link[] }>('GET', `${pathOf(ref)}/links`)).links,
  }
}

function approvalsOf(call: Call): BiscuitClient['approvals'] {
  const one = async (method: string, path: string, body?: unknown): Promise<Approval> =>
    (await call<{ approval: Approval }>(method, `/approvals/${path}`, body)).approval
  return {
    list: async (filter = {}) =>
      (await call<{ approvals: Approval[] }>('GET', `/approvals${search({ ...filter })}`))
        .approvals,
    get: async id => one('GET', seg(id)),
    approve: async id => one('POST', `${seg(id)}/approve`),
    reject: async (id, reason) =>
      one('POST', `${seg(id)}/reject`, reason === undefined ? {} : { reason }),
  }
}

function connectionsOf(call: Call, base: string): BiscuitClient['connections'] {
  return {
    list: async (filter = {}) =>
      (await call<{ connections: Connection[] }>('GET', `/connections${search({ ...filter })}`))
        .connections,
    get: id => call('GET', `/connections/${seg(id)}`),
    start: (connector, start = {}) => call('POST', `/connections/${seg(connector)}/start`, start),
    callbackUrl: connector => `${base}/connections/${seg(connector)}/callback`,
    createWithToken: async (connector, token) =>
      (
        await call<{ connection: Connection }>(
          'POST',
          `/connections/${seg(connector)}/token`,
          token,
        )
      ).connection,
    remove: id => call('DELETE', `/connections/${seg(id)}`),
  }
}

export function createClient(options: ClientOptions): BiscuitClient {
  const base = options.baseUrl.replace(/\/+$/, '')
  // `fetch` must keep its `this` in a browser.
  const send: typeof fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
  const call = callWith(options, base, send)
  return {
    health: () => call('GET', '/health'),
    openapi: () => call('GET', '/openapi.json'),
    connectors: {
      list: async () =>
        (await call<{ connectors: ConnectorSummary[] }>('GET', '/connectors')).connectors,
    },
    actions: actionsOf(call),
    query: query => call('POST', '/query', query),
    records: recordsOf(call),
    approvals: approvalsOf(call),
    connections: connectionsOf(call, base),
    webhooks: {
      async deliver(connector, delivery) {
        // The body goes out as it is: a signature covers the exact bytes.
        const response = await send(
          `${base}/webhooks/${seg(connector)}${search(delivery.query ?? {})}`,
          { method: 'POST', headers: delivery.headers ?? {}, body: delivery.body },
        )
        return { status: response.status, body: await response.text() }
      },
    },
  }
}
