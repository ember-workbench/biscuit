// Tests of the body limit for a body with no declared length, and of a failing error hook.
import { describe, expect, it } from 'vitest'
import { alice, API, callerHeader, check, rig } from './helpers.js'

/** A request with a body of `chunks` parts of 1 KiB. It declares no length. */
function streamed(path: string, chunks: number, headers: Record<string, string>) {
  const seen = { pulled: 0, cancelled: false }
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      seen.pulled += 1
      if (seen.pulled > chunks) controller.close()
      else controller.enqueue(new Uint8Array(1024).fill(32))
    },
    cancel() {
      seen.cancelled = true
    },
  })
  const init = { method: 'POST', headers, body, duplex: 'half' }
  return { seen, request: new Request(`${API}${path}`, init as RequestInit) }
}

describe('a body with no declared length', () => {
  const headers = { ...callerHeader(alice), 'content-type': 'application/json' }

  it.each([
    ['a JSON route', '/query'],
    ['a webhook', '/webhooks/acme'],
    ['the MCP endpoint', '/mcp'],
  ])('is not read past the limit: %s', async (_name, path) => {
    const { handlerWith } = rig()
    const handler = handlerWith({ maxBodyBytes: 4096, mcp: true })
    const { seen, request } = streamed(path, 1000, headers)
    const out = await check('POST', `${API}${path}`, await handler(request))
    expect(out.status).toBe(413)
    expect(out.body.code).toBe('PAYLOAD_TOO_LARGE')
    expect(seen.pulled).toBeLessThan(10)
    expect(seen.cancelled).toBe(true)
  })

  it('is read whole up to the limit', async () => {
    const handler = rig().handlerWith({ maxBodyBytes: 4096 })
    const { seen, request } = streamed('/query', 4, headers)
    const out = await check('POST', `${API}/query`, await handler(request))
    expect([out.status, out.body.detail]).toEqual([400, 'The body is not valid JSON.'])
    expect(seen.cancelled).toBe(false)
  })

  it('reaches the MCP endpoint, and authenticate gets the first request', async () => {
    const seen: Request[] = []
    const { handlerWith, connect } = rig()
    await connect(alice)
    const handler = handlerWith({
      mcp: true,
      authenticate: request => {
        seen.push(request)
        return alice
      },
    })
    const request = new Request(`${API}/mcp`, {
      method: 'POST',
      headers: { ...headers, accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    })
    const out = await check('POST', `${API}/mcp`, await handler(request))
    expect(out.status).toBe(200)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toBe(request)
  })

  it('leaves the body for an authenticate hook that reads it, as before', async () => {
    // For example a hook that checks a signature of the body.
    const texts: string[] = []
    const { handlerWith, connect } = rig()
    await connect(alice)
    const handler = handlerWith({
      mcp: true,
      authenticate: async request => {
        texts.push(await request.clone().text())
        return alice
      },
    })
    const text = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    const request = new Request(`${API}/mcp`, {
      method: 'POST',
      headers: { ...headers, accept: 'application/json, text/event-stream' },
      body: text,
    })
    const out = await check('POST', `${API}/mcp`, await handler(request))
    expect(out.status).toBe(200)
    expect(texts).toEqual([text])
  })
})

describe('an onError hook that rejects', () => {
  it('does not leave an unhandled rejection', async () => {
    const unhandled: unknown[] = []
    const listener = (reason: unknown): void => void unhandled.push(reason)
    const before = process.listeners('unhandledRejection')
    process.removeAllListeners('unhandledRejection')
    process.on('unhandledRejection', listener)
    try {
      const handler = rig().handlerWith({
        authenticate: () => {
          throw new Error('db down')
        },
        onError: async () => {
          throw new Error('the log service is down')
        },
      })
      const response = await handler(new Request(`${API}/connectors`))
      expect(response.status).toBe(500)
      await new Promise(resolve => setTimeout(resolve, 10))
      expect(unhandled).toEqual([])
    } finally {
      process.removeAllListeners('unhandledRejection')
      for (const own of before) process.on('unhandledRejection', own)
    }
  })
})
