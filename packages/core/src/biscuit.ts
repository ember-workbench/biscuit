import { randomUUID } from 'node:crypto'
import { isArray, isFunction, isNumber, isPlainObject, isString } from '@sindresorhus/is'
import { defineConnector } from './define.js'
import { BiscuitError } from './errors.js'
import { createHttpClient } from './http.js'
import { linkRecords } from './links.js'
import { pkcePair, signState, verifyState } from './state.js'
import { errorMessage, isoTime, redact, refKey, sameRef, secretValues, toRef } from './util.js'
import { validateInput } from './validate.js'
import type {
  Action,
  ActionMeta,
  Approval,
  AuthContext,
  AuthSpec,
  Caller,
  Change,
  ChangeListener,
  Connection,
  ConnectionKind,
  Connector,
  Credentials,
  HttpClient,
  Identity,
  Json,
  Link,
  MirrorRecord,
  OAuth2Spec,
  PersonRule,
  Policy,
  Query,
  QueryPage,
  RateLimit,
  RecordRef,
  RemovedRecord,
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

const EXPIRY_SKEW_MS = 60_000
const STATE_CLAIM = 'biscuit.oauth-state'
const APPROVAL_CLAIM = 'biscuit.approval'

function tenantOf(caller: Caller | undefined): string {
  const tenant = caller?.tenant
  if (!isString(tenant) || tenant.trim() === '') {
    throw new BiscuitError('REFUSED', 'The caller has no tenant.')
  }
  return tenant
}

function tokenCredentials(
  spec: OAuth2Spec,
  token: Readonly<Record<string, unknown>>,
  now: Date,
  previous?: Credentials,
): Credentials {
  const custom = spec.credentials?.(token)
  const life = Number(token.expires_in)
  const expiresAt = life > 0 ? isoTime(now.getTime() + life * 1000) : undefined
  const base: Credentials = custom ?? {
    ...(isString(token.access_token) ? { accessToken: token.access_token } : {}),
    ...(isString(token.refresh_token) ? { refreshToken: token.refresh_token } : {}),
    ...(isString(token.token_type) ? { tokenType: token.token_type } : {}),
    ...(expiresAt === undefined ? {} : { expiresAt }),
  }
  if (!base.accessToken) {
    throw new BiscuitError('UPSTREAM', 'The token response has no access token.')
  }
  return {
    ...base,
    // A service that does not rotate the refresh token does not send it again.
    ...(base.refreshToken === undefined && previous?.refreshToken !== undefined
      ? { refreshToken: previous.refreshToken }
      : {}),
    ...(base.extra === undefined && previous?.extra !== undefined ? { extra: previous.extra } : {}),
  }
}

/** Makes the runtime: actions, approvals, queries, connections, webhooks and the link pass. */
export function createBiscuit(options: BiscuitOptions): Biscuit {
  const { store, policy } = options
  const mode = options.mode ?? 'production'
  const now = options.now ?? (() => new Date())
  const doFetch: typeof fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
  const approvalTtlMs = (options.approvalTtlSeconds ?? 86_400) * 1000
  const personRules = options.personRules ?? []

  const connectors = new Map<string, Connector>()
  const actionIndex = new Map<string, Action>()
  for (const raw of options.connectors) {
    const connector = defineConnector(raw)
    if (connectors.has(connector.id)) {
      throw new BiscuitError('CONFIG', `Duplicate connector "${connector.id}".`)
    }
    connectors.set(connector.id, connector)
    for (const action of connector.actions) actionIndex.set(action.name, action)
  }

  const listeners = new Set<ChangeListener>()
  const refreshing = new Map<string, Promise<Credentials>>()
  const approving = new Set<string>()
  const metaCache = new WeakMap<Action, ActionMeta>()

  // ── lookups ──

  function connectorOf(id: string): Connector {
    const connector = connectors.get(id)
    if (!connector) throw new BiscuitError('NOT_FOUND', `Connector "${id}" was not found.`)
    return connector
  }

  function action(name: string): Action {
    const found = actionIndex.get(name)
    if (!found) throw new BiscuitError('NOT_FOUND', `Action "${name}" was not found.`)
    return found
  }

  function metaOf(item: Action): ActionMeta {
    let meta = metaCache.get(item)
    if (!meta) {
      const { run: _run, ...rest } = item
      meta = Object.freeze(rest)
      metaCache.set(item, meta)
    }
    return meta
  }

  function actions(filter: ActionFilter = {}): ActionMeta[] {
    const terms = (filter.search ?? '').toLowerCase().split(/\s+/).filter(Boolean)
    const out: ActionMeta[] = []
    for (const item of actionIndex.values()) {
      if (filter.connector !== undefined && item.connector !== filter.connector) continue
      if (filter.risk !== undefined && item.risk !== filter.risk) continue
      if (terms.length > 0) {
        const text = `${item.name} ${item.title} ${item.description}`.toLowerCase()
        if (!terms.every(term => text.includes(term))) continue
      }
      out.push(metaOf(item))
    }
    return out
  }

  function settingsOf(connectorId: string): Readonly<Record<string, Json>> {
    return options.settings?.[connectorId] ?? {}
  }

  /** The per-connection settings of a connect call: a plain JSON object, and not a large one. */
  function connectionSettings(value: unknown): Readonly<Record<string, Json>> | undefined {
    if (value === undefined) return undefined
    let text: string | undefined
    try {
      text = isPlainObject(value) ? JSON.stringify(value) : undefined
    } catch {
      text = undefined
    }
    if (text === undefined) {
      throw new BiscuitError('INVALID_INPUT', 'settings must be a plain JSON object.')
    }
    if (text.length > 2000) {
      throw new BiscuitError('INVALID_INPUT', 'settings is longer than 2000 characters of JSON.')
    }
    return JSON.parse(text) as Record<string, Json>
  }

  function authContext(
    connector: Connector,
    redirectUri = '',
    own?: Readonly<Record<string, Json>>,
  ): AuthContext {
    return {
      async secret(name) {
        const value = await options.secrets(connector.id, name)
        if (!isString(value) || value === '') {
          throw new BiscuitError(
            'CONFIG',
            `The secret "${name}" of connector "${connector.id}" is missing.`,
          )
        }
        return value
      },
      fetch: doFetch,
      redirectUri,
      settings: own ? { ...settingsOf(connector.id), ...own } : settingsOf(connector.id),
    }
  }

  // ── credentials ──

  async function markNeedsReauth(connection: Connection): Promise<void> {
    try {
      await store.updateConnection(connection.tenant, connection.id, { status: 'needs-reauth' })
    } catch {
      // The connection is gone. The caller still gets NEEDS_REAUTH.
    }
  }

  function needsReauth(connection: Connection, why: string): BiscuitError {
    return new BiscuitError(
      'NEEDS_REAUTH',
      `Connection ${connection.id} needs a new grant: ${why}`,
      {
        details: { connectionId: connection.id, connector: connection.connector },
      },
    )
  }

  async function tokenRequest(
    connector: Connector,
    spec: OAuth2Spec,
    context: AuthContext,
    params: Record<string, string>,
  ): Promise<{ ok: boolean; status: number; token: Record<string, unknown> }> {
    const clientId = await context.secret('clientId')
    const clientSecret = spec.secrets.includes('clientSecret')
      ? await context.secret('clientSecret')
      : undefined
    const json = spec.tokenRequest === 'json'
    const fields: Record<string, string> = { ...params }
    const headers: Record<string, string> = {
      accept: 'application/json',
      'content-type': json ? 'application/json' : 'application/x-www-form-urlencoded',
    }
    if (spec.clientAuth === 'basic') {
      const pair = `${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret ?? '')}`
      headers.authorization = `Basic ${Buffer.from(pair).toString('base64')}`
    } else {
      fields.client_id = clientId
      if (clientSecret !== undefined) fields.client_secret = clientSecret
    }
    const body = json ? JSON.stringify(fields) : new URLSearchParams(fields).toString()
    let response: Response
    let text: string
    try {
      response = await context.fetch(spec.tokenUrl, {
        method: 'POST',
        headers,
        body,
      })
      text = await response.text()
    } catch {
      throw new BiscuitError(
        'UPSTREAM',
        `The token URL of connector "${connector.id}" gave no response.`,
      )
    }
    let token: Record<string, unknown> = {}
    try {
      const parsed: unknown = JSON.parse(text)
      if (isPlainObject(parsed)) token = parsed
    } catch {
      // Some services answer with a form body.
      token = Object.fromEntries(new URLSearchParams(text))
    }
    const failed = !response.ok || isString(token.error) || token.ok === false
    return { ok: !failed, status: response.status, token }
  }

  function tokenError(token: Record<string, unknown>): string {
    // Only the short error code of the service. The description can echo a value.
    return isString(token.error)
      ? token.error.slice(0, 80).replace(/[^\w.:-]/g, '_')
      : 'unknown_error'
  }

  async function refresh(
    connection: Connection,
    current: Credentials | undefined,
  ): Promise<Credentials> {
    const connector = connectorOf(connection.connector)
    if (!current) {
      await markNeedsReauth(connection)
      throw needsReauth(connection, 'it has no credentials.')
    }
    const context: AuthContext = {
      ...authContext(connector),
      // A network that is down is not a lost grant. A refresh function can miss that.
      fetch: async (input, init) => {
        try {
          return await doFetch(input, init)
        } catch {
          throw new BiscuitError(
            'UPSTREAM',
            `The refresh of connector "${connector.id}" gave no response.`,
          )
        }
      },
    }
    // The auth that made the connection, when it is known. Else each auth of the same kind.
    const made = connection.meta.authIndex
    const known = isNumber(made) ? connector.auth[made] : undefined
    const specs = known ? [known] : connector.auth.filter(spec => spec.kind === connection.kind)
    const custom = specs.find(spec => spec.type === 'custom' && isFunction(spec.refresh))
    const oauth = specs.find(
      (spec): spec is OAuth2Spec =>
        spec.type === 'oauth2' && (isFunction(spec.refresh) || current.refreshToken !== undefined),
    )

    let next: Credentials
    try {
      if (oauth?.refresh) {
        next = await oauth.refresh(context, current)
      } else if (oauth && current.refreshToken !== undefined) {
        const result = await tokenRequest(connector, oauth, context, {
          grant_type: 'refresh_token',
          refresh_token: current.refreshToken,
        })
        if (!result.ok) {
          if (result.status >= 500 || result.status === 429) {
            throw new BiscuitError(
              'UPSTREAM',
              `The token refresh of connector "${connector.id}" failed.`,
              {
                status: result.status,
              },
            )
          }
          throw needsReauth(connection, `the refresh was refused (${tokenError(result.token)}).`)
        }
        next = tokenCredentials(oauth, result.token, now(), current)
      } else if (custom?.type === 'custom' && custom.refresh) {
        next = await custom.refresh(context, connection, current)
      } else {
        throw needsReauth(connection, 'the token is not valid and cannot be refreshed.')
      }
    } catch (error) {
      // A fault of the service or of the setup is not a lost grant: the next call tries again.
      if (error instanceof BiscuitError && (error.code === 'UPSTREAM' || error.code === 'CONFIG')) {
        if (!(
          error.status !== undefined &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 429
        )) {
          throw error
        }
      }
      await markNeedsReauth(connection)
      if (error instanceof BiscuitError && error.code === 'NEEDS_REAUTH') throw error
      throw needsReauth(connection, 'the refresh failed.')
    }
    await store.setCredentials(connection.id, next)
    if (connection.status === 'needs-reauth') {
      await store
        .updateConnection(connection.tenant, connection.id, { status: 'live' })
        .catch(() => undefined)
    }
    return next
  }

  function refreshOnce(
    connection: Connection,
    current: Credentials | undefined,
  ): Promise<Credentials> {
    let pending = refreshing.get(connection.id)
    if (!pending) {
      pending = refresh(connection, current).finally(() => refreshing.delete(connection.id))
      refreshing.set(connection.id, pending)
    }
    return pending
  }

  async function credentialsOf(
    connection: Connection,
    request: { refresh?: boolean } = {},
  ): Promise<Credentials> {
    const current = await store.getCredentials(connection.id)
    if (request.refresh) return refreshOnce(connection, current)
    if (!current) return refreshOnce(connection, current)
    if (current.expiresAt !== undefined) {
      const expires = Date.parse(current.expiresAt)
      if (!Number.isNaN(expires) && expires - EXPIRY_SKEW_MS <= now().getTime()) {
        return refreshOnce(connection, current)
      }
    }
    return current
  }

  // ── http and context ──

  function httpFor(
    connection: Connection,
    onRateLimit?: (rateLimit: RateLimit) => void,
  ): HttpClient {
    const connector = connectorOf(connection.connector)
    const client = createHttpClient({
      connector,
      connection,
      credentials: request => credentialsOf(connection, request),
      fetch: doFetch,
      now,
      ...options.http,
      ...(onRateLimit ? { onRateLimit } : {}),
    })
    return {
      async request(request) {
        try {
          return await client.request(request)
        } catch (error) {
          if (error instanceof BiscuitError && error.code === 'NEEDS_REAUTH') {
            await markNeedsReauth(connection)
          }
          throw error
        }
      },
    }
  }

  function contextFor(
    connection: Connection,
    signal?: AbortSignal,
    onRateLimit?: (rateLimit: RateLimit) => void,
  ): SyncContext {
    return {
      connection,
      http: httpFor(connection, onRateLimit),
      tenant: connection.tenant,
      ...(signal ? { signal } : {}),
      settings: settingsOf(connection.connector),
      record: ref => store.getRecord(connection.tenant, ref),
    }
  }

  // ── run ──

  function canRun(item: ActionMeta, connection: Connection): boolean {
    return !item.identities || item.identities.includes(connection.kind)
  }

  async function pickConnection(
    item: Action,
    caller: Caller,
    connectionId?: string,
  ): Promise<Connection> {
    const tenant = tenantOf(caller)
    let picked: Connection | undefined
    if (connectionId !== undefined) {
      picked = await store.getConnection(tenant, connectionId)
      if (!picked || picked.tenant !== tenant) {
        throw new BiscuitError('NOT_FOUND', `Connection ${connectionId} was not found.`)
      }
      // The grant of one person is for that person. A policy can pick it for another caller.
      if (picked.kind === 'user' && picked.userId !== caller.userId) {
        throw new BiscuitError('REFUSED', `Connection ${connectionId} belongs to another user.`)
      }
    } else {
      const all = await store.listConnections(tenant, { connector: item.connector })
      const usable = all.filter(
        connection =>
          connection.tenant === tenant &&
          connection.connector === item.connector &&
          connection.status !== 'removed' &&
          canRun(item, connection),
      )
      const chosen = policy?.pickConnection?.(usable, metaOf(item), caller)
      if (chosen) {
        // The answer of the policy must be one of the connections it got.
        picked = usable.find(connection => connection.id === chosen.id)
        if (!picked) {
          throw new BiscuitError(
            'NO_CONNECTION',
            `The policy picked a connection that cannot run ${item.name}.`,
          )
        }
      } else {
        const own =
          caller.userId === undefined
            ? []
            : usable.filter(c => c.kind === 'user' && c.userId === caller.userId)
        const installs = usable.filter(connection => connection.kind === 'install')
        picked =
          own.find(connection => connection.status !== 'needs-reauth') ??
          own[0] ??
          (installs.length === 1 ? installs[0] : undefined)
        if (!picked) {
          throw new BiscuitError(
            'NO_CONNECTION',
            installs.length > 1
              ? `${item.name}: more than one install connection. Name one.`
              : `${item.name}: no connection of "${item.connector}" for this caller.`,
            { details: { connector: item.connector } },
          )
        }
      }
    }
    if (picked.connector !== item.connector) {
      throw new BiscuitError(
        'NO_CONNECTION',
        `Connection ${picked.id} is not a "${item.connector}" connection.`,
      )
    }
    if (picked.status === 'removed') {
      throw new BiscuitError('NO_CONNECTION', `Connection ${picked.id} was removed.`)
    }
    if (!canRun(item, picked)) {
      throw new BiscuitError(
        'NO_CONNECTION',
        `${item.name} cannot run with a "${picked.kind}" connection.`,
      )
    }
    if (picked.status === 'needs-reauth') throw needsReauth(picked, 'connect it again.')
    return picked
  }

  async function execute<O>(
    item: Action,
    input: unknown,
    connection: Connection,
    signal?: AbortSignal,
  ): Promise<{ output: O; rateLimit?: RateLimit }> {
    let rateLimit: RateLimit | undefined
    const context = contextFor(connection, signal, limit => {
      rateLimit = limit
    })
    let output: O
    try {
      output = (await item.run(context, input)) as O
    } catch (error) {
      // An action can find a lost grant with no 401: an error body, or its own check.
      if (error instanceof BiscuitError && error.code === 'NEEDS_REAUTH') {
        await markNeedsReauth(connection)
      }
      throw error
    }
    return rateLimit ? { output, rateLimit } : { output }
  }

  async function run<O = unknown>(
    name: string,
    rawInput: unknown,
    caller: Caller,
    runOptions: RunOptions = {},
  ): Promise<RunResult<O>> {
    const tenant = tenantOf(caller)
    const item = action(name)
    const input = rawInput ?? {}
    validateInput(item, input)
    const connection = await pickConnection(item, caller, runOptions.connectionId)

    if (item.risk !== 'read') {
      if (!policy || !isFunction(policy.approveWrite)) {
        throw new BiscuitError(
          'NO_POLICY',
          `${name} is a ${item.risk} action. No policy is set, so it is refused.`,
        )
      }
      const answer = await policy.approveWrite({ action: metaOf(item), input, connection, caller })
      if (answer?.decision === 'ask') {
        const approval = await store.createApproval({
          id: randomUUID(),
          tenant,
          action: item.name,
          input,
          connectionId: connection.id,
          caller,
          risk: item.risk,
          ...(isString(answer.reason) ? { reason: answer.reason } : {}),
          state: 'pending',
          createdAt: now().toISOString(),
        })
        return { status: 'pending', approval }
      }
      if (answer?.decision !== 'run') {
        const reason =
          answer?.decision === 'refuse' && isString(answer.reason)
            ? answer.reason
            : 'no reason given'
        throw new BiscuitError('REFUSED', `The policy refused ${name}: ${reason}`, {
          details: { action: name, reason },
        })
      }
    }

    const done = await execute<O>(item, input, connection, runOptions.signal)
    return { status: 'done', ...done }
  }

  // ── approvals ──

  async function current(approval: Approval): Promise<Approval> {
    if (approval.state !== 'pending') return approval
    if (Date.parse(approval.createdAt) + approvalTtlMs > now().getTime()) return approval
    try {
      return await store.updateApproval(approval.tenant, approval.id, { state: 'expired' })
    } catch (error) {
      // This read was stale: a decision won the race, and the store refused to expire a decided
      // approval. The stored approval is the truth.
      const fresh = await store.getApproval(approval.tenant, approval.id)
      if (!fresh || fresh.tenant !== approval.tenant || fresh.state === 'pending') throw error
      return fresh
    }
  }

  /**
   * Writes a decision. The store allows it only from `pending`. When another process decided
   * first, the store throws: the caller gets `REFUSED`, not the error of the store.
   */
  async function decide(tenant: string, id: string, patch: Partial<Approval>): Promise<Approval> {
    try {
      return await store.updateApproval(tenant, id, patch)
    } catch (error) {
      const fresh = await store.getApproval(tenant, id).catch(() => undefined)
      if (!fresh || fresh.tenant !== tenant || fresh.state === 'pending') throw error
      mustBePending(fresh)
      throw error
    }
  }

  async function approvalOf(caller: Caller, id: string): Promise<Approval> {
    const tenant = tenantOf(caller)
    const approval = await store.getApproval(tenant, id)
    if (!approval || approval.tenant !== tenant) {
      throw new BiscuitError('NOT_FOUND', `Approval ${id} was not found.`)
    }
    return current(approval)
  }

  function mustBePending(approval: Approval): void {
    if (approval.state !== 'pending') {
      throw new BiscuitError(
        'REFUSED',
        `Approval ${approval.id} is ${approval.state}. It cannot be decided again.`,
        {
          details: { approvalId: approval.id, state: approval.state },
        },
      )
    }
  }

  const approvals: BiscuitApprovals = {
    async list(caller, filter) {
      const tenant = tenantOf(caller)
      const all = await store.listApprovals(tenant)
      const out: Approval[] = []
      for (const approval of all) {
        if (approval.tenant !== tenant) continue
        const fresh = await current(approval)
        if (filter?.state === undefined || fresh.state === filter.state) out.push(fresh)
      }
      return out
    },
    get: approvalOf,
    async approve(id, by) {
      const tenant = tenantOf(by)
      if (approving.has(id)) {
        throw new BiscuitError('REFUSED', `Approval ${id} is being decided.`)
      }
      approving.add(id)
      try {
        const approval = await approvalOf(by, id)
        mustBePending(approval)
        // The claim is atomic in the store, so a second process cannot run the action too.
        if (!(await store.claimDelivery(APPROVAL_CLAIM, `${tenant}:${id}`))) {
          throw new BiscuitError('REFUSED', `Approval ${id} was decided already.`)
        }
        const decided = {
          decidedAt: now().toISOString(),
          ...(by.userId === undefined ? {} : { decidedBy: by.userId }),
        }
        await decide(tenant, id, { state: 'approved', ...decided })

        let secrets: string[] = []
        let output: unknown
        try {
          const item = action(approval.action)
          const connection = await store.getConnection(tenant, approval.connectionId)
          if (!connection || connection.tenant !== tenant || connection.status === 'removed') {
            throw new BiscuitError('NO_CONNECTION', `Connection ${approval.connectionId} is gone.`)
          }
          if (connection.connector !== item.connector || !canRun(item, connection)) {
            throw new BiscuitError(
              'NO_CONNECTION',
              `Connection ${connection.id} cannot run ${item.name}.`,
            )
          }
          if (connection.status === 'needs-reauth')
            throw needsReauth(connection, 'connect it again.')
          validateInput(item, approval.input)
          secrets = secretValues(await store.getCredentials(connection.id))
          output = (await execute(item, approval.input, connection)).output
        } catch (error) {
          return await store.updateApproval(tenant, id, {
            state: 'failed',
            error: redact(errorMessage(error), secrets, 500),
          })
        }
        // Outside the `try`: the action ran, so a fault of the store must not say that it failed.
        return await store.updateApproval(tenant, id, { result: output })
      } finally {
        approving.delete(id)
      }
    },
    async reject(id, by, reason) {
      const tenant = tenantOf(by)
      const approval = await approvalOf(by, id)
      mustBePending(approval)
      if (approving.has(id) || !(await store.claimDelivery(APPROVAL_CLAIM, `${tenant}:${id}`))) {
        throw new BiscuitError('REFUSED', `Approval ${id} was decided already.`)
      }
      return decide(tenant, id, {
        state: 'rejected',
        decidedAt: now().toISOString(),
        ...(by.userId === undefined ? {} : { decidedBy: by.userId }),
        ...(reason === undefined ? {} : { error: reason.slice(0, 500) }),
      })
    },
  }

  // ── mirror queries ──

  async function visibilityOf(query: Query, caller: Caller): Promise<Visibility> {
    tenantOf(caller)
    if (!policy || !isFunction(policy.filterQuery)) {
      if (mode === 'development') return {}
      throw new BiscuitError('NO_POLICY', 'No policy is set, so the query is refused.')
    }
    const answer = await policy.filterQuery(query, caller)
    if (!isPlainObject(answer)) {
      throw new BiscuitError('REFUSED', 'The policy refused the query.')
    }
    return answer
  }

  async function runQuery(query: Query, caller: Caller): Promise<QueryPage> {
    const tenant = tenantOf(caller)
    const visibility = await visibilityOf(query, caller)
    const page = await store.query(tenant, query, visibility)
    // A second check: no row of another tenant leaves, whatever the store did.
    const records = page.records.filter(record => record.tenant === tenant)
    return page.cursor === undefined ? { records } : { records, cursor: page.cursor }
  }

  async function getRecord(ref: RecordRef, caller: Caller): Promise<StoredRecord | undefined> {
    const page = await runQuery(
      { connectors: [ref.connector], type: ref.type, ids: [ref.id], limit: 1 },
      caller,
    )
    return page.records.find(record => sameRef(record, ref))
  }

  async function linksOf(ref: RecordRef, caller: Caller): Promise<readonly Link[]> {
    const tenant = tenantOf(caller)
    if (!(await getRecord(ref, caller))) return []
    const all = await store.links(tenant, ref)
    // Only a link whose other end the caller can see.
    const groups = new Map<string, { connector: string; type: string; ids: Set<string> }>()
    for (const link of all) {
      const other = sameRef(link.from, ref) ? link.to : link.from
      const key = JSON.stringify([other.connector, other.type])
      const group = groups.get(key) ?? {
        connector: other.connector,
        type: other.type,
        ids: new Set(),
      }
      group.ids.add(other.id)
      groups.set(key, group)
    }
    const seen = new Set<string>([refKey(ref)])
    for (const group of groups.values()) {
      const ids = [...group.ids]
      for (let start = 0; start < ids.length; start += 100) {
        const page = await runQuery(
          {
            connectors: [group.connector],
            type: group.type,
            ids: ids.slice(start, start + 100),
            limit: 100,
          },
          caller,
        ).catch(error => {
          if (error instanceof BiscuitError && error.code === 'REFUSED') return { records: [] }
          throw error
        })
        for (const record of page.records) seen.add(refKey(record))
      }
    }
    return all.filter(link => seen.has(refKey(link.from)) && seen.has(refKey(link.to)))
  }

  // ── connections ──

  function pickAuth(
    connector: Connector,
    wanted: { kind?: ConnectionKind; authIndex?: number },
    usable: (spec: AuthSpec) => boolean,
  ): { spec: AuthSpec; index: number } {
    if (wanted.authIndex !== undefined) {
      const spec = connector.auth[wanted.authIndex]
      if (!spec || !usable(spec) || (wanted.kind !== undefined && spec.kind !== wanted.kind)) {
        throw new BiscuitError(
          'INVALID_INPUT',
          `Connector "${connector.id}" has no such auth at index ${wanted.authIndex}.`,
        )
      }
      return { spec, index: wanted.authIndex }
    }
    const index = connector.auth.findIndex(
      spec => usable(spec) && (wanted.kind === undefined || spec.kind === wanted.kind),
    )
    const spec = connector.auth[index]
    if (!spec) {
      throw new BiscuitError(
        'INVALID_INPUT',
        `Connector "${connector.id}" has no auth of that kind for this flow.`,
      )
    }
    return { spec, index }
  }

  async function saveConnection(
    connector: Connector,
    spec: AuthSpec,
    authIndex: number,
    owner: { tenant: string; userId?: string },
    identity: Identity,
    secret: Credentials,
    grantedScopes?: readonly string[],
  ): Promise<Connection> {
    if (!isString(identity?.account) || identity.account === '') {
      throw new BiscuitError('UPSTREAM', `Connector "${connector.id}" could not read the account.`)
    }
    if (spec.kind === 'user' && owner.userId === undefined) {
      throw new BiscuitError('INVALID_INPUT', 'A user connection needs a caller with a userId.')
    }
    const userId = spec.kind === 'user' ? owner.userId : undefined
    const scopes = [
      ...(identity.scopes ?? grantedScopes ?? (spec.type === 'oauth2' ? spec.scopes : [])),
    ]
    const existing = (await store.listConnections(owner.tenant, { connector: connector.id })).find(
      connection =>
        connection.tenant === owner.tenant &&
        connection.kind === spec.kind &&
        connection.account === identity.account &&
        connection.userId === userId &&
        connection.status !== 'removed',
    )
    if (existing) {
      // A reconnect: the same grant with new credentials.
      await store.setCredentials(existing.id, secret)
      return store.updateConnection(owner.tenant, existing.id, {
        status:
          existing.status === 'needs-reauth' || existing.status === 'connecting'
            ? 'live'
            : existing.status,
        scopes,
        meta: { ...existing.meta, ...identity.meta, authIndex },
        ...(identity.accountLabel === undefined ? {} : { accountLabel: identity.accountLabel }),
      })
    }
    return store.createConnection(
      {
        id: randomUUID(),
        tenant: owner.tenant,
        connector: connector.id,
        kind: spec.kind,
        ...(userId === undefined ? {} : { userId }),
        account: identity.account,
        ...(identity.accountLabel === undefined ? {} : { accountLabel: identity.accountLabel }),
        status: (connector.sync?.length ?? 0) > 0 ? 'backfill' : 'live',
        scopes,
        meta: { ...identity.meta, authIndex },
      },
      secret,
    )
  }

  function stateSecret(): string {
    if (!isString(options.stateSecret) || options.stateSecret.length < 16) {
      throw new BiscuitError(
        'CONFIG',
        'Set stateSecret (16 characters or more) to use the connect flow.',
      )
    }
    return options.stateSecret
  }

  async function ownedConnection(caller: Caller, id: string): Promise<Connection> {
    const tenant = tenantOf(caller)
    const connection = await store.getConnection(tenant, id)
    if (!connection || connection.tenant !== tenant) {
      throw new BiscuitError('NOT_FOUND', `Connection ${id} was not found.`)
    }
    return connection
  }

  const connections: BiscuitConnections = {
    async list(caller, filter) {
      const tenant = tenantOf(caller)
      const all = await store.listConnections(tenant, filter)
      return all.filter(connection => connection.tenant === tenant)
    },
    get: ownedConnection,
    async start(connectorId, start) {
      const tenant = tenantOf(start.caller)
      const secret = stateSecret()
      const connector = connectorOf(connectorId)
      if (!isString(start.redirectUri) || start.redirectUri === '') {
        throw new BiscuitError('INVALID_INPUT', 'redirectUri is missing.')
      }
      const { spec, index } = pickAuth(
        connector,
        start,
        candidate =>
          candidate.type === 'oauth2' ||
          (candidate.type === 'custom' && isFunction(candidate.startUrl)),
      )
      if (spec.kind === 'user' && start.caller.userId === undefined) {
        throw new BiscuitError('INVALID_INPUT', 'A user connection needs a caller with a userId.')
      }
      const own = connectionSettings(start.settings)
      const context = authContext(connector, start.redirectUri, own)
      const pkce = spec.type === 'oauth2' && spec.pkce ? pkcePair() : undefined
      const state = signState(
        secret,
        {
          tenant,
          ...(start.caller.userId === undefined ? {} : { userId: start.caller.userId }),
          connector: connector.id,
          authIndex: index,
          ...(pkce ? { verifier: pkce.verifier } : {}),
          ...(own ? { settings: own } : {}),
        },
        now(),
      )
      if (spec.type === 'custom') {
        return { url: spec.startUrl?.(context, state) ?? '', state }
      }
      if (spec.type !== 'oauth2')
        throw new BiscuitError('INVALID_INPUT', 'This auth has no connect flow.')
      const url = new URL(spec.authorizeUrl)
      for (const [key, value] of Object.entries(spec.extraAuthorizeParams ?? {})) {
        url.searchParams.set(key, value)
      }
      url.searchParams.set('response_type', 'code')
      url.searchParams.set('client_id', await context.secret('clientId'))
      url.searchParams.set('redirect_uri', start.redirectUri)
      if (spec.scopes.length > 0) {
        url.searchParams.set('scope', spec.scopes.join(spec.scopeSeparator ?? ' '))
      }
      url.searchParams.set('state', state)
      if (pkce) {
        url.searchParams.set('code_challenge', pkce.challenge)
        url.searchParams.set('code_challenge_method', 'S256')
      }
      return { url: url.toString(), state }
    },
    async complete(connectorId, params, complete) {
      const connector = connectorOf(connectorId)
      const payload = verifyState(stateSecret(), params.state, now())
      if (payload.connector !== connector.id) {
        throw new BiscuitError('INVALID_INPUT', 'The OAuth state is for another connector.')
      }
      tenantOf({ tenant: payload.tenant })
      const spec = connector.auth[payload.authIndex]
      if (!spec || spec.type === 'token') {
        throw new BiscuitError('INVALID_INPUT', 'The OAuth state names an auth that is gone.')
      }
      if (isString(params.error) && params.error !== '') {
        throw new BiscuitError(
          'REFUSED',
          `The service did not grant access (${tokenError(params)}).`,
        )
      }
      // One use: a replay of the callback does nothing.
      if (!(await store.claimDelivery(STATE_CLAIM, payload.nonce))) {
        throw new BiscuitError('INVALID_INPUT', 'The OAuth state was used already.')
      }
      // The settings of this connection come from the signed state, never from the callback.
      const context = authContext(
        connector,
        complete.redirectUri,
        connectionSettings(payload.settings),
      )
      const owner = {
        tenant: payload.tenant,
        ...(payload.userId === undefined ? {} : { userId: payload.userId }),
      }
      if (spec.type === 'custom') {
        const done = await spec.complete(context, params)
        return saveConnection(
          connector,
          spec,
          payload.authIndex,
          owner,
          done.identity,
          done.credentials,
        )
      }
      if (!isString(params.code) || params.code === '') {
        throw new BiscuitError('INVALID_INPUT', 'The callback has no code.')
      }
      const result = await tokenRequest(connector, spec, context, {
        grant_type: 'authorization_code',
        code: params.code,
        redirect_uri: complete.redirectUri,
        ...(payload.verifier === undefined ? {} : { code_verifier: payload.verifier }),
      })
      if (!result.ok) {
        throw new BiscuitError(
          'UPSTREAM',
          `The token exchange of connector "${connector.id}" failed (${tokenError(result.token)}).`,
          { status: result.status },
        )
      }
      const secret = tokenCredentials(spec, result.token, now())
      const identity = await spec.identify(context, result.token)
      const granted = isString(result.token.scope)
        ? result.token.scope.split(/[\s,]+/).filter(Boolean)
        : undefined
      return saveConnection(connector, spec, payload.authIndex, owner, identity, secret, granted)
    },
    async createWithToken(connectorId, create) {
      const tenant = tenantOf(create.caller)
      const connector = connectorOf(connectorId)
      const { spec, index } = pickAuth(
        connector,
        { kind: create.kind },
        candidate => candidate.type === 'token',
      )
      if (spec.type !== 'token')
        throw new BiscuitError('INVALID_INPUT', 'This auth takes no token.')
      if (!isPlainObject(create.credentials)) {
        throw new BiscuitError('INVALID_INPUT', 'credentials is missing.')
      }
      const identity = await spec.identify(
        authContext(connector, '', connectionSettings(create.settings)),
        create.credentials,
      )
      return saveConnection(
        connector,
        spec,
        index,
        { tenant, ...(create.caller.userId === undefined ? {} : { userId: create.caller.userId }) },
        identity,
        create.credentials,
      )
    },
    async remove(caller, id) {
      const connection = await ownedConnection(caller, id)
      await store.removeConnection(connection.tenant, connection.id)
    },
    credentials(connection) {
      return credentialsOf(connection)
    },
  }

  // ── webhooks and changes ──

  /** The scope of the copy that this connection holds, for each ref the store has. */
  async function scopesBefore(
    connection: Connection,
    refs: readonly RecordRef[],
  ): Promise<Map<string, string>> {
    const scopes = new Map<string, string>()
    const groups = new Map<string, { connector: string; type: string; ids: string[] }>()
    for (const ref of refs) {
      const key = JSON.stringify([ref.connector, ref.type])
      const group = groups.get(key) ?? { connector: ref.connector, type: ref.type, ids: [] }
      group.ids.push(ref.id)
      groups.set(key, group)
    }
    for (const group of groups.values()) {
      for (let start = 0; start < group.ids.length; start += 100) {
        // Best effort: a store that cannot answer leaves the scope absent. The delete still runs.
        const page = await store
          .query(
            connection.tenant,
            {
              connectors: [group.connector],
              type: group.type,
              ids: group.ids.slice(start, start + 100),
              limit: 100,
            },
            { connections: [connection.id] },
          )
          .catch(() => undefined)
        for (const record of page?.records ?? []) {
          if (record.scope !== undefined) scopes.set(refKey(record), record.scope)
        }
      }
    }
    return scopes
  }

  async function apply(connection: Connection, changes: readonly Change[]): Promise<void> {
    const tenant = tenantOf({ tenant: connection.tenant })
    const connector = connectorOf(connection.connector)
    const resolved: Change[] = []
    let context: SyncContext | undefined
    for (const change of changes) {
      const ref = change.op === 'upsert' ? change.record : change.ref
      if (ref.connector !== connector.id) {
        throw new BiscuitError(
          'INVALID_INPUT',
          `A change of "${ref.connector}" cannot go through a "${connector.id}" connection.`,
        )
      }
      if (change.op !== 'refetch') {
        resolved.push(change)
        continue
      }
      const resource = connector.sync?.find(
        candidate => isFunction(candidate.fetch) && candidate.types.includes(change.ref.type),
      )
      // With no way to read it again, the change is dropped. The next poll gets the record.
      if (!resource?.fetch) continue
      context ??= contextFor(connection)
      const record = await resource.fetch(context, change.ref)
      resolved.push(record ? { op: 'upsert', record } : { op: 'delete', ref: toRef(change.ref) })
    }
    if (resolved.length === 0) return

    const wasDeleted = new Set<string>()
    const doomed = new Map<string, RecordRef>()
    for (const change of resolved) {
      if (change.op === 'refetch') continue
      const ref = change.op === 'delete' ? change.ref : change.record
      const key = refKey(ref)
      if (change.op === 'delete' || change.record.deleted) {
        wasDeleted.add(key)
        doomed.set(key, toRef(ref))
      } else {
        wasDeleted.delete(key)
      }
    }
    // The scope of each record that a change can remove, read before the store forgets it.
    const scopes = await scopesBefore(connection, [...doomed.values()])
    for (const change of resolved) {
      // A tombstone can still state its scope, when the store never had the record.
      if (change.op !== 'upsert' || !change.record.deleted) continue
      const key = refKey(change.record)
      if (!scopes.has(key) && change.record.scope !== undefined) {
        scopes.set(key, change.record.scope)
      }
    }

    const changed = await store.applyChanges(connection, resolved)
    const records: StoredRecord[] = []
    const deleted: RecordRef[] = []
    const removed: RemovedRecord[] = []
    for (const ref of changed) {
      const record = wasDeleted.has(refKey(ref)) ? undefined : await store.getRecord(tenant, ref)
      if (record && !record.deleted) {
        records.push(record)
        continue
      }
      const scope = scopes.get(refKey(ref))
      deleted.push(toRef(ref))
      removed.push({
        ref: toRef(ref),
        ...(scope === undefined ? {} : { scope }),
        connectionId: connection.id,
      })
    }
    if (records.length === 0 && deleted.length === 0) return

    await linkRecords({
      store,
      connectors: connectors.values(),
      personRules,
      tenant,
      records: records as readonly MirrorRecord[],
      deleted,
    })

    let failure: { error: unknown } | undefined
    for (const listener of [...listeners]) {
      try {
        await listener({ tenant, connection, records, deleted, removed })
      } catch (error) {
        failure ??= { error }
      }
    }
    if (failure) throw failure.error
  }

  async function webhook(connectorId: string, request: WebhookRequest): Promise<WebhookResponse> {
    const connector = connectors.get(connectorId)
    const spec = connector?.webhooks
    if (!connector || !spec) return { status: 404, body: 'Not found' }

    let verified: Awaited<ReturnType<typeof spec.verify>>
    try {
      verified = await spec.verify(request, authContext(connector))
    } catch (error) {
      if (error instanceof BiscuitError && error.code === 'WEBHOOK_SIGNATURE') {
        return { status: 401, body: 'Invalid signature' }
      }
      // Nothing was verified, so nothing is applied.
      return { status: 500, body: 'The webhook could not be verified' }
    }
    if (verified?.response) return verified.response

    // An empty id is no id: the store refuses it, and it cannot tell two deliveries apart.
    const deliveryId = spec.deliveryId?.(request) || undefined
    if (deliveryId !== undefined && !(await store.claimDelivery(connector.id, deliveryId))) {
      return { status: 200, body: 'Duplicate delivery' }
    }
    try {
      const account = spec.account(request)
      if (account === undefined) return { status: 200, body: 'Ignored' }
      const found = await store.findConnections(connector.id, account)
      const targets = found.filter(
        connection =>
          connection.connector === connector.id &&
          connection.account === account &&
          connection.status !== 'removed',
      )
      for (const connection of targets) {
        const changes = await spec.changes(request, contextFor(connection))
        if (isArray(changes) && changes.length > 0) await apply(connection, changes)
      }
      return { status: 200, body: targets.length > 0 ? 'OK' : 'No connection' }
    } catch {
      // The service sends it again. The claim is released, when the store can do that.
      if (deliveryId !== undefined) {
        await store.releaseDelivery?.(connector.id, deliveryId).catch(() => undefined)
      }
      return { status: 500, body: 'The webhook failed' }
    }
  }

  // `isNumber` guards the one numeric option, so a bad value fails at start, not at the first approval.
  if (options.approvalTtlSeconds !== undefined && !isNumber(options.approvalTtlSeconds)) {
    throw new BiscuitError('CONFIG', 'approvalTtlSeconds must be a number.')
  }

  return {
    connectors,
    store,
    mode,
    action,
    actions,
    run,
    approvals,
    query: runQuery,
    visibility: visibilityOf,
    get: getRecord,
    links: linksOf,
    connections,
    http: connection => httpFor(connection),
    context: (connection, signal) => contextFor(connection, signal),
    webhook,
    apply,
    onChange(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
