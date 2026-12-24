// A fake `fetch` for one service. Routes answer the requests, a log keeps each request, and
// strict mode records each request that no route matched. No network is used.
import { isFunction, isPlainObject } from '@sindresorhus/is'
import { readRequest, toResponse } from './fake-http.js'
import { pathMatcher, serviceUrls, type Route, type ServiceUrls } from './fake-routes.js'
import { Fixture } from './fixtures.js'
import { isReply, reply, type FakeReply } from './reply.js'
import { createGraphqlValidator, type GraphqlValidator } from './graphql-schema.js'
import { createOpenApiValidator, type OpenApiValidator } from './openapi.js'
import { textHolds } from './validate.js'

export { pathMatcher } from './fake-routes.js'
export { parseGraphqlOperation } from './graphql-operation.js'

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS'

/** The GraphQL part of a request, when the body is a GraphQL request. */
export interface FakeGraphqlCall {
  readonly query: string
  readonly variables: Readonly<Record<string, unknown>>
  readonly operationName: string | undefined
  readonly operationType: 'query' | 'mutation' | 'subscription'
  /** The first root field of the operation. */
  readonly field: string
  /** The key of that field in the response: the alias, or the field name. */
  readonly responseKey: string
}

/** One request that the fake service got. */
export interface FakeRequest {
  readonly method: string
  readonly url: URL
  /** The path below the base URL, for example `/repos/a/b`. The full path for another origin. */
  readonly path: string
  /** The values of the `{name}` parts of the route. */
  readonly params: Readonly<Record<string, string>>
  readonly query: URLSearchParams
  readonly headers: Headers
  /** The parsed body: JSON, a form as an object, or the text. */
  readonly body: unknown
  readonly text: string | undefined
  readonly form: FormData | undefined
  readonly graphql: FakeGraphqlCall | undefined
  /** The route that answered, for example `GET /repos/{owner}/{repo}`. */
  readonly route: string | undefined
  /** The status of a simulated failure, when one answered. */
  readonly simulated: number | undefined
}

/** A handler returns a `Response`, a `reply()`, or a value that is sent as JSON with 200. */
export type FakeHandler = (request: FakeRequest) => unknown
/** A route answer: a handler, a `Fixture`, a `reply()` or a JSON value. */
export type FakeAnswer = FakeHandler | Fixture | FakeReply | object | string | number | boolean

export interface GraphqlErrors {
  readonly graphqlErrors: readonly { message: string; path?: readonly (string | number)[] }[]
}

/** Makes a GraphQL handler answer with an `errors` list. */
export function graphqlErrors(...messages: string[]): GraphqlErrors {
  return { graphqlErrors: messages.map(message => ({ message })) }
}

export type GraphqlHandler = (call: FakeGraphqlCall, request: FakeRequest) => unknown

export interface SimulatedFailure {
  readonly status: number
  /** How many requests get it. Default 1. */
  readonly times?: number
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: unknown
  /** Only requests with this method. */
  readonly method?: string
  /** Only requests on this route pattern, for example `/issues/{id}`. */
  readonly path?: string | RegExp
}

export interface FakeServiceOptions {
  /** The base URL of the connector, for example `https://api.acme.test/v1`. */
  readonly baseUrl: string
  /**
   * `true` (default): a request with no route gets a 404 and goes in `unmatched`.
   * `verify()` then throws. `false`: the request gets a plain 404.
   */
  readonly strict?: boolean
  /** An OpenAPI 3 or Swagger 2 document. Requests and responses are checked against it. */
  readonly openapi?: unknown
  /** Paths below the base URL that the OpenAPI check skips. */
  readonly openapiIgnore?: readonly (string | RegExp)[]
  /** GraphQL SDL text, or a `GraphQLSchema`. Documents and fixture data are checked against it. */
  readonly graphqlSchema?: unknown
  /**
   * The path of the GraphQL endpoint below the base URL. Default `/graphql`. An absolute URL
   * names an endpoint outside the base path, for example `https://ghe.test/api/graphql` with
   * the base URL `https://ghe.test/api/v3`.
   */
  readonly graphqlPath?: string
}

