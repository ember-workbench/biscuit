// The OAuth and install flows: the start, and the callback that the browser comes back to.
import {
  BiscuitError,
  type Biscuit,
  type Caller,
  type Connector,
  type AuthSpec,
  type Connection,
  type ConnectionKind,
  type Json,
} from '@biscuit-ts/core'
import is from '@sindresorhus/is'
import { cookieHeaders, json } from './answers.js'
import type { ConnectResult } from './handler.js'
import { HttpError, toProblem } from './problem.js'
import type { SessionBinding } from './session.js'
import type { Setup } from './setup.js'

export function flowOf(spec: AuthSpec): 'redirect' | 'token' | 'none' {
  if (spec.type === 'oauth2') return 'redirect'
  if (spec.type === 'token') return 'token'
  return spec.startUrl ? 'redirect' : 'none'
}

function connectorOf(biscuit: Biscuit, id: string): Connector {
  const connector = biscuit.connectors.get(id)
  if (!connector) throw new BiscuitError('NOT_FOUND', `No connector "${id}".`)
  return connector
}

/** The first auth of the connector for this flow. */
export function pickAuth(
  biscuit: Biscuit,
  connectorId: string,
  flow: 'redirect' | 'token',
  kind: ConnectionKind | undefined,
): { index: number; spec: AuthSpec } {
  const { auth } = connectorOf(biscuit, connectorId)
  const index = auth.findIndex(
    spec => flowOf(spec) === flow && (kind === undefined || spec.kind === kind),
  )
  const spec = auth[index]
  if (!spec) {
    throw new BiscuitError(
      'INVALID_INPUT',
      `Connector "${connectorId}" has no auth of that kind for this flow.`,
    )
  }
  return { index, spec }
}

export function callbackUrl({ apiUrl }: Setup, connector: string): string {
  return `${apiUrl}/connections/${encodeURIComponent(connector)}/callback`
}

function sessionFor({ session }: Setup): SessionBinding {
  if (!session) {
    throw new BiscuitError('CONFIG', 'OAuth needs `sessionSecret` or `session` hooks.')
  }
  return session
}

/** Starts the flow. The answer holds the URL of the service, and the cookies of the session. */
export async function startFlow(
  setup: Setup,
  request: Request,
  start: {
    readonly caller: Caller
    readonly connector: string
    readonly authIndex: number
    readonly settings: Record<string, Json> | undefined
  },
): Promise<Response> {
  const session = sessionFor(setup)
  const { caller, connector, authIndex, settings } = start
  const { url, state } = await setup.biscuit.connections.start(connector, {
    caller,
    redirectUri: callbackUrl(setup, connector),
    authIndex,
    ...(settings ? { settings } : {}),
  })
  const cookies = await session.save(request, { connector, state, caller })
  return json({ url }, 200, cookieHeaders(cookies))
}

/** Where the browser goes next. `undefined`: the callback answers JSON. */
function nextLocation({ options, publicBase }: Setup, result: ConnectResult): string | undefined {
  const target = options.afterConnect
  if (target === undefined) return undefined
  if (is.function(target)) return new URL(target(result), `${publicBase}/`).toString()
  const url = new URL(target, `${publicBase}/`)
  url.searchParams.set('connector', result.connector)
  if (result.connectionId !== undefined) url.searchParams.set('connection', result.connectionId)
  if (result.error !== undefined) url.searchParams.set('error', result.error)
  return url.toString()
}

function redirect(location: string, cookies: readonly string[]): Response {
  const headers = cookieHeaders(cookies)
  headers.set('location', location)
  return new Response(null, { status: 303, headers })
}

/** Checks that this browser started the flow, and forgets the state. Returns the cookies. */
async function closeSession(
  setup: Setup,
  request: Request,
  connector: string,
  state: string | undefined,
): Promise<readonly string[]> {
  if (!is.nonEmptyString(state)) {
    throw new BiscuitError('INVALID_INPUT', 'The callback has no state.')
  }
  const session = sessionFor(setup)
  const caller = await setup.options.authenticate(request)
  const verdict = await session.check(request, connector, state, caller)
  if (verdict !== 'ok') {
    throw new HttpError('SESSION_MISMATCH', 'This browser did not start the flow.')
  }
  // The state is used one time, so the cookie goes away with it.
  return session.clear(request, connector)
}

/** The callback of a flow. `report` gets each error that the redirect hides. */
export async function completeFlow(
  setup: Setup,
  { request, url, connector }: { request: Request; url: URL; connector: string },
  report: (error: unknown) => void,
): Promise<Response> {
  let cookies: readonly string[] = []
  try {
    sessionFor(setup)
    connectorOf(setup.biscuit, connector)
    const query = Object.fromEntries(url.searchParams)
    cookies = await closeSession(setup, request, connector, query.state)
    const connection: Connection = await setup.biscuit.connections.complete(connector, query, {
      redirectUri: callbackUrl(setup, connector),
    })
    const location = nextLocation(setup, { connector, connectionId: connection.id })
    if (location === undefined) return json({ connection }, 200, cookieHeaders(cookies))
    return redirect(location, cookies)
  } catch (error) {
    // Only the code goes in the URL. A message of a service stays on the server.
    const { problem } = toProblem(error, setup.now)
    const location = nextLocation(setup, { connector, error: problem.code.toLowerCase() })
    // With no `afterConnect`, the caller of this function writes the problem.
    if (location === undefined) throw error
    report(error)
    return redirect(location, cookies)
  }
}
