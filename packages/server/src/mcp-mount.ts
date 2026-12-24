// The MCP endpoint of `@biscuit-ts/mcp`, for the `mcp` option.
import { BiscuitError } from '@biscuit-ts/core'
import is from '@sindresorhus/is'
import { limitedRequest } from './bodies.js'
import type { Setup } from './setup.js'

type FetchHandler = (request: Request) => Promise<Response>

/** Returns the handler of the endpoint. The package loads at the first request. */
export function mcpMount({ biscuit, options, maxBodyBytes }: Setup): FetchHandler {
  let mcpHandler: Promise<FetchHandler> | undefined
  /** The request of the host app, for each request that the handler made again. */
  const firstRequests = new WeakMap<Request, Request>()

  function loadMcp(): Promise<FetchHandler> {
    // The import runs only with the `mcp` option, so the package stays an optional peer.
    mcpHandler ??= import('@biscuit-ts/mcp').then(
      ({ createMcpHandler }) =>
        createMcpHandler(biscuit, {
          ...(is.plainObject(options.mcp) ? options.mcp : {}),
          authenticate: request => options.authenticate(firstRequests.get(request) ?? request),
        }),
      () => {
        mcpHandler = undefined
        throw new BiscuitError('CONFIG', 'The `mcp` option needs the package @biscuit-ts/mcp.')
      },
    )
    return mcpHandler
  }

  return async request => {
    const limited = await limitedRequest(request, maxBodyBytes)
    firstRequests.set(limited, request)
    const response = await (await loadMcp())(limited)
    // A new response: its headers can change.
    return new Response(response.body, response)
  }
}
