import { isNumber } from '@sindresorhus/is'
import { approvalsOf } from './approvals.js'
import { changesOf } from './changes.js'
import { connectionsOf } from './connect.js'
import { contextsOf } from './contexts.js'
import { BiscuitError } from './errors.js'
import { grantsOf } from './grants.js'
import { mirrorOf } from './mirror.js'
import { runnerOf } from './run.js'
import { runtimeOf } from './runtime.js'
import type {
  Action,
  ActionMeta,
  Approval,
  Caller,
  Change,
  ChangeListener,
  Connection,
  ConnectionKind,
  Connector,
  Credentials,
  HttpClient,
  Json,
  Link,
  PersonRule,
  Policy,
  Query,
  QueryPage,
  RecordRef,
  Risk,
  RunResult,
  SecretSource,
  Store,
  StoredRecord,
  SyncContext,
  Visibility,
  WebhookRequest,
} from './types.js'

/** How the HTTP clients of the runtime retry. Each field has the default of `createHttpClient`. */
export interface BiscuitHttpOptions {
  /** Retries after the first try, for a rate limit and 5xx. Default 3. */
  readonly maxRetries?: number
  /** The first backoff wait. It doubles on each retry. Default 500. */
  readonly baseDelayMs?: number
  /** The longest single wait. A longer wait fails at once with `RATE_LIMITED`. Default 30000. */
  readonly maxDelayMs?: number
  /** Waits. A test passes one that does not wait. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

export interface BiscuitOptions {
  readonly connectors: readonly Connector[]
  readonly store: Store
  readonly secrets: SecretSource
  /** The policy of the host app. With none, each write is refused. */
  readonly policy?: Policy
  /** `development` lets a query run with no policy. Default `production`. */
  readonly mode?: 'production' | 'development'
  /** Non-secret settings, for each connector id. */
  readonly settings?: Readonly<Record<string, Readonly<Record<string, Json>>>>
  readonly fetch?: typeof fetch
  readonly personRules?: readonly PersonRule[]
  /** Signs the OAuth `state`. At least 16 characters. Needed for `connections.start`. */
  readonly stateSecret?: string
  readonly now?: () => Date
  /** How long a pending approval can still run. Default 86400 (one day). */
  readonly approvalTtlSeconds?: number
  /** Retry settings for each HTTP client that the runtime makes. */
  readonly http?: BiscuitHttpOptions
}

export interface RunOptions {
  /** The connection to use. Without it, the policy or the default rules pick one. */
  readonly connectionId?: string
  readonly signal?: AbortSignal
}

export interface ActionFilter {
  readonly connector?: string
  readonly risk?: Risk
  /** Words. Each must be in the name, the title or the description. */
  readonly search?: string
}

export interface StartOptions {
  readonly caller: Caller
  readonly redirectUri: string
  /** Picks the first auth spec of this kind. */
  readonly kind?: ConnectionKind
  /** Picks the auth spec at this index of `connector.auth`. */
  readonly authIndex?: number
  /**
   * Non-secret settings of this one connection, for example a base URL. They are merged over
   * the settings of the connector in the `AuthContext.settings` of this flow. They travel in
   * the signed `state`, where a person can read them: never put a secret here. At most 2000
   * characters of JSON.
   */
  readonly settings?: Readonly<Record<string, Json>>
}

export interface WebhookResponse {
  readonly status: number
  readonly body: string
  readonly contentType?: string
}

export interface BiscuitApprovals {
  list(caller: Caller, filter?: { state?: Approval['state'] }): Promise<readonly Approval[]>
  get(caller: Caller, id: string): Promise<Approval>
  /** Runs the stored action one time. Returns the approval with the result or the error. */
  approve(id: string, by: Caller): Promise<Approval>
  reject(id: string, by: Caller, reason?: string): Promise<Approval>
}

export interface BiscuitConnections {
  list(
    caller: Caller,
    filter?: { connector?: string; userId?: string },
  ): Promise<readonly Connection[]>
  get(caller: Caller, id: string): Promise<Connection>
  start(connectorId: string, options: StartOptions): Promise<{ url: string; state: string }>
  complete(
    connectorId: string,
    params: Readonly<Record<string, string>>,
    options: { redirectUri: string },
  ): Promise<Connection>
  createWithToken(
    connectorId: string,
    options: {
      caller: Caller
      kind?: ConnectionKind
      credentials: Credentials
      /**
       * Non-secret settings of this one connection, for example a base URL. They are merged
       * over the settings of the connector in the `AuthContext.settings` that `identify` gets.
       */
      settings?: Readonly<Record<string, Json>>
    },
  ): Promise<Connection>
  remove(caller: Caller, id: string): Promise<void>
  /** The current credentials. Refreshes an expired token. Server code only. */
  credentials(connection: Connection): Promise<Credentials>
}

export interface Biscuit {
  readonly connectors: ReadonlyMap<string, Connector>
  readonly store: Store
  readonly mode: 'production' | 'development'
  action(name: string): Action
  actions(filter?: ActionFilter): ActionMeta[]
  run<O = unknown>(
    name: string,
    input: unknown,
    caller: Caller,
    options?: RunOptions,
  ): Promise<RunResult<O>>
  readonly approvals: BiscuitApprovals
  query(query: Query, caller: Caller): Promise<QueryPage>
  /**
   * What the caller can see for this query: the decision that `query` uses. It asks
   * `policy.filterQuery`. Throws `REFUSED` when the policy refuses or the caller has no tenant,
   * and `NO_POLICY` with no policy (in development mode it returns `{}`).
   */
  visibility(query: Query, caller: Caller): Promise<Visibility>
  get(ref: RecordRef, caller: Caller): Promise<StoredRecord | undefined>
  links(ref: RecordRef, caller: Caller): Promise<readonly Link[]>
  readonly connections: BiscuitConnections
  http(connection: Connection): HttpClient
  context(connection: Connection, signal?: AbortSignal): SyncContext
  webhook(connectorId: string, request: WebhookRequest): Promise<WebhookResponse>
  apply(connection: Connection, changes: readonly Change[]): Promise<void>
  onChange(listener: ChangeListener): () => void
}

/** Makes the runtime: actions, approvals, queries, connections, webhooks and the link pass. */
export function createBiscuit(options: BiscuitOptions): Biscuit {
  const mode = options.mode ?? 'production'
  const runtime = runtimeOf(options)
  // `isNumber` guards the one numeric option, so a bad value fails at start, not at the first approval.
  if (options.approvalTtlSeconds !== undefined && !isNumber(options.approvalTtlSeconds)) {
    throw new BiscuitError('CONFIG', 'approvalTtlSeconds must be a number.')
  }
  const grants = grantsOf(runtime)
  const contexts = contextsOf(runtime, grants)
  const runner = runnerOf(runtime, contexts, grants)
  return {
    connectors: runtime.connectors,
    store: runtime.store,
    mode,
    action: runtime.action,
    actions: runtime.actions,
    run: runner.run,
    approvals: approvalsOf(runtime, runner),
    ...mirrorOf(runtime, mode),
    connections: connectionsOf(runtime, grants),
    http: connection => contexts.httpFor(connection),
    context: (connection, signal) => contexts.contextFor(connection, signal),
    ...changesOf(runtime, contexts),
  }
}
