// The OpenAPI document. It is made from the route table, so it cannot differ from the handler.
import type { JsonSchema } from '@biscuit-ts/core'
import { PROBLEMS } from './problem.js'
import { routes, type Route, type RouteParam, type RouteResponse } from './routes.js'
import { components } from './schemas.js'

export interface OpenApiOptions {
  /** The public URL of the API, with the base path. Default `/biscuit`. */
  readonly serverUrl?: string
  readonly version?: string
}

const problemResponse = (description: string): JsonSchema => ({
  description,
  content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } } },
})

function responseOf({ description, schema, contentType }: RouteResponse): JsonSchema {
  if (!schema && !contentType) return { description }
  return {
    description,
    content: { [contentType ?? 'application/json']: { schema: schema ?? { type: 'string' } } },
  }
}

function parameterOf(param: RouteParam): JsonSchema {
  return {
    name: param.name,
    in: param.in,
    required: param.in === 'path',
    description: param.description,
    schema: param.schema ?? { type: 'string' },
  }
}

function requestBodyOf(body: NonNullable<Route['body']>): JsonSchema {
  return {
    required: body.required === true || body.raw === true,
    content: body.raw
      ? { '*/*': { schema: { type: 'string', description: 'The exact bytes.' } } }
      : { 'application/json': { schema: body.schema ?? { type: 'object' } } },
  }
}

function responsesOf(route: Route): Record<string, JsonSchema> {
  const responses: Record<string, JsonSchema> = {}
  for (const [status, response] of Object.entries(route.responses)) {
    responses[status] = responseOf(response)
  }
  if (route.auth !== 'signature') {
    responses.default = problemResponse('A problem. `code` says which one.')
  }
  return responses
}

function operation(route: Route): JsonSchema {
  const { description, params, body } = route
  return {
    operationId: route.id,
    tags: [route.tag],
    summary: route.summary,
    ...(description === undefined ? {} : { description }),
    ...(route.auth === 'caller' ? {} : { security: [] }),
    'x-biscuit-auth': route.auth,
    ...(params ? { parameters: params.map(parameterOf) } : {}),
    ...(body ? { requestBody: requestBodyOf(body) } : {}),
    responses: responsesOf(route),
  }
}

const securitySchemes = (): JsonSchema => ({
  hostApp: {
    type: 'http',
    scheme: 'bearer',
    description:
      'A placeholder. The host app picks the scheme: a session cookie, a bearer token or a key.',
  },
})

/** The OpenAPI 3.1 document of the API. The Rails and Django clients are written from it. */
export function openApiDocument(options: OpenApiOptions = {}): JsonSchema {
  const paths: Record<string, Record<string, JsonSchema>> = {}
  for (const route of routes) {
    const item = (paths[route.path] ??= {})
    item[route.method.toLowerCase()] = operation(route)
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Biscuit server',
      version: options.version ?? '0.0.0',
      description:
        'The web process of Biscuit. The host app decides how a caller proves who it is: ' +
        'its `authenticate` hook reads each request. Errors are RFC 9457 problems.',
      license: { name: 'MIT', identifier: 'MIT' },
    },
    servers: [{ url: options.serverUrl ?? '/biscuit' }],
    tags: [...new Set(routes.map(route => route.tag))].map(name => ({ name })),
    security: [{ hostApp: [] }],
    paths,
    components: {
      securitySchemes: securitySchemes(),
      schemas: components,
    },
    'x-biscuit-problems': Object.fromEntries(
      Object.entries(PROBLEMS).map(([code, { status, title }]) => [code, { status, title }]),
    ),
  }
}
