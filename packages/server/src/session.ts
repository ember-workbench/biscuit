// Binds the OAuth `state` to the browser that started the flow. The default is a signed cookie.
// WebCrypto only: no `node:` import, so it also runs at the edge.
import type { Caller } from '@biscuit-ts/core'
import is from '@sindresorhus/is'

/** What the host app gives to keep the `state` in its own session. */
export interface SessionHooks {
  /**
   * Stores the state of a flow for this browser. It can return `Set-Cookie` values.
   */
  save(
    request: Request,
    entry: { readonly connector: string; readonly state: string; readonly caller: Caller },
  ): Promise<readonly string[] | void> | readonly string[] | void
  /** Reads the state that `save` stored for this browser, or `undefined`. */
  load(request: Request, connector: string): Promise<string | undefined> | string | undefined
  /** Forgets the state after the flow. It can return `Set-Cookie` values. */
  clear?(
    request: Request,
    connector: string,
  ): Promise<readonly string[] | void> | readonly string[] | void
}

/** The internal form: the handler asks it to check a callback. */
export interface SessionBinding {
  save(
    request: Request,
    entry: { connector: string; state: string; caller: Caller },
  ): Promise<readonly string[]>
  check(
    request: Request,
    connector: string,
    state: string,
    caller: Caller | null,
  ): Promise<'ok' | 'missing' | 'mismatch'>
  clear(request: Request, connector: string): Promise<readonly string[]>
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()
export const SESSION_TTL_SECONDS = 600

function toBase64Url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | undefined {
  try {
    const binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'))
    const bytes = new Uint8Array(binary.length)
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
    return bytes
  } catch {
    return undefined
  }
}

/** Compares two strings in a time that does not depend on where they differ. */
export function sameText(a: string, b: string): boolean {
  const left = encoder.encode(a)
  const right = encoder.encode(b)
  let difference = left.length ^ right.length
  for (let index = 0; index < left.length; index += 1) {
    difference |= (left[index] as number) ^ (right[index % Math.max(right.length, 1)] ?? 0)
  }
  return difference === 0
}

export function readCookie(request: Request, name: string): string | undefined {
  const header = request.headers.get('cookie')
  if (header === null) return undefined
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim()
  }
  return undefined
}

interface CookiePayload {
  /** The state. */
  readonly s: string
  /** The tenant and the user who started the flow. */
  readonly t: string
  readonly u?: string
  /** The expiry, in seconds. */
  readonly e: number
}

export interface CookieSessionOptions {
  /** 16 characters or more. */
  readonly secret: string
  /** `true` on HTTPS: the cookie gets `Secure` and the `__Host-` prefix. */
  readonly secure: boolean
  readonly now?: () => Date
}

/** The cookie name of a connector. One flow for each connector at a time. */
export function sessionCookieName(connector: string, secure: boolean): string {
  return `${secure ? '__Host-' : ''}biscuit-oauth-${connector.replaceAll(/[^A-Za-z0-9_-]/g, '_')}`
}

/** The two parts of a cookie value: `<body>.<signature>`. */
function splitCookie(value: string): { body: string; mac: Uint8Array<ArrayBuffer> } | undefined {
  const [body, signature, ...rest] = value.split('.')
  if (body === undefined || signature === undefined || rest.length > 0) return undefined
  const mac = fromBase64Url(signature)
  return mac && { body, mac }
}

/** Reads the signed text. `undefined`: it has another shape, or it is too old. */
function parsePayload(body: string, now: () => Date): CookiePayload | undefined {
  const bytes = fromBase64Url(body)
  if (!bytes) return undefined
  try {
    const payload: unknown = JSON.parse(decoder.decode(bytes))
    if (!isPayload(payload) || payload.e * 1000 < now().getTime()) return undefined
    return {
      s: payload.s,
      t: payload.t,
      e: payload.e,
      ...(is.string(payload.u) ? { u: payload.u } : {}),
    }
  } catch {
    return undefined
  }
}

function isPayload(value: unknown): value is { s: string; t: string; e: number; u?: unknown } {
  return is.plainObject(value) && is.string(value.s) && is.string(value.t) && is.number(value.e)
}

/**
 * The default binding: a signed cookie that holds the state. `HttpOnly`, `SameSite=Lax`,
 * 10 minutes. The cookie also names the caller who started the flow.
 */
export function cookieSession(options: CookieSessionOptions): SessionBinding {
  const now = options.now ?? (() => new Date())
  const attributes = `Path=/; HttpOnly; SameSite=Lax${options.secure ? '; Secure' : ''}`
  let key: Promise<CryptoKey> | undefined
  const signingKey = (): Promise<CryptoKey> =>
    (key ??= crypto.subtle.importKey(
      'raw',
      encoder.encode(`biscuit-oauth-session:${options.secret}`),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign', 'verify'],
    ))

  // The connector is part of the signed text: a cookie of one connector does not fit another.
  const signedText = (connector: string, body: string): Uint8Array<ArrayBuffer> =>
    encoder.encode(`${connector}.${body}`)

  async function read(request: Request, connector: string): Promise<CookiePayload | undefined> {
    const value = readCookie(request, sessionCookieName(connector, options.secure))
    const parts = value === undefined ? undefined : splitCookie(value)
    if (!parts) return undefined
    const { body, mac } = parts
    const text = signedText(connector, body)
    const valid = await crypto.subtle.verify('HMAC', await signingKey(), mac, text)
    return valid ? parsePayload(body, now) : undefined
  }

  return {
    async save(_request, { connector, state, caller }) {
      const payload: CookiePayload = {
        s: state,
        t: caller.tenant,
        ...(caller.userId === undefined ? {} : { u: caller.userId }),
        e: Math.floor(now().getTime() / 1000) + SESSION_TTL_SECONDS,
      }
      const body = toBase64Url(encoder.encode(JSON.stringify(payload)))
      const mac = await crypto.subtle.sign('HMAC', await signingKey(), signedText(connector, body))
      const name = sessionCookieName(connector, options.secure)
      const cookie = `${name}=${body}.${toBase64Url(new Uint8Array(mac))}; Max-Age=${SESSION_TTL_SECONDS}; ${attributes}`
      if (cookie.length > 4000) throw new Error('The OAuth state is too long for a cookie.')
      return [cookie]
    },
    async check(request, connector, state, caller) {
      const payload = await read(request, connector)
      if (!payload) return 'missing'
      if (!sameText(payload.s, state)) return 'mismatch'
      // When the host app knows the caller of the callback, it must be the one who started.
      if (caller && (caller.tenant !== payload.t || caller.userId !== payload.u)) return 'mismatch'
      return 'ok'
    },
    async clear(_request, connector) {
      return [`${sessionCookieName(connector, options.secure)}=; Max-Age=0; ${attributes}`]
    },
  }
}

/** Wraps the hooks of the host app. */
export function hookSession(hooks: SessionHooks): SessionBinding {
  return {
    async save(request, entry) {
      return (await hooks.save(request, entry)) ?? []
    },
    async check(request, connector, state) {
      const stored = await hooks.load(request, connector)
      if (!is.nonEmptyString(stored)) return 'missing'
      return sameText(stored, state) ? 'ok' : 'mismatch'
    },
    async clear(request, connector) {
      return (await hooks.clear?.(request, connector)) ?? []
    },
  }
}
