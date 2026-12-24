import type { Biscuit, Caller } from '@biscuit-ts/core'
import { createTools, type BiscuitTool, type CreateToolsOptions } from '@biscuit-ts/tools'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { createMcpServer, type McpServerOptions } from './server.js'

export interface McpHandlerOptions
  extends
    Omit<CreateToolsOptions, 'caller'>,
    Pick<McpServerOptions, 'name' | 'version' | 'instructions'> {
  /**
   * Reads the caller from the request: a session, an API key, an OAuth token. `null` gives
   * the response 401. Biscuit does not check a token itself.
   */
  authenticate(request: Request): Promise<Caller | null> | Caller | null
  /** The realm of the `WWW-Authenticate` header. Default `biscuit`. */
  readonly realm?: string
  /**
   * The URL of the OAuth protected resource metadata (RFC 9728), for the `resource_metadata`
   * part of the `WWW-Authenticate` header. MCP clients use it to find the authorization server.
   */
  readonly resourceMetadataUrl?: string
}

export type McpRequestHandler = (request: Request) => Promise<Response>

function rpcError(status: number, code: number, message: string, headers: HeadersInit = {}) {
  return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function quote(value: string): string {
  return `"${value.replace(/[\\"]/g, '\\$&').replace(/[\r\n]/g, ' ')}"`
}

/**
 * Returns `handleMcpRequest`, a Fetch handler for the Streamable HTTP transport of MCP.
 * It is stateless: each POST gets a new server and a new transport for one caller, answers
 * with JSON, and keeps nothing. It has no session and no stream from the server, so it
 * runs as a serverless function. GET and DELETE get 405.
 */
export function createMcpHandler(biscuit: Biscuit, options: McpHandlerOptions): McpRequestHandler {
  const { authenticate, realm, resourceMetadataUrl, name, version, instructions, ...toolOptions } =
    options
  const challenge =
    `Bearer realm=${quote(realm ?? 'biscuit')}` +
    (resourceMetadataUrl === undefined ? '' : `, resource_metadata=${quote(resourceMetadataUrl)}`)
  // The definitions do not depend on the caller, so one list serves each request. The
  // caller below is never used: each request gives its own caller to its own server.
  let tools: readonly BiscuitTool[] | undefined
  const definitions = (): readonly BiscuitTool[] =>
    (tools ??= createTools(biscuit, { ...toolOptions, caller: { tenant: '' } }))

  return async function handleMcpRequest(request) {
    if (request.method !== 'POST') {
      return rpcError(405, -32000, 'Method not allowed. This server takes POST only.', {
        allow: 'POST',
      })
    }
    let caller: Caller | null
    try {
      caller = await authenticate(request)
    } catch {
      return rpcError(500, -32603, 'The request could not be authenticated.')
    }
    if (caller === null || caller === undefined) {
      return rpcError(401, -32001, 'Unauthorized.', { 'www-authenticate': challenge })
    }
    const server = createMcpServer(biscuit, {
      caller,
      tools: definitions(),
      name,
      version,
      instructions,
    })
    // No `sessionIdGenerator`: the stateless mode. JSON responses: no stream stays open.
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
    try {
      await server.connect(transport)
      return await transport.handleRequest(request)
    } catch {
      return rpcError(500, -32603, 'Internal error.')
    } finally {
      await server.close().catch(() => undefined)
    }
  }
}
