// The connect flows: OAuth, an install page of a service, and a pasted token.
import { randomUUID } from 'node:crypto'
import { isFunction, isPlainObject, isString } from '@sindresorhus/is'
import type { BiscuitConnections, StartOptions } from './biscuit.js'
import { BiscuitError } from './errors.js'
import type { Grants } from './grants.js'
import { connectionSettings, tenantOf, type Runtime } from './runtime.js'
import { pkcePair, signState, verifyState, type StatePayload } from './state.js'
import { tokenCredentials, tokenError, tokenRequest } from './tokens.js'
import type {
  AuthContext,
  AuthSpec,
  Caller,
  Connection,
  ConnectionKind,
  Connector,
  Credentials,
  CustomAuthSpec,
  Identity,
  OAuth2Spec,
} from './types.js'

const STATE_CLAIM = 'biscuit.oauth-state'

/** The person or the tenant that gets the connection. */
interface Owner {
  readonly tenant: string
  readonly userId?: string
}

function ownerOf({ userId }: { userId?: string }, tenant: string): Owner {
  return { tenant, ...(userId === undefined ? {} : { userId }) }
}

function pickAuth(
  connector: Connector,
  wanted: { kind?: ConnectionKind; authIndex?: number },
  usable: (spec: AuthSpec) => boolean,
): { spec: AuthSpec; index: number } {
  const fits = (spec: AuthSpec): boolean =>
    usable(spec) && (wanted.kind === undefined || spec.kind === wanted.kind)
  if (wanted.authIndex !== undefined) {
    const spec = connector.auth[wanted.authIndex]
    if (!spec || !fits(spec)) {
      throw new BiscuitError(
        'INVALID_INPUT',
        `Connector "${connector.id}" has no such auth at index ${wanted.authIndex}.`,
      )
    }
    return { spec, index: wanted.authIndex }
  }
  const index = connector.auth.findIndex(fits)
  const spec = connector.auth[index]
  if (!spec) {
    throw new BiscuitError(
      'INVALID_INPUT',
      `Connector "${connector.id}" has no auth of that kind for this flow.`,
    )
  }
  return { spec, index }
}

/** `true` for an auth with a page that the browser goes to. */
function hasPage(spec: AuthSpec): boolean {
  return spec.type === 'oauth2' || (spec.type === 'custom' && isFunction(spec.startUrl))
}

/** The URL of the page where a person gives access. */
async function authorizeUrl(
  spec: OAuth2Spec,
  context: AuthContext,
  state: string,
  challenge: string | undefined,
): Promise<string> {
  const url = new URL(spec.authorizeUrl)
  for (const [key, value] of Object.entries(spec.extraAuthorizeParams ?? {})) {
    url.searchParams.set(key, value)
  }
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', await context.secret('clientId'))
  url.searchParams.set('redirect_uri', context.redirectUri)
  if (spec.scopes.length > 0) {
    url.searchParams.set('scope', spec.scopes.join(spec.scopeSeparator ?? ' '))
  }
  url.searchParams.set('state', state)
  if (challenge !== undefined) {
    url.searchParams.set('code_challenge', challenge)
    url.searchParams.set('code_challenge_method', 'S256')
  }
  return url.toString()
}

/** The page that the browser goes to. An own flow has no fixed parameters. */
async function pageUrl(
  spec: AuthSpec,
  context: AuthContext,
  state: string,
  challenge: string | undefined,
): Promise<string> {
  if (spec.type === 'oauth2') return authorizeUrl(spec, context, state, challenge)
  return (spec.type === 'custom' && spec.startUrl?.(context, state)) || ''
}

/** What a service says about a grant. */
interface Granted {
  readonly identity: Identity
  readonly credentials: Credentials
  readonly scopes?: readonly string[]
}

/** Reads the account and the credentials that an own flow gives. */
async function ownFlow(
  spec: CustomAuthSpec,
  context: AuthContext,
  params: Readonly<Record<string, string>>,
): Promise<Granted> {
  const { identity, credentials } = await spec.complete(context, params)
  return { identity, credentials }
}

/** Trades the code of the callback for a token, and reads the account. */
async function exchangeCode(
  { now }: Runtime,
  { connector, spec, context }: { connector: Connector; spec: OAuth2Spec; context: AuthContext },
  code: string | undefined,
  verifier: string | undefined,
): Promise<Granted> {
  if (!isString(code) || code === '') {
    throw new BiscuitError('INVALID_INPUT', 'The callback has no code.')
  }
  const { ok, status, token } = await tokenRequest(connector, spec, context, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: context.redirectUri,
    ...(verifier === undefined ? {} : { code_verifier: verifier }),
  })
  if (!ok) {
    throw new BiscuitError(
      'UPSTREAM',
      `The token exchange of connector "${connector.id}" failed (${tokenError(token)}).`,
      { status },
    )
  }
  const credentials = tokenCredentials(spec, token, now())
  const identity = await spec.identify(context, token)
  if (!isString(token.scope)) return { identity, credentials }
  return { identity, credentials, scopes: token.scope.split(/[\s,]+/).filter(Boolean) }
}

/** Throws when the account or the person of a new grant is not known. */
function mustHaveOwner(
  connector: Connector,
  { kind }: AuthSpec,
  { userId }: Owner,
  identity: Identity | undefined,
): void {
  if (!isString(identity?.account) || identity.account === '') {
    throw new BiscuitError('UPSTREAM', `Connector "${connector.id}" could not read the account.`)
  }
  if (kind === 'user' && userId === undefined) {
    throw new BiscuitError('INVALID_INPUT', 'A user connection needs a caller with a userId.')
  }
}

