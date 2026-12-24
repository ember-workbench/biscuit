// The run of an action: pick the connection, ask the policy, and run.
import { randomUUID } from 'node:crypto'
import { isFunction, isString } from '@sindresorhus/is'
import type { RunOptions } from './biscuit.js'
import type { Contexts } from './contexts.js'
import { BiscuitError } from './errors.js'
import { needsReauth, type Grants } from './grants.js'
import { tenantOf, type Runtime } from './runtime.js'
import type {
  Action,
  ActionMeta,
  Approval,
  Caller,
  Connection,
  Policy,
  RateLimit,
  RunResult,
} from './types.js'
import { validateInput } from './validate.js'

export function canRun(item: ActionMeta, connection: Connection): boolean {
  return !item.identities || item.identities.includes(connection.kind)
}

/** The connection that the caller names. */
async function namedConnection(
  { store }: Runtime,
  tenant: string,
  caller: Caller,
  id: string,
): Promise<Connection> {
  const picked = await store.getConnection(tenant, id)
  if (!picked || picked.tenant !== tenant) {
    throw new BiscuitError('NOT_FOUND', `Connection ${id} was not found.`)
  }
  // The grant of one person is for that person. A policy can pick it for another caller.
  if (picked.kind === 'user' && picked.userId !== caller.userId) {
    throw new BiscuitError('REFUSED', `Connection ${id} belongs to another user.`)
  }
  return picked
}

/** The own connection of the caller, else the one install. */
function defaultConnection(
  item: Action,
  caller: Caller,
  usable: readonly Connection[],
): Connection {
  const own = usable.filter(
    ({ kind, userId }) => kind === 'user' && userId !== undefined && userId === caller.userId,
  )
  const installs = usable.filter(connection => connection.kind === 'install')
  const picked =
    own.find(connection => connection.status !== 'needs-reauth') ??
    own[0] ??
    (installs.length === 1 ? installs[0] : undefined)
  if (picked) return picked
  throw new BiscuitError(
    'NO_CONNECTION',
    installs.length > 1
      ? `${item.name}: more than one install connection. Name one.`
      : `${item.name}: no connection of "${item.connector}" for this caller.`,
    { details: { connector: item.connector } },
  )
}

/** The connection that the policy picks, else the default one. */
async function chosenConnection(
  { store, policy, metaOf }: Runtime,
  tenant: string,
  caller: Caller,
  item: Action,
): Promise<Connection> {
  const all = await store.listConnections(tenant, { connector: item.connector })
  const usable = all.filter(
    connection =>
      connection.tenant === tenant &&
      connection.connector === item.connector &&
      connection.status !== 'removed' &&
      canRun(item, connection),
  )
  const chosen = policy?.pickConnection?.(usable, metaOf(item), caller)
  if (!chosen) return defaultConnection(item, caller, usable)
  // The answer of the policy must be one of the connections it got.
  const picked = usable.find(connection => connection.id === chosen.id)
  if (picked) return picked
  throw new BiscuitError(
    'NO_CONNECTION',
    `The policy picked a connection that cannot run ${item.name}.`,
  )
}

/** Throws when the action cannot run with this connection. */
function mustFit(item: Action, picked: Connection): void {
  if (picked.connector !== item.connector) {
    throw new BiscuitError(
      'NO_CONNECTION',
      `Connection ${picked.id} is not a "${item.connector}" connection.`,
    )
  }
  if (picked.status === 'removed') {
    throw new BiscuitError('NO_CONNECTION', `Connection ${picked.id} was removed.`)
  }
  if (!canRun(item, picked)) {
    throw new BiscuitError(
      'NO_CONNECTION',
      `${item.name} cannot run with a "${picked.kind}" connection.`,
    )
  }
  if (picked.status === 'needs-reauth') throw needsReauth(picked, 'connect it again.')
}

