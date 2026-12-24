// The options of `createHandler`, checked one time. Each part of the handler gets the result.
import { BiscuitError, type Biscuit } from '@biscuit-ts/core'
import is from '@sindresorhus/is'
import type { HandlerOptions } from './handler.js'
import { cookieSession, hookSession, type SessionBinding } from './session.js'

const DEFAULT_MAX_BODY = 5 * 1024 * 1024

export interface Setup {
  readonly biscuit: Biscuit
  readonly options: HandlerOptions
  /** With a slash first and no slash last. Empty for the root. */
  readonly basePath: string
  readonly publicOrigin: string
  /** `publicUrl` with no slash last. */
  readonly publicBase: string
  /** The public URL of the API: `publicBase` and `basePath`. */
  readonly apiUrl: string
  readonly maxBodyBytes: number
  readonly now: () => Date
  readonly corsOrigins: ReadonlySet<string>
  /** `undefined`: the options have no `session` and no `sessionSecret`. */
  readonly session: SessionBinding | undefined
}

function configError(text: string): BiscuitError {
  return new BiscuitError('CONFIG', `createHandler: ${text}`)
}

function originOf(value: string): string | undefined {
  try {
    const { origin } = new URL(value)
    return origin === 'null' ? undefined : origin
  } catch {
    return undefined
  }
}

function basePathOf(options: HandlerOptions): string {
  const path = `/${(options.basePath ?? '/biscuit').replaceAll(/^\/+|\/+$/g, '')}`
  return path.replace(/^\/$/, '')
}

function corsOriginsOf(options: HandlerOptions): Set<string> {
  const origins = new Set<string>()
  for (const origin of options.cors?.origins ?? []) {
    const normal = originOf(origin)
    if (normal === undefined) throw configError(`"${origin}" is not an origin.`)
    origins.add(normal)
  }
  return origins
}

function sessionOf(
  { session, sessionSecret }: HandlerOptions,
  secure: boolean,
  now: () => Date,
): SessionBinding | undefined {
  if (session) return hookSession(session)
  if (sessionSecret === undefined) return undefined
  return cookieSession({ secret: sessionSecret, secure, now })
}

/** Checks the options and fills in the default values. Throws `CONFIG` for a bad option. */
export function readSetup(biscuit: Biscuit, options: HandlerOptions): Setup {
  const publicOrigin = originOf(options.publicUrl)
  if (publicOrigin === undefined) throw configError('`publicUrl` must be an absolute URL.')
  if (!is.function(options.authenticate)) {
    throw configError('`authenticate` must be a function.')
  }
  if (options.sessionSecret !== undefined && options.sessionSecret.length < 16) {
    throw configError('`sessionSecret` needs 16 characters or more.')
  }
  const basePath = basePathOf(options)
  const publicBase = options.publicUrl.replace(/\/+$/, '')
  const now = options.now ?? (() => new Date())
  return {
    biscuit,
    options,
    basePath,
    publicOrigin,
    publicBase,
    apiUrl: `${publicBase}${basePath}`,
    maxBodyBytes: options.maxBodyBytes ?? DEFAULT_MAX_BODY,
    now,
    corsOrigins: corsOriginsOf(options),
    session: sessionOf(options, publicOrigin.startsWith('https:'), now),
  }
}
