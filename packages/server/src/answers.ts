// The parts of an answer that more than one route uses.

export function json(data: unknown, status = 200, headers?: Headers): Response {
  const out = headers ?? new Headers()
  out.set('content-type', 'application/json; charset=utf-8')
  return new Response(JSON.stringify(data), { status, headers: out })
}

export function cookieHeaders(cookies: readonly string[]): Headers {
  const headers = new Headers()
  for (const cookie of cookies) headers.append('set-cookie', cookie)
  return headers
}