/** The scopes of the grant: from the account, else from the token, else the ones of the auth. */
function scopesOf(spec: AuthSpec, { identity, scopes }: Granted): string[] {
  return [...(identity.scopes ?? scopes ?? (spec.type === 'oauth2' ? spec.scopes : []))]
}

/** A connection that waits for a grant is live after it. Each other status stays. */
function statusAfterGrant(status: Connection['status']): Connection['status'] {
  return status === 'needs-reauth' || status === 'connecting' ? 'live' : status
}

export function connectionsOf(runtime: Runtime, { credentialsOf }: Grants): BiscuitConnections {
  const { store, now, connectorOf, authContext, options } = runtime

  /** The connection of the same account, when the owner has one. */
  async function sameGrant(
    connector: Connector,
    { kind }: AuthSpec,
    { tenant, userId }: Owner,
    account: string,
  ): Promise<Connection | undefined> {
    const all = await store.listConnections(tenant, { connector: connector.id })
    return all.find(
      connection =>
        connection.tenant === tenant &&
        connection.kind === kind &&
        connection.account === account &&
        connection.userId === userId &&
        connection.status !== 'removed',
    )
  }

  /** Stores a new connection, or the new grant of one that is there. */
  async function saveConnection(
    connector: Connector,
    { spec, index: authIndex }: { spec: AuthSpec; index: number },
    owner: Owner,
    granted: Granted,
  ): Promise<Connection> {
    const { identity, credentials } = granted
    mustHaveOwner(connector, spec, owner, identity)
    const { tenant } = owner
    const holder = spec.kind === 'user' ? owner : { tenant }
    const scopes = scopesOf(spec, granted)
    const { account, accountLabel } = identity
    const label = accountLabel === undefined ? {} : { accountLabel }
    const existing = await sameGrant(connector, spec, holder, account)
    if (existing) {
      // A reconnect: the same grant with new credentials.
      await store.setCredentials(existing.id, credentials)
      const status = statusAfterGrant(existing.status)
      const meta = { ...existing.meta, ...identity.meta, authIndex }
      return store.updateConnection(tenant, existing.id, { status, scopes, meta, ...label })
    }
    const created = {
      id: randomUUID(),
      connector: connector.id,
      kind: spec.kind,
      ...holder,
      account,
      ...label,
      status: connector.sync?.length ? ('backfill' as const) : ('live' as const),
      scopes,
      meta: { ...identity.meta, authIndex },
    }
    return store.createConnection(created, credentials)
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

  /** Checks the parts of a start that the caller gives. */
  function readStart(connector: Connector, start: StartOptions): { spec: AuthSpec; index: number } {
    if (!isString(start.redirectUri) || start.redirectUri === '') {
      throw new BiscuitError('INVALID_INPUT', 'redirectUri is missing.')
    }
    const picked = pickAuth(connector, start, hasPage)
    if (picked.spec.kind === 'user' && start.caller.userId === undefined) {
      throw new BiscuitError('INVALID_INPUT', 'A user connection needs a caller with a userId.')
    }
    return picked
  }

  /** Checks the state and the auth of a callback, and takes the state one time. */
  async function claimState(
    connector: Connector,
    params: Readonly<Record<string, string>>,
  ): Promise<{ payload: StatePayload; spec: Exclude<AuthSpec, { type: 'token' }> }> {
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
      throw new BiscuitError('REFUSED', `The service did not grant access (${tokenError(params)}).`)
    }
    // One use: a replay of the callback does nothing.
    if (!(await store.claimDelivery(STATE_CLAIM, payload.nonce))) {
      throw new BiscuitError('INVALID_INPUT', 'The OAuth state was used already.')
    }
    return { payload, spec }
  }

  return {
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
      const { spec, index } = readStart(connector, start)
      const own = connectionSettings(start.settings)
      const context = authContext(connector, start.redirectUri, own)
      const pkce = spec.type === 'oauth2' && spec.pkce ? pkcePair() : undefined
      const payload = {
        ...ownerOf(start.caller, tenant),
        connector: connector.id,
        authIndex: index,
        ...(pkce ? { verifier: pkce.verifier } : {}),
        ...(own ? { settings: own } : {}),
      }
      const state = signState(secret, payload, now())
      return { url: await pageUrl(spec, context, state, pkce?.challenge), state }
    },
    async complete(connectorId, params, { redirectUri }) {
      const connector = connectorOf(connectorId)
      const { payload, spec } = await claimState(connector, params)
      // The settings of this connection come from the signed state, never from the callback.
      const own = connectionSettings(payload.settings)
      const context = authContext(connector, redirectUri, own)
      const granted =
        spec.type === 'custom'
          ? await ownFlow(spec, context, params)
          : await exchangeCode(runtime, { connector, spec, context }, params.code, payload.verifier)
      const auth = { spec, index: payload.authIndex }
      return saveConnection(connector, auth, ownerOf(payload, payload.tenant), granted)
    },
    async createWithToken(connectorId, create) {
      const tenant = tenantOf(create.caller)
      const connector = connectorOf(connectorId)
      const auth = pickAuth(connector, { kind: create.kind }, ({ type }) => type === 'token')
      const { spec } = auth
      if (spec.type !== 'token')
        throw new BiscuitError('INVALID_INPUT', 'This auth takes no token.')
      const { credentials } = create
      if (!isPlainObject(credentials)) {
        throw new BiscuitError('INVALID_INPUT', 'credentials is missing.')
      }
      const context = authContext(connector, '', connectionSettings(create.settings))
      const identity = await spec.identify(context, credentials)
      return saveConnection(connector, auth, ownerOf(create.caller, tenant), {
        identity,
        credentials,
      })
    },
    async remove(caller, id) {
      const connection = await ownedConnection(caller, id)
      await store.removeConnection(connection.tenant, connection.id)
    },
    credentials(connection) {
      return credentialsOf(connection)
    },
  }
}
