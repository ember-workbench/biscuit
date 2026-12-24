// The one route table. The handler matches requests with it, and `openApiDocument()` is made
// from it. A route that is not here does not exist.
import type { JsonSchema } from '@biscuit-ts/core'
import {
  APPROVAL_STATES,
  querySchema,
  rejectBodySchema,
  responses,
  RISKS,
  runBodySchema,
  startBodySchema,
  tokenBodySchema,
} from './schemas.js'

/**
 * Who can call a route.
 * - `caller`: `authenticate` must return a caller.
 * - `none`: public.
 * - `signature`: the service signs the request. The connector checks the signature.
 * - `session`: the signed OAuth `state`, and the browser that started the flow.
 */
export type RouteAuth = 'caller' | 'none' | 'signature' | 'session'

export interface RouteParam {
  readonly name: string
  readonly in: 'path' | 'query'
  readonly description: string
  readonly schema?: JsonSchema
}

export interface RouteResponse {
  readonly description: string
  readonly schema?: JsonSchema
  /** Default `application/json`. */
  readonly contentType?: string
}

export interface RouteDefinition {
  /** The operation id. The client has one method for each. */
  readonly id: string
  readonly method: 'GET' | 'POST' | 'DELETE'
  /** Relative to the base path, with `{name}` parts. */
  readonly path: string
  readonly tag: string
  readonly summary: string
  readonly description?: string
  readonly auth: RouteAuth
  readonly params?: readonly RouteParam[]
  /** The JSON body. `raw: true`: the handler reads the bytes and does not parse them. */
  readonly body?: { readonly schema?: JsonSchema; readonly required?: boolean; readonly raw?: true }
  /** By HTTP status. Each route can also answer with a problem. */
  readonly responses: Readonly<Record<number, RouteResponse>>
}

const path = (name: string, description: string): RouteParam => ({ name, in: 'path', description })
const connectorParam = path('connector', 'A connector id, for example `github`.')
const recordParams = [
  connectorParam,
  path('type', 'The native type, for example `pull_request`.'),
  path('id', 'The id of the record in the service.'),
]

