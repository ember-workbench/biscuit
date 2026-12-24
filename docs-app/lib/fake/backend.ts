// A whole Biscuit in the page: the real runtime, the real connectors, the real web handler and
// the real client. Only the services are fake.
//
//   Ember addon → createClient → fetch (in the page) → createHandler → createBiscuit
//                                                         → GitHub and Slack connectors
//                                                         → fakeService (GitHub), fakeService (Slack)
//
// Nothing here calls the network.
import { createBiscuit, memoryStore } from '@biscuit-ts/core'
import type { Approval, Biscuit, Caller, Connection, MirrorRecord, Policy } from '@biscuit-ts/core'
import { githubConnector, pullRecord } from '@biscuit-ts/github/base'
import { messageRecord, slack } from '@biscuit-ts/slack'
import { createHandler } from '@biscuit-ts/server'
import { createClient } from '@biscuit-ts/server/client'
import type { BiscuitClient } from '@biscuit-ts/server/client'
import { fakeService } from '@biscuit-ts/test-support'
import type { FakeService } from '@biscuit-ts/test-support'
import {
  CHANNEL,
  WORKSPACE_URL,
  githubUser,
  pullRequest,
  slackAuthTest,
  slackMessage,
} from './fixtures'

/** The URL of the in-page API. No request leaves the page: `.invalid` never resolves. */
export const API_URL = 'https://biscuit.invalid/biscuit'

/** The policy of the demo host app: a public write waits for a person. */
export const demoPolicy: Policy = {
  approveWrite: ({ action }) => {
    if (action.risk === 'write') return { decision: 'run' }
    if (action.risk === 'public') return { decision: 'ask', reason: 'Other people see this.' }
    return { decision: 'refuse', reason: 'An agent does not delete.' }
  },
  // One tenant and one visitor: the visitor sees each record of the tenant.
  filterQuery: () => ({}),
}

export interface Backend {
  readonly biscuit: Biscuit
  /** The visitor of the page. The host app sets the caller, never a tool input. */
  readonly caller: Caller
  readonly github: FakeService
  readonly slack: FakeService
  /** The in-page API: the Fetch handler of `@biscuit-ts/server`, as a `fetch`. */
  readonly fetch: typeof fetch
  readonly client: BiscuitClient
  readonly connections: { readonly github: Connection; readonly slack: Connection }
  /** The messages that the fake Slack got through `chat.postMessage`. */
  readonly posted: { channel: string; text: string; ts: string }[]
}

export interface BackendOptions {
  /** `false`: connect the two services and seed nothing. Default `true`. */
  readonly seed?: boolean
}

type Posted = Backend['posted']

/** A fake Slack that keeps each message it gets in `posted`. */
function fakeSlack(posted: Posted): FakeService {
  let clock = 1797000100
  return fakeService({ baseUrl: 'https://slack.com/api' })
    .on('POST', '/auth.test', slackAuthTest)
    .on('POST', '/chat.postMessage', request => {
      const body = request.body as { channel?: string; text?: string }
      const message = {
        channel: body.channel ?? '',
        text: body.text ?? '',
        ts: `${clock++}.000100`,
      }
      posted.push(message)
      return {
        ok: true,
        channel: message.channel,
        ts: message.ts,
        message: { type: 'message', bot_id: 'B0BOT', text: message.text, ts: message.ts },
      }
    })
}

/** The `fetch` of the runtime. A request to another origin fails: the page has no real service. */
function fetchOf(all: readonly FakeService[]): typeof fetch {
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const service = all.find(({ origin }) => origin === url.origin)
    if (!service) return Promise.reject(new Error(`The demo has no fake service at ${url.origin}`))
    return service.fetch(input, init)
  }
}

/** Each connection comes from the token flow of its connector, against the fake service. */
async function connect(biscuit: Biscuit, caller: Caller): Promise<Backend['connections']> {
  return {
    github: await biscuit.connections.createWithToken('github', {
      caller,
      kind: 'user',
      credentials: { accessToken: 'fake-github-token' },
    }),
    slack: await biscuit.connections.createWithToken('slack', {
      caller,
      kind: 'install',
      credentials: { accessToken: 'fake-slack-token' },
    }),
  }
}

/** Writes one record to the mirror, and runs the link pass, as a sync page or a webhook does. */
function mirror(biscuit: Biscuit, connection: Connection, record: MirrorRecord): Promise<void> {
  return biscuit.apply(connection, [{ op: 'upsert', record }])
}

async function seed(biscuit: Biscuit, connections: Backend['connections']): Promise<void> {
  await mirror(biscuit, connections.github, pullRecord(pullRequest.body))
  const message = messageRecord(slackMessage.body, CHANNEL, { workspaceUrl: WORKSPACE_URL })
  if (message) await mirror(biscuit, connections.slack, message)
}

/** Writes the message of an approved `chat.postMessage` to the mirror. */
async function mirrorPosted(
  biscuit: Biscuit,
  slack: Connection,
  approval: Approval,
): Promise<void> {
  const output = approval.result as { channel?: string; message?: Record<string, unknown> }
  if (!output?.channel || !output.message) return
  const record = messageRecord(output.message, output.channel, { workspaceUrl: WORKSPACE_URL })
  if (record) await mirror(biscuit, slack, record)
}

/** The web handler as a `fetch`. */
function apiFetchOf(biscuit: Biscuit, caller: Caller, slack: Connection): typeof fetch {
  const handler = createHandler(biscuit, {
    publicUrl: 'https://biscuit.invalid',
    authenticate: () => caller,
    // The visitor is the one person of the demo tenant, so the visitor can approve.
    canApprove: () => true,
    canManageConnections: () => true,
  })
  return async (input, init) => {
    const request = new Request(input, init)
    const response = await handler(request)
    // In production, Slack sends a `message` event after a post, and the webhook route writes
    // the new message to the mirror. The page has no Slack to send that event. So the fake
    // backend applies the same record here, after an approve that ran.
    const approve = /\/approvals\/[^/]+\/approve$/.test(new URL(request.url).pathname)
    if (request.method === 'POST' && approve && response.ok) {
      const { approval } = (await response.clone().json()) as { approval: Approval }
      if (approval.state === 'approved') await mirrorPosted(biscuit, slack, approval)
    }
    return response
  }
}

/** Makes the runtime, connects the two fake services with a token and seeds the mirror. */
export async function createBackend(options: BackendOptions = {}): Promise<Backend> {
  const caller: Caller = { tenant: 'acme', userId: 'visitor', agent: 'scripted-agent' }
  const posted: Backend['posted'] = []

  const github = fakeService({ baseUrl: 'https://api.github.com' }).on('GET', '/user', githubUser)

  const slackService = fakeSlack(posted)

  const biscuit = createBiscuit({
    // The base of the GitHub connector with no REST action group: auth, mapping, references
    // and the two GraphQL actions. The Slack connector has no smaller entry.
    connectors: [githubConnector({ actions: [] }), slack],
    store: memoryStore(),
    secrets: async () => undefined,
    fetch: fetchOf([github, slackService]),
    policy: demoPolicy,
    http: { sleep: async () => undefined },
  })

  const connections = await connect(biscuit, caller)
  if (options.seed !== false) await seed(biscuit, connections)
  const apiFetch = apiFetchOf(biscuit, caller, connections.slack)

  return {
    biscuit,
    caller,
    github,
    slack: slackService,
    fetch: apiFetch,
    client: createClient({ baseUrl: API_URL, fetch: apiFetch }),
    connections,
    posted,
  }
}
