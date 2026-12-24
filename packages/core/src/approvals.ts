// The approvals: a write that waits for a person, and the run after a yes.
import type { BiscuitApprovals } from './biscuit.js'
import { BiscuitError } from './errors.js'
import { needsReauth } from './grants.js'
import { canRun, type Runner } from './run.js'
import { tenantOf, type Runtime } from './runtime.js'
import type { Action, Approval, Caller, Connection } from './types.js'
import { errorMessage, redact, secretValues } from './util.js'
import { validateInput } from './validate.js'

const APPROVAL_CLAIM = 'biscuit.approval'
const DEFAULT_TTL_SECONDS = 86_400

function mustBePending(approval: Approval): void {
  if (approval.state !== 'pending') {
    throw new BiscuitError(
      'REFUSED',
      `Approval ${approval.id} is ${approval.state}. It cannot be decided again.`,
      {
        details: { approvalId: approval.id, state: approval.state },
      },
    )
  }
}

export function approvalsOf(
  { store, now, action, options }: Runtime,
  { execute }: Runner,
): BiscuitApprovals {
  const approvalTtlMs = (options.approvalTtlSeconds ?? DEFAULT_TTL_SECONDS) * 1000
  const approving = new Set<string>()

  async function current(approval: Approval): Promise<Approval> {
    if (approval.state !== 'pending') return approval
    if (Date.parse(approval.createdAt) + approvalTtlMs > now().getTime()) return approval
    try {
      return await store.updateApproval(approval.tenant, approval.id, { state: 'expired' })
    } catch (error) {
      // This read was stale: a decision won the race, and the store refused to expire a decided
      // approval. The stored approval is the truth.
      const fresh = await store.getApproval(approval.tenant, approval.id)
      if (!fresh || fresh.tenant !== approval.tenant || fresh.state === 'pending') throw error
      return fresh
    }
  }

  /**
   * Writes a decision. The store allows it only from `pending`. When another process decided
   * first, the store throws: the caller gets `REFUSED`, not the error of the store.
   */
  async function decide(tenant: string, id: string, patch: Partial<Approval>): Promise<Approval> {
    try {
      return await store.updateApproval(tenant, id, patch)
    } catch (error) {
      const fresh = await store.getApproval(tenant, id).catch(() => undefined)
      if (!fresh || fresh.tenant !== tenant || fresh.state === 'pending') throw error
      mustBePending(fresh)
      throw error
    }
  }

  async function approvalOf(caller: Caller, id: string): Promise<Approval> {
    const tenant = tenantOf(caller)
    const approval = await store.getApproval(tenant, id)
    if (!approval || approval.tenant !== tenant) {
      throw new BiscuitError('NOT_FOUND', `Approval ${id} was not found.`)
    }
    return current(approval)
  }

  /** Who decided, and when. */
  function decidedBy({ userId }: Caller): Partial<Approval> {
    return {
      decidedAt: now().toISOString(),
      ...(userId === undefined ? {} : { decidedBy: userId }),
    }
  }

  /** The connection of the approval, when it can still run the action. */
  async function connectionOf(
    approval: Approval,
    tenant: string,
    item: Action,
  ): Promise<Connection> {
    const connection = await store.getConnection(tenant, approval.connectionId)
    if (!connection || connection.tenant !== tenant || connection.status === 'removed') {
      throw new BiscuitError('NO_CONNECTION', `Connection ${approval.connectionId} is gone.`)
    }
    if (connection.connector !== item.connector || !canRun(item, connection)) {
      throw new BiscuitError(
        'NO_CONNECTION',
        `Connection ${connection.id} cannot run ${item.name}.`,
      )
    }
    if (connection.status === 'needs-reauth') throw needsReauth(connection, 'connect it again.')
    return connection
  }

  /** Runs the action of an approved approval, and stores the result or the error. */
  async function runApproved(approval: Approval, tenant: string): Promise<Approval> {
    let secrets: string[] = []
    let output: unknown
    try {
      const item = action(approval.action)
      const connection = await connectionOf(approval, tenant, item)
      validateInput(item, approval.input)
      secrets = secretValues(await store.getCredentials(connection.id))
      output = (await execute(item, approval.input, connection)).output
    } catch (error) {
      return store.updateApproval(tenant, approval.id, {
        state: 'failed',
        error: redact(errorMessage(error), secrets, 500),
      })
    }
    // Outside the `try`: the action ran, so a fault of the store must not say that it failed.
    return store.updateApproval(tenant, approval.id, { result: output })
  }

  return {
    async list(caller, filter) {
      const tenant = tenantOf(caller)
      const all = await store.listApprovals(tenant)
      const out: Approval[] = []
      for (const approval of all) {
        if (approval.tenant !== tenant) continue
        const fresh = await current(approval)
        if (filter?.state === undefined || fresh.state === filter.state) out.push(fresh)
      }
      return out
    },
    get: approvalOf,
    async approve(id, by) {
      const tenant = tenantOf(by)
      if (approving.has(id)) {
        throw new BiscuitError('REFUSED', `Approval ${id} is being decided.`)
      }
      approving.add(id)
      try {
        const approval = await approvalOf(by, id)
        mustBePending(approval)
        // The claim is atomic in the store, so a second process cannot run the action too.
        if (!(await store.claimDelivery(APPROVAL_CLAIM, `${tenant}:${id}`))) {
          throw new BiscuitError('REFUSED', `Approval ${id} was decided already.`)
        }
        await decide(tenant, id, { state: 'approved', ...decidedBy(by) })
        return await runApproved(approval, tenant)
      } finally {
        approving.delete(id)
      }
    },
    async reject(id, by, reason) {
      const tenant = tenantOf(by)
      const approval = await approvalOf(by, id)
      mustBePending(approval)
      if (approving.has(id) || !(await store.claimDelivery(APPROVAL_CLAIM, `${tenant}:${id}`))) {
        throw new BiscuitError('REFUSED', `Approval ${id} was decided already.`)
      }
      return decide(tenant, id, {
        state: 'rejected',
        ...decidedBy(by),
        ...(reason === undefined ? {} : { error: reason.slice(0, 500) }),
      })
    },
  }
}
