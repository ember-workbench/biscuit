// The `biscuit` service: the one place that holds the API client. Each resource and each
// component of this addon reaches the web process through it, and through nothing else.
import Service from '@ember/service'
import { tracked } from '@glimmer/tracking'
import { waitForPromise } from '@ember/test-waiters'
import type { ActionMeta, Approval, Connection, RecordRef, StoredRecord } from '@biscuit-ts/core'
import {
  createClient,
  type BiscuitClient,
  type ClientOptions,
  type ConnectorSummary,
  type RunResponse,
} from '@biscuit-ts/server/client'
import { Remote } from '../remote.ts'

/** One live change of a record. With no `record`, the addon reads the record again. */
export interface LiveUpsert {
  readonly ref: RecordRef
  /** The new record, when the notice holds it. */
  readonly record?: StoredRecord
}

/** What a resource shows. A live adapter turns it into room names. */
export interface LiveTarget {
  /** The connectors of the query, or the connector of the record. `undefined`: each one. */
  readonly connectors?: readonly string[]
  readonly ref?: RecordRef
}

/**
 * The hook-up point for live updates (FR-11). An adapter of a transport (Dovetail) implements
 * it. The resources of this addon subscribe to the rooms of what they show.
 */
export interface LiveAdapter {
  /** Starts to listen to a room. Returns the function that stops it. */
  subscribe(
    room: string,
    onUpsert: (change: LiveUpsert) => void,
    onRemove: (ref: RecordRef) => void,
  ): () => void
  /** The rooms of a target, for a resource with no `rooms` option. */
  rooms?(target: LiveTarget): readonly string[]
}

interface SharedOptions {
  /** Pushes mirror changes into the resources. */
  readonly live?: LiveAdapter
  /** Sends the browser to the page of a service (the OAuth start). Default: `location.assign`. */
  readonly navigate?: (url: string) => void
}

export type ConfigureOptions = SharedOptions &
  (
    | {
        /** The URL of the API with the base path: `https://app.example.com/biscuit`. */
        readonly baseUrl: string
        readonly fetch?: typeof fetch
        readonly headers?: ClientOptions['headers']
        readonly credentials?: ClientOptions['credentials']
        readonly client?: undefined
      }
    | {
        /** A client of your own, for example a fake in a test. */
        readonly client: BiscuitClient
        readonly baseUrl?: undefined
      }
  )

const NOT_CONFIGURED =
  'The biscuit service has no client. Call biscuit.configure({ baseUrl }) first, for example in the application route.'

export default class BiscuitService extends Service {
  @tracked private options: ConfigureOptions | undefined
  @tracked private stableClient: BiscuitClient | undefined
  /** Grows on each `configure`. A resource reads it, so it loads again from the new client. */
  @tracked epoch = 0
  /** The newest copy of each approval that this tab has seen, by id. */
  @tracked private approvalCache: ReadonlyMap<string, Approval> = new Map()
  @tracked private actionCache: ReadonlyMap<string, ActionMeta> = new Map()
  private actionRequests = new Map<string, Promise<ActionMeta | undefined>>()
  private epochCount = 0

  /** Each connector of the server. Shared: the connect flow and your own code see one list. */
  readonly connectorList = new Remote<true, readonly ConnectorSummary[]>(
    this,
    () => true as const,
    client => client.connectors.list(),
  )

  /** Each connection of the tenant. Shared, so a new or a removed connection shows at once. */
  readonly connectionList = new Remote<true, readonly Connection[]>(
    this,
    () => true as const,
    client => client.connections.list(),
  )

  override willDestroy(): void {
    super.willDestroy()
    this.connectorList.destroy()
    this.connectionList.destroy()
  }

