// The approvals of the memory store.
import { BiscuitError } from './errors.js'
import { copy, need, time } from './memory-util.js'
import type { Approval, Store } from './types.js'

type ApprovalState = Approval['state']
/** The states that a change of state can start from. The Postgres store has the same table. */
const TRANSITIONS: Readonly<Record<ApprovalState, readonly ApprovalState[]>> = {
  pending: [],
  approved: ['pending'],
  rejected: ['pending'],
  expired: ['pending'],
  failed: ['pending', 'approved'],
}

/** The fields that have a value. */
function given<T extends object>(fields: T): { [K in keyof T]?: NonNullable<T[K]> } {
  const some = Object.entries(fields).filter(([, value]) => value !== undefined)
  return Object.fromEntries(some) as { [K in keyof T]?: NonNullable<T[K]> }
}

/** `true` when the state can change. `false`: it has this state already. Else it throws. */
function mayChange({ id, state }: Approval, to: ApprovalState): boolean {
  if (!Object.hasOwn(TRANSITIONS, to)) {
    throw new BiscuitError('INVALID_INPUT', 'The patch has an unknown approval state.')
  }
  // Compare and set. No `await` comes between the read and the write, so of two approves
  // at one time, one wins and one throws.
  if (TRANSITIONS[to].includes(state)) return true
  // Two readers can both see that a pending approval is too old. The second changes nothing.
  if (to === 'expired' && state === 'expired') return false
  throw new BiscuitError('REFUSED', `Approval ${id} is ${state}. It cannot change to ${to}.`, {
    details: { approvalId: id, state, to },
  })
}

type Patch = Parameters<Store['updateApproval']>[2]

/** A decision gets a time. A failure after an approve keeps the time of the approve. */
function decisionTime(
  approval: Approval,
  { state, decidedAt }: Patch,
  now: () => Date,
): string | undefined {
  if (state === undefined || state === 'failed') return decidedAt
  return decidedAt ?? approval.decidedAt ?? now().toISOString()
}

type ApprovalStore = Pick<
  Store,
  'createApproval' | 'getApproval' | 'listApprovals' | 'updateApproval'
>

export function approvalStore(now: () => Date): ApprovalStore {
  const approvals = new Map<string, Approval>()
  return {
    async createApproval(approval) {
      need(approval.tenant)
      if (approvals.has(approval.id)) {
        throw new BiscuitError('INVALID_INPUT', `Approval ${approval.id} exists already.`)
      }
      approvals.set(approval.id, copy(approval))
      return copy(approval)
    },
    async getApproval(tenant, id) {
      const approval = approvals.get(id)
      return approval?.tenant === need(tenant) ? copy(approval) : undefined
    },
    async listApprovals(tenant, filter = {}) {
      need(tenant)
      return [...approvals.values()]
        .filter(
          approval =>
            approval.tenant === tenant &&
            (filter.state === undefined || approval.state === filter.state),
        )
        .sort((a, b) => time(b.createdAt) - time(a.createdAt) || (a.id < b.id ? -1 : 1))
        .map(copy)
    },
    async updateApproval(tenant, id, patch) {
      const approval = approvals.get(id)
      if (approval?.tenant !== need(tenant)) {
        throw new BiscuitError('NOT_FOUND', `Approval ${id} was not found.`)
      }
      if (patch.state !== undefined && !mayChange(approval, patch.state)) return copy(approval)
      const decidedAt = decisionTime(approval, patch, now)
      const { state, decidedBy, reason, result, error } = patch
      // Only these fields change. The id, the tenant, the action, the input and the caller stay.
      const updated: Approval = {
        ...approval,
        ...given({ state, decidedAt, decidedBy, reason, result: copy(result), error }),
      }
      approvals.set(id, updated)
      return copy(updated)
    },
  }
}