export interface FakeService {
  readonly baseUrl: string
  readonly origin: string
  /** Pass this as `fetch`. */
  readonly fetch: typeof fetch
  /** Each request, in order. */
  readonly requests: FakeRequest[]
  /** The requests that no route matched. */
  readonly unmatched: FakeRequest[]
  /** What did not match the OpenAPI document or the GraphQL schema. */
  readonly violations: string[]
  /**
   * Adds a route. A path is below the base URL. An absolute URL matches its whole path: use it
   * for another origin, and for a path of the base origin that is outside the base path.
   */
  on(method: HttpMethod | '*', path: string | RegExp, answer?: FakeAnswer): FakeService
  /** Adds a GraphQL route for an operation name or a root field. */
  graphql(operationOrField: string, answer: GraphqlHandler | Fixture | object): FakeService
  /** Answers the next matching requests with a failure, before any route. */
  fail(failure: SimulatedFailure): FakeService
  /** The next `times` requests get a 401. */
  unauthorized(options?: Omit<SimulatedFailure, 'status'>): FakeService
  /** The next `times` requests get a 429 with `Retry-After` (default 0 seconds). */
  rateLimited(options?: Omit<SimulatedFailure, 'status'> & { retryAfter?: number }): FakeService
  /** The next `times` requests get a 5xx (default 503) with `Retry-After: 0`. */
  serverError(options?: Partial<SimulatedFailure>): FakeService
  /** The requests of a method and a route pattern or path. It takes what `on` takes. */
  requestsTo(method: HttpMethod | '*', path: string | RegExp): FakeRequest[]
  /** The requests that carry one of the secrets, or an `Authorization` header, to another origin. */
  authLeaks(secrets?: readonly string[], allowedOrigins?: readonly string[]): FakeRequest[]
  /** Throws when a request to another origin carried credentials. */
  assertAuthOnlyToOrigin(secrets?: readonly string[], allowedOrigins?: readonly string[]): void
  /** Throws when a request had no route, or when a schema check failed. */
  verify(): void
  /** Empties the request log, the unmatched list and the violations. Routes stay. */
  reset(): void
}

interface GraphqlRoute {
  readonly key: string
  readonly answer: GraphqlHandler | Fixture | object
}

function describeRequest(request: FakeRequest): string {
  return `${request.method} ${request.url.origin}${request.url.pathname}`
}

/** An answer with a problem of the test, not of the service. */
function complaint(status: number, body: object): Response {
  return toResponse(reply(body, { status }))
}

/** The routes of the service. The route that was added last wins, so a test can replace one. */
function routeTable(urls: ServiceUrls): {
  add(route: Route): void
  find(method: string, url: URL): { route: Route; params: Record<string, string> } | undefined
} {
  const routes: Route[] = []
  return {
    add(route) {
      // The newest is first.
      routes.unshift(route)
    },
    find(method, url) {
      for (const route of routes) {
        if (route.method !== '*' && route.method !== method) continue
        const params = urls.routeParams(route, url)
        if (params) return { route, params }
      }
      return undefined
    },
  }
}

/** The failures that wait for a request. */
function failureQueue(urls: ServiceUrls): {
  add(failure: SimulatedFailure): void
  take(method: string, url: URL): SimulatedFailure | undefined
} {
  const failures: { failure: SimulatedFailure; left: number }[] = []
  return {
    add(failure) {
      failures.push({ failure, left: failure.times ?? 1 })
    },
    take(method, url) {
      for (const entry of failures) {
        if (entry.left <= 0 || !urls.matchesFailure(entry.failure, method, url)) continue
        entry.left -= 1
        return entry.failure
      }
      return undefined
    },
  }
}

