// A fake `fetch` for one service. Routes answer the requests, a log keeps each request, and
// strict mode records each request that no route matched. No network is used.
import { isFunction, isPlainObject, isRegExp, isString } from '@sindresorhus/is'
import { Fixture } from './fixtures.js'
import { isReply, reply, type FakeReply } from './reply.js'
import { createGraphqlValidator, type GraphqlValidator } from './graphql-schema.js'
import { createOpenApiValidator, type OpenApiValidator } from './openapi.js'
import { textHolds } from './validate.js'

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

interface Route {
  readonly method: string
  readonly label: string
  readonly origin: string
  /** `true`: the route was given as an absolute URL. It matches the whole path of the URL. */
  readonly absolute: boolean
  readonly match: (pathname: string) => Record<string, string> | undefined
  readonly answer: FakeAnswer | undefined
}

interface GraphqlRoute {
  readonly key: string
  readonly answer: GraphqlHandler | Fixture | object
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Turns `/repos/{owner}/{repo}` into a matcher that returns the path values. */
export function pathMatcher(
  pattern: string | RegExp,
): (pathname: string) => Record<string, string> | undefined {
  if (isRegExp(pattern)) {
    return pathname => {
      const match = new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, '')).exec(pathname)
      return match ? { ...(match.groups ?? {}) } : undefined
    }
  }
  const names: string[] = []
  const source = pattern
    .split(/(\{[^}]+\})/)
    .map(part => {
      const name = /^\{([^}]+)\}$/.exec(part)?.[1]
      if (name === undefined) return escapeRegExp(part)
      if (name.endsWith('+') || name.endsWith('*')) {
        names.push(name.slice(0, -1))
        return '(.+)'
      }
      names.push(name)
      return '([^/]+)'
    })
    .join('')
  const regexp = new RegExp(`^${source}/?$`)
  return pathname => {
    const match = regexp.exec(pathname)
    if (!match) return undefined
    const params: Record<string, string> = {}
    names.forEach((name, index) => {
      const raw = match[index + 1] ?? ''
      try {
        params[name] = decodeURIComponent(raw)
      } catch {
        params[name] = raw
      }
    })
    return params
  }
}