  /** Sets the client. Call it one time, before the first resource reads. */
  configure(options: ConfigureOptions): void {
    this.options = options
    this.stableClient =
      options.client ??
      createClient({
        baseUrl: options.baseUrl,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.headers ? { headers: options.headers } : {}),
        ...(options.credentials ? { credentials: options.credentials } : {}),
      })
    this.epochCount += 1
    this.epoch = this.epochCount
    // A new client can be another person: nothing of the last one stays.
    this.approvalCache = new Map()
    this.actionCache = new Map()
    this.actionRequests = new Map()
  }

  get isConfigured(): boolean {
    return this.stableClient !== undefined
  }

  /** The API client. Throws before `configure`. */
  get client(): BiscuitClient {
    if (!this.stableClient) throw new Error(NOT_CONFIGURED)
    return this.stableClient
  }

  get live(): LiveAdapter | undefined {
    return this.options?.live
  }

  /**
   * A client whose requests stop when `signal` aborts. A client that you passed to `configure`
   * takes no signal: its stale answers are dropped, and its requests run to the end.
   */
  clientFor(signal: AbortSignal): BiscuitClient {
    const options = this.options
    if (!options) throw new Error(NOT_CONFIGURED)
    if (options.client) return options.client
    const send: typeof fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
    return createClient({
      baseUrl: options.baseUrl,
      fetch: (input, init) => send(input, { ...init, signal }),
      ...(options.headers ? { headers: options.headers } : {}),
      ...(options.credentials ? { credentials: options.credentials } : {}),
    })
  }

  /** Sends the browser to another page. The connect flow uses it for the OAuth start. */
  navigate(url: string): void {
    const custom = this.options?.navigate
    if (custom) custom(url)
    else window.location.assign(url)
  }

  /**
   * Runs an action. `done` holds the output. `pending` holds the approval: the host policy asked
   * for a person, and `<BiscuitApprovalCard>` shows it.
   */
  async run<O = unknown>(
    name: string,
    input?: unknown,
    options: { connectionId?: string } = {},
  ): Promise<RunResponse<O>> {
    const { epochCount } = this
    const result = await waitForPromise(this.client.actions.run<O>(name, input, options))
    if (result.status === 'pending') this.keep(result.approval, epochCount)
    return result
  }

  /** Approves a pending write. The server runs the action for real. */
  async approve(id: string): Promise<Approval> {
    const { epochCount } = this
    return this.keep(await waitForPromise(this.client.approvals.approve(id)), epochCount)
  }

  async reject(id: string, reason?: string): Promise<Approval> {
    const { epochCount } = this
    return this.keep(await waitForPromise(this.client.approvals.reject(id, reason)), epochCount)
  }

  /** Remembers an approval, when the client that gave it is still the client. */
  private keep(approval: Approval, epochCount: number): Approval {
    return epochCount === this.epochCount ? this.remember(approval) : approval
  }

  /** The newest copy of an approval that this tab has seen. */
  latestApproval(approval: Approval): Approval {
    return this.approvalCache.get(approval.id) ?? approval
  }

  /** Each approval that this tab decided or got from `run`. */
  get seenApprovals(): readonly Approval[] {
    return [...this.approvalCache.values()]
  }

  remember(approval: Approval): Approval {
    const next = new Map(this.approvalCache)
    next.set(approval.id, approval)
    this.approvalCache = next
    return approval
  }

  /** The title, the description and the risk of an action, when it is loaded. */
  actionMeta(name: string): ActionMeta | undefined {
    return this.actionCache.get(name)
  }

  /** Loads the meta of an action one time. `undefined` when the server does not know it. */
  loadActionMeta(name: string): Promise<ActionMeta | undefined> {
    const running = this.actionRequests.get(name)
    if (running) return running
    const requests = this.actionRequests
    const request = waitForPromise(
      this.client.actions.get(name).then(
        meta => {
          if (requests !== this.actionRequests) return meta
          const next = new Map(this.actionCache)
          next.set(name, meta)
          this.actionCache = next
          return meta
        },
        () => {
          // The card still shows the action name. The next card tries again.
          requests.delete(name)
          return undefined
        },
      ),
    )
    requests.set(name, request)
    return request
  }

  /** The cached connection with this id. Reads the shared list, and loads it when needed. */
  connectionById(id: string): Connection | undefined {
    return this.connectionList.value?.find(connection => connection.id === id)
  }
}

declare module '@ember/service' {
  interface Registry {
    biscuit: BiscuitService
  }
}