/** The GraphQL routes, and the check of an answer against the schema. */
function graphqlEndpoint(
  schema: unknown,
  violations: string[],
): {
  add(route: GraphqlRoute): void
  answer(call: FakeGraphqlCall, request: FakeRequest): Promise<unknown>
} {
  const routes: GraphqlRoute[] = []
  let validator: Promise<GraphqlValidator> | undefined

  /** The answer after the check of the document and the data. */
  async function checkedReply(call: FakeGraphqlCall, value: unknown): Promise<FakeReply> {
    validator ??= createGraphqlValidator(schema)
    const checked = await (
      await validator
    ).check({
      query: call.query,
      variables: call.variables,
      operationName: call.operationName,
      data: { [call.field]: value },
    })
    if (checked.violations.length === 0) return reply({ data: checked.data })
    const label = `GraphQL ${call.operationName ?? call.field}`
    const found = checked.violations.map(violation => `${label}: ${violation}`)
    violations.push(...found)
    return reply({ error: 'fake-service: schema violation', violations: found }, { status: 422 })
  }

  return {
    add(route) {
      // The newest is first.
      routes.unshift(route)
    },
    async answer(call, request) {
      const found = routes.find(({ key }) => key === call.operationName || key === call.field)
      if (!found) return undefined
      const value = await graphqlValue(found.answer, call, request)
      if (value instanceof Response || isReply(value)) return value
      if (isPlainObject(value) && 'graphqlErrors' in value) {
        return reply({ data: null, errors: (value as unknown as GraphqlErrors).graphqlErrors })
      }
      if (schema === undefined) return reply({ data: { [call.responseKey]: value } })
      return checkedReply(call, value)
    },
  }
}

async function graphqlValue(
  answer: GraphqlRoute['answer'],
  call: FakeGraphqlCall,
  request: FakeRequest,
): Promise<unknown> {
  if (isFunction(answer)) return (answer as GraphqlHandler)(call, request)
  return answer instanceof Fixture ? answer.body : answer
}

/** Checks each answer against the OpenAPI document of the options. */
function openApiGuard(
  { openapi, openapiIgnore = [] }: FakeServiceOptions,
  urls: ServiceUrls,
  violations: string[],
): (request: FakeRequest, response: Response) => Promise<Response> {
  const validator: OpenApiValidator | undefined =
    openapi === undefined ? undefined : createOpenApiValidator(openapi)
  return async (request, response) => {
    const { method, path, url, query, body } = request
    if (!validator || !urls.underBase(url)) return response
    if (openapiIgnore.some(pattern => pathMatcher(pattern)(path) !== undefined)) return response
    const problems = await validator.check({ method, path, query, body }, response)
    if (problems.length === 0) return response
    const found = problems.map(problem => `${method} ${path}: ${problem}`)
    violations.push(...found)
    return complaint(422, { error: 'fake-service: schema violation', violations: found })
  }
}

async function routeAnswer({ answer }: Route, request: FakeRequest): Promise<Response> {
  return toResponse(isFunction(answer) ? await (answer as FakeHandler)(request) : answer)
}

function failureResponse({ status, body, headers = {} }: SimulatedFailure): Response {
  return toResponse(reply(body ?? { message: `Simulated ${status}` }, { status, headers }))
}

