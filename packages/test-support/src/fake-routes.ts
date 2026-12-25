// The routes of a fake service: which URL belongs to the service, and which route answers it.
import { isRegExp, isString } from '@sindresorhus/is'
import type { FakeAnswer, FakeServiceOptions, SimulatedFailure } from './fake-service.js'

export interface Route {
  readonly method: string
  readonly label: string
  readonly origin: string
  /** `true`: the route was given as an absolute URL. It matches the whole path of the URL. */
  readonly absolute: boolean
  readonly match: (pathname: string) => Record<string, string> | undefined
  readonly answer: FakeAnswer | undefined
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Decodes a path value. A bad code stays as it is. */
function decoded(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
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
      params[name] = decoded(match[index + 1] ?? '')
    })
    return params
  }
}

const isAbsolute = (path: string | RegExp): path is string =>
  isString(path) && /^https?:\/\//i.test(path)

/** `URL` encodes the braces of a parameter. Each other sign stays as the request sends it. */
const withBraces = (pathname: string): string =>
  pathname.replace(/%7B/gi, '{').replace(/%7D/gi, '}')

const withoutSlash = (pathname: string): string => pathname.replace(/\/+$/, '')

/** The URLs of one fake service: its base URL and its GraphQL endpoint. */
export interface ServiceUrls {
  readonly base: URL
  /** The path below the base URL. The full path for another origin. */
  relativePath(url: URL): string
  underBase(url: URL): boolean
  /** `true` when the URL is the GraphQL endpoint of the service. */
  atGraphql(url: URL): boolean
  makeRoute(method: string, path: string | RegExp, answer?: FakeAnswer): Route
  /**
   * The path values when the route matches the URL. A route with a relative path matches below
   * the base path only. A route with an absolute URL matches the whole path, so it also names a
   * path of the base origin outside the base path (`/api/graphql` beside `/api/v3`).
   */
  routeParams(route: Route, url: URL): Record<string, string> | undefined
  matchesFailure(failure: SimulatedFailure, method: string, url: URL): boolean
}

export function serviceUrls(options: FakeServiceOptions): ServiceUrls {
  const base = new URL(options.baseUrl)
  const basePath = withoutSlash(base.pathname)
  const graphqlPath = options.graphqlPath ?? '/graphql'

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

  const graphqlUrl = isAbsolute(graphqlPath) ? new URL(graphqlPath) : undefined

  function atGraphql(url: URL): boolean {
    if (graphqlUrl) {
      return (
        url.origin === graphqlUrl.origin &&
        withoutSlash(url.pathname) === withoutSlash(graphqlUrl.pathname)
      )
    }
    return underBase(url) && relativePath(url) === graphqlPath
  }

  function makeRoute(method: string, path: string | RegExp, answer?: FakeAnswer): Route {
    if (isAbsolute(path)) {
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

  function routeParams(route: Route, url: URL): Record<string, string> | undefined {
    if (route.origin !== url.origin) return undefined
    if (route.absolute) return route.match(url.pathname)
    return underBase(url) ? route.match(relativePath(url)) : undefined
  }

  function matchesFailure(failure: SimulatedFailure, method: string, url: URL): boolean {
    if (failure.method !== undefined && failure.method.toUpperCase() !== method) return false
    if (failure.path === undefined) return url.origin === base.origin
    if (isAbsolute(failure.path)) {
      const target = new URL(failure.path)
      return (
        target.origin === url.origin &&
        pathMatcher(withBraces(target.pathname))(url.pathname) !== undefined
      )
    }
    return underBase(url) && pathMatcher(failure.path)(relativePath(url)) !== undefined
  }

  return { base, relativePath, underBase, atGraphql, makeRoute, routeParams, matchesFailure }
}