export const ROUTES = [
  {
    id: 'health',
    method: 'GET',
    path: '/health',
    tag: 'meta',
    summary: 'Check that the server answers',
    auth: 'none',
    responses: { 200: { description: 'The server answers.', schema: responses.health } },
  },
  {
    id: 'openapi',
    method: 'GET',
    path: '/openapi.json',
    tag: 'meta',
    summary: 'Get this document',
    auth: 'none',
    responses: { 200: { description: 'The OpenAPI document.', schema: { type: 'object' } } },
  },
  {
    id: 'listConnectors',
    method: 'GET',
    path: '/connectors',
    tag: 'connectors',
    summary: 'List the connectors',
    auth: 'caller',
    responses: { 200: { description: 'The connectors.', schema: responses.connectors } },
  },
  {
    id: 'listActions',
    method: 'GET',
    path: '/actions',
    tag: 'actions',
    summary: 'List the actions, one page at a time',
    auth: 'caller',
    params: [
      { name: 'connector', in: 'query', description: 'Only actions of this connector.' },
      { name: 'risk', in: 'query', description: 'Only this risk.', schema: { enum: [...RISKS] } },
      {
        name: 'search',
        in: 'query',
        description: 'Words. Each must be in the name, the title or the description.',
      },
      {
        name: 'limit',
        in: 'query',
        description: 'The page size. Default 50, 200 at most.',
        schema: { type: 'integer', minimum: 1, maximum: 200 },
      },
      { name: 'cursor', in: 'query', description: 'The `cursor` of the page before.' },
    ],
    responses: { 200: { description: 'One page of actions.', schema: responses.actions } },
  },
  {
    id: 'getAction',
    method: 'GET',
    path: '/actions/{name}',
    tag: 'actions',
    summary: 'Get one action',
    auth: 'caller',
    params: [path('name', 'The action name, for example `github.issues.create`.')],
    responses: { 200: { description: 'The action.', schema: responses.action } },
  },
  {
    id: 'runAction',
    method: 'POST',
    path: '/actions/{name}/run',
    tag: 'actions',
    summary: 'Run an action',
    description:
      'The policy of the host app decides each write. The answer is 202 when a person must approve.',
    auth: 'caller',
    params: [path('name', 'The action name.')],
    body: { schema: runBodySchema },
    responses: {
      200: { description: 'The action ran. `status` is `done`.', schema: responses.run },
      202: { description: 'An approval is pending. Nothing ran.', schema: responses.run },
    },
  },
  {
    id: 'query',
    method: 'POST',
    path: '/query',
    tag: 'records',
    summary: 'Query the mirror',
    auth: 'caller',
    body: { schema: querySchema, required: true },
    responses: { 200: { description: 'One page of records.', schema: responses.queryPage } },
  },
  {
    id: 'getRecord',
    method: 'GET',
    path: '/records/{connector}/{type}/{id}',
    tag: 'records',
    summary: 'Get one record',
    auth: 'caller',
    params: recordParams,
    responses: { 200: { description: 'The record.', schema: responses.record } },
  },
  {
    id: 'getRecordLinks',
    method: 'GET',
    path: '/records/{connector}/{type}/{id}/links',
    tag: 'records',
    summary: 'Get the links of one record',
    auth: 'caller',
    params: recordParams,
    responses: { 200: { description: 'The links.', schema: responses.links } },
  },
  {
    id: 'listApprovals',
    method: 'GET',
    path: '/approvals',
    tag: 'approvals',
    summary: 'List the approvals that the caller can see',
    auth: 'caller',
    params: [
      {
        name: 'state',
        in: 'query',
        description: 'Only this state.',
        schema: { enum: [...APPROVAL_STATES] },
      },
    ],
    responses: { 200: { description: 'The approvals.', schema: responses.approvals } },
  },
  {
    id: 'getApproval',
    method: 'GET',
    path: '/approvals/{id}',
    tag: 'approvals',
    summary: 'Get one approval',
    auth: 'caller',
    params: [path('id', 'The approval id.')],
    responses: { 200: { description: 'The approval.', schema: responses.approval } },
  },
  {
    id: 'approveApproval',
    method: 'POST',
    path: '/approvals/{id}/approve',
    tag: 'approvals',
    summary: 'Approve, and run the stored action one time',
    description: 'The answer is 403 when the host app has no `canApprove` hook.',
    auth: 'caller',
    params: [path('id', 'The approval id.')],
    responses: {
      200: {
        description: 'The approval, with `state` `approved` or `failed`.',
        schema: responses.approval,
      },
    },
  },
  {
    id: 'rejectApproval',
    method: 'POST',
    path: '/approvals/{id}/reject',
    tag: 'approvals',
    summary: 'Reject an approval',
    description: 'The answer is 403 when the host app has no `canApprove` hook.',
    auth: 'caller',
    params: [path('id', 'The approval id.')],
    body: { schema: rejectBodySchema },
    responses: { 200: { description: 'The rejected approval.', schema: responses.approval } },
  },
  {
    id: 'listConnections',
    method: 'GET',
    path: '/connections',
    tag: 'connections',
    summary: 'List the connections of the tenant',
    auth: 'caller',
    params: [{ name: 'connector', in: 'query', description: 'Only this connector.' }],
    responses: { 200: { description: 'The connections.', schema: responses.connections } },
  },
  {
    id: 'getConnection',
    method: 'GET',
    path: '/connections/{id}',
    tag: 'connections',
    summary: 'Get one connection and its sync status',
    auth: 'caller',
    params: [path('id', 'The connection id.')],
    responses: {
      200: { description: 'The connection.', schema: responses.connectionDetail },
    },
  },
  {
    id: 'startConnection',
    method: 'POST',
    path: '/connections/{connector}/start',
    tag: 'connections',
    summary: 'Start the OAuth or install flow',
    description: 'The answer sets a cookie that binds the flow to this browser.',
    auth: 'caller',
    params: [connectorParam],
    body: { schema: startBodySchema },
    responses: { 200: { description: 'The URL of the service.', schema: responses.start } },
  },
  {
    id: 'completeConnection',
    method: 'GET',
    path: '/connections/{connector}/callback',
    tag: 'connections',
    summary: 'The OAuth redirect URL. The service sends the browser here',
    description:
      'With `afterConnect`, the answer is a redirect with `connection`, or with `error`. ' +
      'Else the answer is JSON.',
    auth: 'session',
    params: [
      connectorParam,
      { name: 'state', in: 'query', description: 'The `state` of the flow.' },
      { name: 'code', in: 'query', description: 'The authorization code.' },
      { name: 'error', in: 'query', description: 'Set when the person said no.' },
    ],
    responses: {
      200: { description: 'The connection (no `afterConnect`).', schema: responses.connection },
      303: { description: 'A redirect to `afterConnect`.' },
    },
  },
  {
    id: 'createConnectionWithToken',
    method: 'POST',
    path: '/connections/{connector}/token',
    tag: 'connections',
    summary: 'Connect with a pasted token',
    auth: 'caller',
    params: [connectorParam],
    body: { schema: tokenBodySchema, required: true },
    responses: { 201: { description: 'The new connection.', schema: responses.connection } },
  },
  {
    id: 'removeConnection',
    method: 'DELETE',
    path: '/connections/{id}',
    tag: 'connections',
    summary: 'Remove a connection',
    auth: 'caller',
    params: [path('id', 'The connection id.')],
    responses: { 204: { description: 'Removed.' } },
  },
  {
    id: 'receiveWebhook',
    method: 'POST',
    path: '/webhooks/{connector}',
    tag: 'webhooks',
    summary: 'Receive a webhook of a service',
    description:
      'The connector checks the signature over the exact bytes of the body. The answer is text.',
    auth: 'signature',
    params: [connectorParam],
    body: { raw: true },
    responses: {
      200: { description: 'Accepted, ignored or a duplicate.', contentType: 'text/plain' },
      401: { description: 'The signature is not valid.', contentType: 'text/plain' },
    },
  },
] as const satisfies readonly RouteDefinition[]