/** Makes the fake service. Pass `service.fetch` where the code under test takes a `fetch`. */
export function fakeService(options: FakeServiceOptions): FakeService {
  const urls = serviceUrls(options)
  const { base, atGraphql, makeRoute, routeParams } = urls
  const strict = options.strict ?? true
  const requests: FakeRequest[] = []
  const unmatched: FakeRequest[] = []
  const violations: string[] = []
  const routes = routeTable(urls)
  const failures = failureQueue(urls)
  const graphql = graphqlEndpoint(options.graphqlSchema, violations)
  const guard = openApiGuard(options, urls, violations)

  function noRoute(request: FakeRequest, what: string): Response {
    if (strict) unmatched.push(request)
    return complaint(404, { error: `fake-service: no route for ${what}`, strict })
  }

  async function answerGraphql(call: FakeGraphqlCall, request: FakeRequest): Promise<Response> {
    const answer = await graphql.answer(call, request)
    if (answer !== undefined) return toResponse(answer)
    return noRoute(request, `GraphQL ${call.operationName ?? call.field}`)
  }

  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const sent = await readRequest(input, init)
    const { method, url } = sent
    const path = urls.relativePath(url)
    const found = routes.find(method, url)
    const failure = failures.take(method, url)
    const call = !found && atGraphql(url) ? sent.graphql : undefined
    const place = { ...sent, path, params: found?.params ?? {} }
    if (failure) {
      requests.push({ ...place, route: undefined, simulated: failure.status })
      return failureResponse(failure)
    }
    const route = found?.route.label ?? (call && `POST ${path}`)
    const request: FakeRequest = { ...place, route, simulated: undefined }
    requests.push(request)
    if (found) return guard(request, await routeAnswer(found.route, request))
    return call ? answerGraphql(call, request) : noRoute(request, describeRequest(request))
  }

  const service: FakeService = {
    baseUrl: options.baseUrl,
    origin: base.origin,
    fetch: fetchImpl as typeof fetch,
    requests,
    unmatched,
    violations,
    on(method, path, answer) {
      routes.add(makeRoute(method, path, answer))
      return service
    },
    graphql(operationOrField, answer) {
      graphql.add({ key: operationOrField, answer })
      return service
    },
    fail(failure) {
      failures.add(failure)
      return service
    },
    unauthorized(failure = {}) {
      return service.fail({ body: { message: 'Bad credentials' }, ...failure, status: 401 })
    },
    rateLimited({ retryAfter = 0, ...failure } = {}) {
      return service.fail({
        body: { message: 'Rate limit exceeded' },
        ...failure,
        headers: { 'retry-after': String(retryAfter), ...failure.headers },
        status: 429,
      })
    },
    serverError(failure = {}) {
      return service.fail({
        ...failure,
        // With no `Retry-After`, the HTTP client of core waits 500 ms and more before a retry.
        headers: { 'retry-after': '0', ...failure.headers },
        status: failure.status ?? 503,
      })
    },
    requestsTo(method, path) {
      const route = makeRoute(method, path)
      return requests.filter(request => {
        if (route.method !== '*' && route.method !== request.method) return false
        return routeParams(route, request.url) !== undefined
      })
    },
    authLeaks(secrets = [], allowedOrigins = []) {
      const allowed = new Set([
        base.origin,
        ...allowedOrigins.map(origin => new URL(origin).origin),
      ])
      const real = secrets.filter(secret => secret !== '')
      return requests.filter(request => {
        if (allowed.has(request.url.origin)) return false
        if (request.headers.has('authorization') && real.length === 0) return true
        const parts = [request.url.href, request.text ?? '']
        request.headers.forEach((value, key) => parts.push(`${key}: ${value}`))
        const all = parts.join('\n')
        return real.some(secret => textHolds(all, secret))
      })
    },
    assertAuthOnlyToOrigin(secrets = [], allowedOrigins = []) {
      const leaks = service.authLeaks(secrets, allowedOrigins)
      if (leaks.length === 0) return
      const list = [...new Set(leaks.map(describeRequest))].join(', ')
      throw new Error(`Credentials went to another origin than ${base.origin}: ${list}`)
    },
    verify() {
      const problems = [
        ...unmatched.map(request =>
          request.graphql && atGraphql(request.url)
            ? `No route for GraphQL ${request.graphql.operationName ?? request.graphql.field}`
            : `No route for ${describeRequest(request)}`,
        ),
        ...violations,
      ]
      if (problems.length === 0) return
      throw new Error(`fake-service: ${[...new Set(problems)].join('; ')}`)
    },
    reset() {
      requests.length = 0
      unmatched.length = 0
      violations.length = 0
    },
  }
  return service
}
