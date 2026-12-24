// One function for each route of the table.
import {
  BiscuitError,
  type ActionMeta,
  type Caller,
  type Connection,
  type ConnectionKind,
  type Connector,
  type Json,
  type Query,
  type RecordRef,
  type Risk,
} from '@biscuit-ts/core'
import { accessOf } from './access.js'
import { json } from './answers.js'
import type { ActionsPage, ConnectionDetail, ConnectorSummary, SyncStatus } from './api.js'
import { readBytes, readJson } from './bodies.js'
import { callbackUrl, completeFlow, flowOf, pickAuth, startFlow } from './connect-flow.js'
import { openApiDocument } from './openapi.js'
import { HttpError } from './problem.js'
import type { OperationId, Route } from './routes.js'
import { APPROVAL_STATES, RISKS } from './schemas.js'
import type { Setup } from './setup.js'

const DEFAULT_PAGE = 50
const MAX_PAGE = 200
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

export interface Context {
  readonly request: Request
  readonly url: URL
  readonly route: Route
  readonly params: Readonly<Record<string, string>>
  /** Set for each route with `auth: 'caller'`. */
  readonly caller: Caller
  /** Values that must not be in the answer. Each is replaced in an error. */
  readonly redact: string[]
}

export type Operations = Record<OperationId, (context: Context) => Promise<Response>>

function metaOf(action: ActionMeta): ActionMeta {
  const out: Record<string, unknown> = {}
  for (const key of META_KEYS) if (action[key] !== undefined) out[key] = action[key]
  return out as unknown as ActionMeta
}

/** A query parameter. An empty one counts as absent. */
function textParam(url: URL, name: string): string | undefined {
  return url.searchParams.get(name) || undefined
}

function enumParam<T extends string>(url: URL, name: string, values: readonly T[]): T | undefined {
  const value = textParam(url, name)
  if (value === undefined) return undefined
  if (!(values as readonly string[]).includes(value)) {
    throw new HttpError('INVALID_INPUT', `"${name}" must be one of: ${values.join(', ')}.`, {
      errors: [{ path: `/${name}`, message: `Must be one of: ${values.join(', ')}.` }],
    })
  }
  return value as T
}

function limitParam(url: URL): number {
  const text = textParam(url, 'limit')
  if (text === undefined) return DEFAULT_PAGE
  const limit = Number(text)
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE) {
    throw new HttpError('INVALID_INPUT', `"limit" must be a whole number from 1 to ${MAX_PAGE}.`)
  }
  return limit
}

function offsetParam(url: URL): number {
  const text = textParam(url, 'cursor') ?? '0'
  if (!/^\d{1,9}$/.test(text)) throw new HttpError('INVALID_INPUT', '"cursor" is not valid.')
  return Number(text)
}

function recordRef(params: Readonly<Record<string, string>>): RecordRef {
  return {
    connector: params.connector as string,
    type: params.type as string,
    id: params.id as string,
  }
}

function countRisks(actions: readonly ActionMeta[]): Record<Risk, number> {
  const risks: Record<Risk, number> = { read: 0, write: 0, destructive: 0, public: 0 }
  for (const action of actions) risks[action.risk] += 1
  return risks
}

/** How many connections of each connector are not removed. */
function countLive(connections: readonly Connection[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const { connector, status } of connections) {
    if (status !== 'removed') counts.set(connector, (counts.get(connector) ?? 0) + 1)
  }
  return counts
}

function authOf(connector: Connector): ConnectorSummary['auth'] {
  return connector.auth.map((spec, index) => ({
    index,
    type: spec.type,
    kind: spec.kind,
    ...(spec.type === 'oauth2' ? {} : { label: spec.label }),
    flow: flowOf(spec),
  }))
}

function nativeTypesOf(connector: Connector): ConnectorSummary['nativeTypes'] {
  return connector.types.map(({ name, title, shared }) => ({
    name,
    title,
    ...(shared === undefined ? {} : { shared }),
  }))
}

function summaryOf(setup: Setup, connector: Connector, connections: number): ConnectorSummary {
  const { id, name, description, webhooks } = connector
  const auth = authOf(connector)
  return {
    id,
    name,
    ...(description === undefined ? {} : { description }),
    auth,
    actions: connector.actions.length,
    risks: countRisks(connector.actions),
    types: connector.types.length,
    nativeTypes: nativeTypesOf(connector),
    connections,
    webhooks: webhooks !== undefined,
    ...(webhooks ? { webhookUrl: `${setup.apiUrl}/webhooks/${encodeURIComponent(id)}` } : {}),
    ...(auth.some(item => item.flow === 'redirect') ? { callbackUrl: callbackUrl(setup, id) } : {}),
  }
}

type Settings = Record<string, Json>

