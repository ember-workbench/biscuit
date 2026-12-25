// The credentials of a connection: read them, refresh them, and mark a grant that is lost.
import { isFunction, isNumber } from '@sindresorhus/is'
import { BiscuitError } from './errors.js'
import type { Runtime } from './runtime.js'
import { tokenCredentials, tokenError, tokenRequest } from './tokens.js'
import type {
  AuthContext,
  AuthSpec,
  Connection,
  Connector,
  Credentials,
  OAuth2Spec,
} from './types.js'

const EXPIRY_SKEW_MS = 60_000

export function needsReauth(connection: Connection, why: string): BiscuitError {
  return new BiscuitError('NEEDS_REAUTH', `Connection ${connection.id} needs a new grant: ${why}`, {
    details: { connectionId: connection.id, connector: connection.connector },
  })
}

/** `true` for a fault of the service or of the setup: the next call can try again. */
function isPassing(error: unknown): boolean {
  if (!(error instanceof BiscuitError)) return false
  if (error.code !== 'UPSTREAM' && error.code !== 'CONFIG') return false
  const { status } = error
  return status === undefined || status < 400 || status >= 500 || status === 429
}

/** The auth that made the connection, when it is known. Else each auth of the same kind. */
function specsOf(connector: Connector, connection: Connection): readonly AuthSpec[] {
  const made = connection.meta.authIndex
  const known = isNumber(made) ? connector.auth[made] : undefined
  return known ? [known] : connector.auth.filter(spec => spec.kind === connection.kind)
}

/** The refresh grant of OAuth 2, at the token URL. */
async function oauthRefresh(
  { now }: Runtime,
  { connector, connection, context }: RefreshInput,
  spec: OAuth2Spec,
  current: Credentials & { refreshToken: string },
): Promise<Credentials> {
  const { ok, status, token } = await tokenRequest(connector, spec, context, {
    grant_type: 'refresh_token',
    refresh_token: current.refreshToken,
  })
  if (ok) return tokenCredentials(spec, token, now(), current)
  if (status >= 500 || status === 429) {
    throw new BiscuitError('UPSTREAM', `The token refresh of connector "${connector.id}" failed.`, {
      status,
    })
  }
  throw needsReauth(connection, `the refresh was refused (${tokenError(token)}).`)
}

interface RefreshInput {
  readonly connector: Connector
  readonly connection: Connection
  readonly context: AuthContext
  readonly specs: readonly AuthSpec[]
}

const canRefresh = ({ refreshToken }: Credentials): boolean => refreshToken !== undefined

/** New credentials, from the first auth that can refresh. */
async function newCredentials(
  runtime: Runtime,
  input: RefreshInput,
  current: Credentials,
): Promise<Credentials> {
  const { connection, context, specs } = input
  const oauth = specs.find(
    (spec): spec is OAuth2Spec =>
      spec.type === 'oauth2' && (isFunction(spec.refresh) || canRefresh(current)),
  )
  if (oauth?.refresh) return oauth.refresh(context, current)
  if (oauth) {
    return oauthRefresh(runtime, input, oauth, current as Credentials & { refreshToken: string })
  }
  const custom = specs.find(spec => spec.type === 'custom' && isFunction(spec.refresh))
  if (custom?.type === 'custom' && custom.refresh) {
    return custom.refresh(context, connection, current)
  }
  throw needsReauth(connection, 'the token is not valid and cannot be refreshed.')
}

export interface Grants {
  /** Sets the status `needs-reauth`. It never throws. */
  markNeedsReauth(connection: Connection): Promise<void>
  /** The credentials. An expired one is refreshed, and `refresh: true` always refreshes. */
  credentialsOf(connection: Connection, request?: { refresh?: boolean }): Promise<Credentials>
}

export function grantsOf(runtime: Runtime): Grants {
  const { store, now, fetch: doFetch } = runtime
  const refreshing = new Map<string, Promise<Credentials>>()

  async function markNeedsReauth(connection: Connection): Promise<void> {
    try {
      await store.updateConnection(connection.tenant, connection.id, { status: 'needs-reauth' })
    } catch {
      // The connection is gone. The caller still gets NEEDS_REAUTH.
    }
  }

  /** The context of a refresh. A network that is down is not a lost grant, whoever calls it. */
  function refreshContext(connector: Connector): AuthContext {
    return {
      ...runtime.authContext(connector),
      fetch: async (input, init) => {
        try {
          const response = await doFetch(input, init)
          // Reads a copy of the body to its end: a refresh function can miss a body that breaks.
          await response.clone().arrayBuffer()
          return response
        } catch {
          throw new BiscuitError(
            'UPSTREAM',
            `The refresh of connector "${connector.id}" gave no response.`,
          )
        }
      },
    }
  }

  /** The grant works again. The old status stays when the store cannot write. */
  async function markLive({ id, tenant, status }: Connection): Promise<void> {
    if (status !== 'needs-reauth') return
    await store.updateConnection(tenant, id, { status: 'live' }).catch(() => undefined)
  }

  async function refresh(
    connection: Connection,
    current: Credentials | undefined,
  ): Promise<Credentials> {
    const connector = runtime.connectorOf(connection.connector)
    if (!current) {
      await markNeedsReauth(connection)
      throw needsReauth(connection, 'it has no credentials.')
    }
    const context = refreshContext(connector)
    const input = { connector, connection, context, specs: specsOf(connector, connection) }
    let next: Credentials
    try {
      next = await newCredentials(runtime, input, current)
    } catch (error) {
      if (isPassing(error)) throw error
      await markNeedsReauth(connection)
      if (error instanceof BiscuitError && error.code === 'NEEDS_REAUTH') throw error
      throw needsReauth(connection, 'the refresh failed.')
    }
    await store.setCredentials(connection.id, next)
    await markLive(connection)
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

  /** `true` when the token ends now or in the next minute. */
  function isExpired({ expiresAt }: Credentials): boolean {
    const expires = expiresAt === undefined ? Number.NaN : Date.parse(expiresAt)
    return !Number.isNaN(expires) && expires - EXPIRY_SKEW_MS <= now().getTime()
  }

  return {
    markNeedsReauth,

    async credentialsOf(connection, request = {}) {
      const current = await store.getCredentials(connection.id)
      if (request.refresh || !current || isExpired(current)) return refreshOnce(connection, current)
      return current
    },
  }
}