/** A write that the policy must allow. */
interface Ask {
  readonly tenant: string
  readonly item: Action
  readonly input: unknown
  readonly connection: Connection
  readonly caller: Caller
}

type Decision = Awaited<ReturnType<NonNullable<Policy['approveWrite']>>> | undefined

/** The answer of the policy. With no policy, a write is refused. */
async function decisionOf({ policy, metaOf }: Runtime, ask: Ask): Promise<Decision> {
  const { item, input, connection, caller } = ask
  if (!policy || !isFunction(policy.approveWrite)) {
    throw new BiscuitError(
      'NO_POLICY',
      `${item.name} is a ${item.risk} action. No policy is set, so it is refused.`,
    )
  }
  return policy.approveWrite({ action: metaOf(item), input, connection, caller })
}

/** The approval to store for a write that waits for a person. */
function pendingApproval(ask: Ask, reason: unknown, now: Date): Approval {
  const { tenant, item, input, connection, caller } = ask
  return {
    id: randomUUID(),
    tenant,
    action: item.name,
    input,
    connectionId: connection.id,
    caller,
    risk: item.risk,
    ...(isString(reason) ? { reason } : {}),
    state: 'pending',
    createdAt: now.toISOString(),
  }
}

/** Asks the policy about a write. An approval: a person must decide. `undefined`: it can run. */
async function askPolicy(runtime: Runtime, ask: Ask): Promise<Approval | undefined> {
  const answer = await decisionOf(runtime, ask)
  if (answer?.decision === 'run') return undefined
  if (answer?.decision === 'ask') {
    return runtime.store.createApproval(pendingApproval(ask, answer.reason, runtime.now()))
  }
  const reason =
    answer?.decision === 'refuse' && isString(answer.reason) ? answer.reason : 'no reason given'
  const { name } = ask.item
  throw new BiscuitError('REFUSED', `The policy refused ${name}: ${reason}`, {
    details: { action: name, reason },
  })
}

export interface Runner {
  execute<O>(
    item: Action,
    input: unknown,
    connection: Connection,
    signal?: AbortSignal,
  ): Promise<{ output: O; rateLimit?: RateLimit }>
  run<O = unknown>(
    name: string,
    input: unknown,
    caller: Caller,
    options?: RunOptions,
  ): Promise<RunResult<O>>
}

export function runnerOf(
  runtime: Runtime,
  { contextFor }: Contexts,
  { markNeedsReauth }: Grants,
): Runner {
  async function execute<O>(
    item: Action,
    input: unknown,
    connection: Connection,
    signal?: AbortSignal,
  ): Promise<{ output: O; rateLimit?: RateLimit }> {
    let rateLimit: RateLimit | undefined
    const context = contextFor(connection, signal, limit => {
      rateLimit = limit
    })
    let output: O
    try {
      output = (await item.run(context, input)) as O
    } catch (error) {
      // An action can find a lost grant with no 401: an error body, or its own check.
      if (error instanceof BiscuitError && error.code === 'NEEDS_REAUTH') {
        await markNeedsReauth(connection)
      }
      throw error
    }
    return rateLimit ? { output, rateLimit } : { output }
  }

  async function run<O = unknown>(
    name: string,
    rawInput: unknown,
    caller: Caller,
    { connectionId, signal }: RunOptions = {},
  ): Promise<RunResult<O>> {
    const tenant = tenantOf(caller)
    const item = runtime.action(name)
    const input = rawInput ?? {}
    validateInput(item, input)
    const connection =
      connectionId === undefined
        ? await chosenConnection(runtime, tenant, caller, item)
        : await namedConnection(runtime, tenant, caller, connectionId)
    mustFit(item, connection)
    if (item.risk !== 'read') {
      const approval = await askPolicy(runtime, { tenant, item, input, connection, caller })
      if (approval) return { status: 'pending', approval }
    }
    const done = await execute<O>(item, input, connection, signal)
    return { status: 'done', ...done }
  }

  return { execute, run }
}