/** The function of each route. `report` gets each error that an answer hides. */
export function operationsOf(
  setup: Setup,
  report: (error: unknown, request: Request, route: OperationId) => void,
): Operations {
  const { biscuit, maxBodyBytes } = setup
  const access = accessOf(setup)
  const bodyOf = <T>({ request, route }: Context): Promise<T> =>
    readJson<T>(request, route, maxBodyBytes)

  return {
    health: async () => json({ status: 'ok' }),

    openapi: async () => json(openApiDocument({ serverUrl: setup.apiUrl })),

    async listConnectors({ caller }) {
      const counts = countLive(await biscuit.connections.list(caller))
      const connectors = [...biscuit.connectors.values()].map(connector =>
        summaryOf(setup, connector, counts.get(connector.id) ?? 0),
      )
      return json({ connectors })
    },

    async listActions({ url }) {
      const connector = textParam(url, 'connector')
      const risk = enumParam(url, 'risk', RISKS)
      const search = textParam(url, 'search')
      const limit = limitParam(url)
      const offset = offsetParam(url)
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
      const body = await bodyOf<{ input?: unknown; connectionId?: string }>(context)
      const result = await biscuit.run(context.params.name as string, body.input, context.caller, {
        ...(body.connectionId === undefined ? {} : { connectionId: body.connectionId }),
        signal: context.request.signal,
      })
      return json(result, result.status === 'pending' ? 202 : 200)
    },

    async query(context) {
      const query = await bodyOf<Query>(context)
      return json(await biscuit.query(query, context.caller))
    },

    async getRecord({ params, caller }) {
      const record = await biscuit.get(recordRef(params), caller)
      if (!record) throw new BiscuitError('NOT_FOUND', 'No such record.')
      return json({ record })
    },

    getRecordLinks: async ({ params, caller }) =>
      json({ links: await biscuit.links(recordRef(params), caller) }),

    async listApprovals({ url, caller }) {
      const state = enumParam(url, 'state', APPROVAL_STATES)
      const all = await biscuit.approvals.list(caller, state === undefined ? undefined : { state })
      const seen = await Promise.all(all.map(approval => access.canSee(caller, approval)))
      return json({ approvals: all.filter((_approval, index) => seen[index]) })
    },

    getApproval: async ({ params, caller }) =>
      json({ approval: await access.visibleApproval(caller, params.id as string) }),

    async approveApproval({ params, caller }) {
      const id = params.id as string
      await access.mustDecide(caller, id)
      return json({ approval: await biscuit.approvals.approve(id, caller) })
    },

    async rejectApproval(context) {
      const id = context.params.id as string
      await access.mustDecide(context.caller, id)
      const body = await bodyOf<{ reason?: string }>(context)
      return json({ approval: await biscuit.approvals.reject(id, context.caller, body.reason) })
    },

    async listConnections({ url, caller }) {
      const connector = textParam(url, 'connector')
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
      const { request, caller } = context
      const connector = context.params.connector as string
      const { kind, settings } = await bodyOf<{ kind?: ConnectionKind; settings?: Settings }>(
        context,
      )
      const { index, spec } = pickAuth(biscuit, connector, 'redirect', kind)
      await access.mustManage(caller, connector, spec.kind, { operation: 'start' })
      await access.mustAllowSettings(caller, connector, settings)
      return startFlow(setup, request, { caller, connector, authIndex: index, settings })
    },

    completeConnection: ({ request, url, params }) =>
      completeFlow(setup, { request, url, connector: params.connector as string }, error => {
        report(error, request, 'completeConnection')
      }),

    async createConnectionWithToken(context) {
      const { caller } = context
      const connector = context.params.connector as string
      const { token, kind, extra, settings } = await bodyOf<{
        token: string
        kind?: ConnectionKind
        extra?: Record<string, string>
        settings?: Settings
      }>(context)
      context.redact.push(token, ...Object.values(extra ?? {}))
      const { spec } = pickAuth(biscuit, connector, 'token', kind)
      await access.mustManage(caller, connector, spec.kind, { operation: 'token' })
      await access.mustAllowSettings(caller, connector, settings)
      const connection = await biscuit.connections.createWithToken(connector, {
        caller,
        kind: spec.kind,
        credentials: { accessToken: token, ...(extra ? { extra } : {}) },
        ...(settings ? { settings } : {}),
      })
      return json({ connection }, 201)
    },

    async removeConnection({ params, caller }) {
      const connection = await biscuit.connections.get(caller, params.id as string)
      await access.mustManage(caller, connection.connector, connection.kind, {
        operation: 'remove',
        connection,
      })
      await biscuit.connections.remove(caller, connection.id)
      return new Response(null, { status: 204 })
    },

    async receiveWebhook({ request, url, params }) {
      // The bytes go to the connector as they came. `ignoreBOM` keeps a byte order mark.
      const bytes = await readBytes(request, maxBodyBytes)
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
}
