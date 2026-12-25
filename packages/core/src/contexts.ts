// The HTTP client and the context that an action or a sync resource gets.
import { BiscuitError } from './errors.js'
import type { Grants } from './grants.js'
import { createHttpClient } from './http.js'
import type { Runtime } from './runtime.js'
import type { Connection, HttpClient, RateLimit, SyncContext } from './types.js'

export interface Contexts {
  httpFor(connection: Connection, onRateLimit?: (rateLimit: RateLimit) => void): HttpClient
  contextFor(
    connection: Connection,
    signal?: AbortSignal,
    onRateLimit?: (rateLimit: RateLimit) => void,
  ): SyncContext
}

export function contextsOf(
  { connectorOf, settingsOf, store, options, fetch, now }: Runtime,
  { credentialsOf, markNeedsReauth }: Grants,
): Contexts {
  function httpFor(
    connection: Connection,
    onRateLimit?: (rateLimit: RateLimit) => void,
  ): HttpClient {
    const connector = connectorOf(connection.connector)
    const client = createHttpClient({
      connector,
      connection,
      credentials: request => credentialsOf(connection, request),
      fetch,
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

  return { httpFor, contextFor }
}