export type OperationId = (typeof ROUTES)[number]['id']
export type Route = RouteDefinition & { readonly id: OperationId }

/** The route table, as plain data. */
export const routes: readonly Route[] = ROUTES

interface Compiled {
  readonly route: Route
  readonly segments: readonly { readonly literal?: string; readonly param?: string }[]
}

const compiled: readonly Compiled[] = routes.map(route => ({
  route,
  segments: route.path
    .split('/')
    .filter(Boolean)
    .map(part => (part.startsWith('{') ? { param: part.slice(1, -1) } : { literal: part })),
}))

export type RouteMatch =
  | { readonly kind: 'match'; readonly route: Route; readonly params: Record<string, string> }
  | { readonly kind: 'method'; readonly allow: readonly string[] }
  | { readonly kind: 'none' }
  | { readonly kind: 'malformed' }

/** The parameters of the path. `undefined`: another path. `null`: a part is not valid. */
function paramsOf(
  segments: Compiled['segments'],
  parts: readonly string[],
): Record<string, string> | undefined | null {
  if (segments.length !== parts.length) return undefined
  const params: Record<string, string> = {}
  for (const [index, { literal, param }] of segments.entries()) {
    const part = parts[index] as string
    if (param === undefined) {
      if (literal !== part) return undefined
      continue
    }
    const text = decoded(part)
    if (text === undefined) return null
    params[param] = text
  }
  return params
}

function decoded(part: string): string | undefined {
  try {
    return decodeURIComponent(part)
  } catch {
    return undefined
  }
}

/** Finds the route of a method and a path. `path` is relative to the base path, not decoded. */
export function matchRoute(method: string, path: string): RouteMatch {
  const parts = path.split('/').filter(Boolean)
  const allow: string[] = []
  for (const { route, segments } of compiled) {
    const params = paramsOf(segments, parts)
    if (params === null) return { kind: 'malformed' }
    if (params === undefined) continue
    if (route.method === method) return { kind: 'match', route, params }
    allow.push(route.method)
  }
  return allow.length > 0 ? { kind: 'method', allow: [...new Set(allow)] } : { kind: 'none' }
}