/** Reads the type, the name and the first root field of a GraphQL document. No schema needed. */
export function parseGraphqlOperation(
  query: string,
  operationName?: string,
): Pick<FakeGraphqlCall, 'operationType' | 'field' | 'responseKey' | 'operationName'> | undefined {
  const text = query.replace(/#[^\n]*/g, ' ')
  const header = /(?:^|[\s}])(query|mutation|subscription)\b\s*([A-Za-z_]\w*)?/g
  let start = -1
  let operationType: FakeGraphqlCall['operationType'] = 'query'
  let name: string | undefined
  // The short form has no header: `{ viewer { id } }`. A field can have the name `query`.
  const short = /^\s*\{/.test(text)
  for (let match = short ? null : header.exec(text); match; match = header.exec(text)) {
    if (operationName === undefined || match[2] === operationName) {
      operationType = match[1] as FakeGraphqlCall['operationType']
      name = match[2]
      start = header.lastIndex
      break
    }
  }
  if (start === -1) start = 0
  // Skip the variable definitions, which can hold braces in default values.
  let index = start
  while (index < text.length && /\s/.test(text[index] ?? '')) index += 1
  if (text[index] === '(') {
    let depth = 0
    for (; index < text.length; index += 1) {
      if (text[index] === '(') depth += 1
      else if (text[index] === ')' && --depth === 0) break
    }
  }
  const open = text.indexOf('{', index)
  if (open === -1) return undefined
  const field = /^\s*(?:([A-Za-z_]\w*)\s*:\s*)?([A-Za-z_]\w*)/.exec(text.slice(open + 1))
  if (!field?.[2]) return undefined
  return {
    operationType,
    operationName: operationName ?? name,
    field: field[2],
    responseKey: field[1] ?? field[2],
  }
}

function headerObject(headers: Readonly<Record<string, string>>): Headers {
  return new Headers(headers as Record<string, string>)
}

function toResponse(value: unknown): Response {
  if (value instanceof Response) return value
  if (value instanceof Fixture) return toResponse(value.reply())
  if (isReply(value)) {
    const headers = headerObject(value.headers)
    if (value.body === undefined || value.status === 204 || value.status === 304) {
      return new Response(null, { status: value.status, headers })
    }
    if (isString(value.body) && headers.has('content-type')) {
      return new Response(value.body, { status: value.status, headers })
    }
    if (!headers.has('content-type')) headers.set('content-type', 'application/json')
    return new Response(JSON.stringify(value.body), { status: value.status, headers })
  }
  if (value === undefined) return new Response(null, { status: 204 })
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

async function readBody(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): Promise<{ text: string | undefined; form: FormData | undefined }> {
  const raw = init?.body
  if (isString(raw)) return { text: raw, form: undefined }
  if (raw instanceof URLSearchParams) return { text: raw.toString(), form: undefined }
  if (raw instanceof FormData) return { text: undefined, form: raw }
  if (raw instanceof Blob) return { text: await raw.text(), form: undefined }
  if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) {
    return { text: new TextDecoder().decode(raw as ArrayBuffer), form: undefined }
  }
  if (raw === undefined && input instanceof Request && input.body) {
    return { text: await input.clone().text(), form: undefined }
  }
  return { text: undefined, form: undefined }
}

function parseBody(text: string | undefined, headers: Headers): unknown {
  if (text === undefined) return undefined
  const type = (headers.get('content-type') ?? '').toLowerCase()
  if (type.includes('json')) {
    try {
      return JSON.parse(text) as unknown
    } catch {
      return text
    }
  }
  if (type.includes('urlencoded')) return Object.fromEntries(new URLSearchParams(text))
  return text
}

function describeRequest(request: FakeRequest): string {
  return `${request.method} ${request.url.origin}${request.url.pathname}`
}

/** Makes the fake service. Pass `service.fetch` where the code under test takes a `fetch`. */
export function fakeService(options: FakeServiceOptions): FakeService {
  const base = new URL(options.baseUrl)
  const basePath = base.pathname.replace(/\/+$/, '')
  const strict = options.strict ?? true
  const graphqlPath = options.graphqlPath ?? '/graphql'
  const routes: Route[] = []
  const graphqlRoutes: GraphqlRoute[] = []
  const failures: { failure: SimulatedFailure; left: number }[] = []
  const requests: FakeRequest[] = []
  const unmatched: FakeRequest[] = []
  const violations: string[] = []
  const openapi: OpenApiValidator | undefined =
    options.openapi === undefined ? undefined : createOpenApiValidator(options.openapi)
  let graphqlValidator: Promise<GraphqlValidator> | undefined

  function relativePath(url: URL): string {
    if (url.origin !== base.origin) return url.pathname
    if (basePath !== '' && (url.pathname === basePath || url.pathname.startsWith(`${basePath}/`))) {
      return url.pathname.slice(basePath.length) || '/'
    }
    return url.pathname
  }

  function underBase(url: URL): boolean {
    return (
      url.origin === base.origin &&
      (basePath === '' || url.pathname === basePath || url.pathname.startsWith(`${basePath}/`))
    )
  }

  const graphqlUrl = /^https?:\/\//i.test(graphqlPath) ? new URL(graphqlPath) : undefined

  /** `true` when the URL is the GraphQL endpoint of the service. */
  function atGraphql(url: URL): boolean {
    if (graphqlUrl) {
      const trim = (pathname: string): string => pathname.replace(/\/+$/, '')
      return url.origin === graphqlUrl.origin && trim(url.pathname) === trim(graphqlUrl.pathname)
    }
    return underBase(url) && relativePath(url) === graphqlPath
  }

  function makeRoute(method: string, path: string | RegExp, answer?: FakeAnswer): Route {
    if (isString(path) && /^https?:\/\//i.test(path)) {
      const url = new URL(path)
      const pattern = decodeURI(url.pathname)
      return {
        method,
        label: `${method} ${url.origin}${pattern}`,
        origin: url.origin,
        absolute: true,
        match: pathMatcher(pattern),
        answer,
      }
    }
    const matcher = pathMatcher(path)
    return {
      method,
      label: `${method} ${isString(path) ? path : String(path)}`,
      origin: base.origin,
      absolute: false,
      match: pathname => matcher(pathname),
      answer,
    }
  }

  /**
   * The path values when the route matches the URL. A route with a relative path matches below
   * the base path only. A route with an absolute URL matches the whole path, so it also names a
   * path of the base origin outside the base path (`/api/graphql` beside `/api/v3`).
   */
  function routeParams(route: Route, url: URL): Record<string, string> | undefined {
    if (route.origin !== url.origin) return undefined
    if (route.absolute) return route.match(url.pathname)
    return underBase(url) ? route.match(relativePath(url)) : undefined
  }

  function findRoute(
    method: string,
    url: URL,
  ): { route: Route; params: Record<string, string> } | undefined {
    // The route that was added last wins, so a test can replace a default route.
    for (let index = routes.length - 1; index >= 0; index -= 1) {
      const route = routes[index]
      if (!route || (route.method !== '*' && route.method !== method)) continue
      const params = routeParams(route, url)
      if (params) return { route, params }
    }
    return undefined
  }

  function matchesFailure(failure: SimulatedFailure, method: string, url: URL): boolean {
    if (failure.method !== undefined && failure.method.toUpperCase() !== method) return false
    if (failure.path === undefined) return url.origin === base.origin
    if (isString(failure.path) && /^https?:\/\//i.test(failure.path)) {
      const target = new URL(failure.path)
      return (
        target.origin === url.origin &&
        pathMatcher(decodeURI(target.pathname))(url.pathname) !== undefined
      )
    }
    return underBase(url) && pathMatcher(failure.path)(relativePath(url)) !== undefined
  }

  function takeFailure(method: string, url: URL): SimulatedFailure | undefined {
    for (const entry of failures) {
      if (entry.left <= 0 || !matchesFailure(entry.failure, method, url)) continue
      entry.left -= 1
      return entry.failure
    }
    return undefined
  }

  async function answerGraphql(call: FakeGraphqlCall, request: FakeRequest): Promise<unknown> {
    let found: GraphqlRoute | undefined
    for (let index = graphqlRoutes.length - 1; index >= 0; index -= 1) {
      const route = graphqlRoutes[index]
      if (route && (route.key === call.operationName || route.key === call.field)) {
        found = route
        break
      }
    }
    if (!found) return undefined
    const { answer } = found
    const value: unknown = isFunction(answer)
      ? await (answer as GraphqlHandler)(call, request)
      : answer instanceof Fixture
        ? answer.body
        : answer
    if (value instanceof Response || isReply(value)) return value
    if (isPlainObject(value) && 'graphqlErrors' in value) {
      return reply({ data: null, errors: (value as unknown as GraphqlErrors).graphqlErrors })
    }
    if (options.graphqlSchema === undefined) return reply({ data: { [call.responseKey]: value } })

    graphqlValidator ??= createGraphqlValidator(options.graphqlSchema)
    const validator = await graphqlValidator
    const checked = await validator.check({
      query: call.query,
      variables: call.variables,
      operationName: call.operationName,
      data: { [call.field]: value },
    })
    if (checked.violations.length > 0) {
      const label = `GraphQL ${call.operationName ?? call.field}`
      const found = checked.violations.map(violation => `${label}: ${violation}`)
      violations.push(...found)
      return reply({ error: 'fake-service: schema violation', violations: found }, { status: 422 })
    }
    return reply({ data: checked.data })
  }

  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const headers = new Headers(input instanceof Request ? input.headers : undefined)
    new Headers(init?.headers).forEach((value, key) => headers.set(key, value))
    const { text, form } = await readBody(input, init)
    const body = parseBody(text, headers)
    const path = relativePath(url)

    let graphql: FakeGraphqlCall | undefined
    if (method === 'POST' && isPlainObject(body) && isString(body.query)) {
      const operationName = isString(body.operationName) ? body.operationName : undefined
      const parsed = parseGraphqlOperation(body.query, operationName)
      if (parsed) {
        graphql = {
          query: body.query,
          variables: isPlainObject(body.variables) ? body.variables : {},
          ...parsed,
        }
      }
    }

    const found = findRoute(method, url)
    const failure = takeFailure(method, url)
    const viaGraphql = !failure && !found && graphql !== undefined && atGraphql(url)
    const request: FakeRequest = {
      method,
      url,
      path,
      params: found?.params ?? {},
      query: url.searchParams,
      headers,
      body,
      text,
      form,
      graphql,
      route: failure
        ? undefined
        : (found?.route.label ?? (viaGraphql ? `POST ${path}` : undefined)),
      simulated: failure?.status,
    }
    requests.push(request)

    if (failure) {
      return toResponse(
        reply(failure.body ?? { message: `Simulated ${failure.status}` }, {
          status: failure.status,
          headers: failure.headers ?? {},
        }),
      )
    }

    let answer: unknown
    if (found) {
      const { route } = found
      answer = isFunction(route.answer)
        ? await (route.answer as FakeHandler)(request)
        : route.answer
    } else if (viaGraphql && graphql) {
      answer = await answerGraphql(graphql, request)
      if (answer === undefined) {
        if (strict) unmatched.push(request)
        const what = `GraphQL ${graphql.operationName ?? graphql.field}`
        return toResponse(
          reply({ error: `fake-service: no route for ${what}`, strict }, { status: 404 }),
        )
      }
      return toResponse(answer)
    } else {
      if (strict) unmatched.push(request)
      return toResponse(
        reply(
          { error: `fake-service: no route for ${describeRequest(request)}`, strict },
          { status: 404 },
        ),
      )
    }

    const response = toResponse(answer)
    if (openapi && underBase(url) && !ignored(path)) {
      const problems = await openapi.check(
        { method, path, query: url.searchParams, body },
        response,
      )
      if (problems.length > 0) {
        const found = problems.map(problem => `${method} ${path}: ${problem}`)
        violations.push(...found)
        return toResponse(
          reply({ error: 'fake-service: schema violation', violations: found }, { status: 422 }),
        )
      }
    }
    return response
  }

  function ignored(path: string): boolean {
    return (options.openapiIgnore ?? []).some(pattern => pathMatcher(pattern)(path) !== undefined)
  }

  const service: FakeService = {
    baseUrl: options.baseUrl,
    origin: base.origin,
    fetch: fetchImpl as typeof fetch,
    requests,
    unmatched,
    violations,
    on(method, path, answer) {
      routes.push(makeRoute(method, path, answer))
      return service
    },
    graphql(operationOrField, answer) {
      graphqlRoutes.push({ key: operationOrField, answer })
      return service
    },
    fail(failure) {
      failures.push({ failure, left: failure.times ?? 1 })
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
