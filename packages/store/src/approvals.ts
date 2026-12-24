// The approvals, and the changes of state that each one can have.
import type { Approval } from '@biscuit-ts/core'
import type { Context } from './context.js'
import type { Db } from './db.js'
import { StoreError } from './errors.js'
import { APPROVAL_COLUMNS, toApproval } from './rows.js'
import type { PostgresStore } from './store.js'
import { json, need, paramsOf, pgCode, requireTime, text, time, type Param } from './values.js'

type ApprovalState = Approval['state']
type ApprovalPatch = Parameters<PostgresStore['updateApproval']>[2]

/** The states that a change of state can start from. A second approve finds no row. */
const TRANSITIONS: Readonly<Record<ApprovalState, readonly ApprovalState[]>> = {
  pending: [],
  approved: ['pending'],
  rejected: ['pending'],
  expired: ['pending'],
  failed: ['pending', 'approved'],
}

export type ApprovalMethods = Pick<
  PostgresStore,
  'createApproval' | 'getApproval' | 'listApprovals' | 'updateApproval'
>

/** The `set` parts of a change of state, and the guard of the row. */
function stateChange(
  state: ApprovalState,
  decidedAt: string | undefined,
  p: Param,
): { sets: string[]; guard: string } {
  if (!Object.hasOwn(TRANSITIONS, state))
    throw new StoreError('INVALID', 'The patch has an unknown approval state.')
  const sets = [`state = ${p(state)}`]
  // Compare and set: the row changes only from a state that allows it. Of two approves
  // at one time, the second finds no row, because the first holds the row lock.
  const guard = ` and state = any(${p([...TRANSITIONS[state]])}::text[])`
  if (state !== 'failed' || decidedAt !== undefined)
    sets.push(`decided_at = coalesce(${p(time(decidedAt))}::timestamptz, decided_at, now())`)
  return { sets, guard }
}

/** The `set` parts of a patch, and the guard of the row. */
function changesOf(patch: ApprovalPatch, p: Param): { sets: string[]; guard: string } {
  const { state, decidedAt } = patch
  const sets: string[] = []
  if (patch.reason !== undefined) sets.push(`reason = ${p(text(patch.reason))}`)
  if (patch.decidedBy !== undefined) sets.push(`decided_by = ${p(patch.decidedBy)}`)
  if (patch.result !== undefined) sets.push(`result = ${p(json(patch.result))}::jsonb`)
  if (patch.error !== undefined) sets.push(`error = ${p(text(patch.error))}`)
  if (state !== undefined) {
    const change = stateChange(state, decidedAt, p)
    return { sets: [...sets, ...change.sets], guard: change.guard }
  }
  if (decidedAt !== undefined)
    sets.push(`decided_at = ${p(requireTime(decidedAt, '`decidedAt`'))}::timestamptz`)
  return { sets, guard: '' }
}

export function approvalMethods({ s, scoped }: Context): ApprovalMethods {
  const find = async (tx: Db, tenant: string, id: string): Promise<Approval | undefined> => {
    const { rows } = await tx.query(
      `select ${APPROVAL_COLUMNS} from ${s}.approvals where tenant = $1 and id = $2`,
      [tenant, id],
    )
    return rows[0] && toApproval(rows[0])
  }

  return {
    async createApproval(approval) {
      const tenant = need(approval.tenant)
      try {
        const { rows } = await scoped(tenant, tx =>
          tx.query(
            `insert into ${s}.approvals (tenant, id, action, input, connection_id, caller, risk,
               reason, state, created_at, decided_at, decided_by, result, error)
             values ($1, $2, $3, $4::jsonb, $5, $6::jsonb, $7, $8, $9,
               coalesce($10::timestamptz, now()), $11::timestamptz, $12, $13::jsonb, $14)
             returning ${APPROVAL_COLUMNS}`,
            [
              tenant,
              approval.id,
              approval.action,
              json(approval.input),
              approval.connectionId,
              json(approval.caller),
              approval.risk,
              text(approval.reason),
              approval.state,
              time(approval.createdAt),
              time(approval.decidedAt),
              approval.decidedBy ?? null,
              json(approval.result),
              text(approval.error),
            ],
          ),
        )
        return toApproval(rows[0]!)
      } catch (error) {
        if (pgCode(error) === '23505')
          throw new StoreError('CONFLICT', `The approval ${approval.id} exists already.`)
        throw error
      }
    },

    async getApproval(tenant, id) {
      need(tenant)
      return scoped(tenant, tx => find(tx, tenant, id))
    },

    async listApprovals(tenant, filter = {}) {
      need(tenant)
      const { rows } = await scoped(tenant, tx =>
        tx.query(
          `select ${APPROVAL_COLUMNS} from ${s}.approvals
           where tenant = $1 and ($2::text is null or state = $2)
           order by created_at desc, id`,
          [tenant, filter.state ?? null],
        ),
      )
      return rows.map(toApproval)
    },

    async updateApproval(tenant, id, patch) {
      need(tenant)
      const params: unknown[] = [tenant, id]
      const { sets, guard } = changesOf(patch, paramsOf(params))
      return scoped(tenant, async tx => {
        if (sets.length > 0) {
          const { rows } = await tx.query(
            `update ${s}.approvals set ${sets.join(', ')}
             where tenant = $1 and id = $2${guard} returning ${APPROVAL_COLUMNS}`,
            params,
          )
          if (rows[0]) return toApproval(rows[0])
        }
        const now = await find(tx, tenant, id)
        if (!now) throw new StoreError('NOT_FOUND', `No approval ${id} in this tenant.`)
        // Two readers can both see that a pending approval is too old. The second one changes
        // nothing and gets the expired approval. Each other repeat is an error.
        const again = patch.state === 'expired' && now.state === 'expired'
        if (sets.length === 0 || again) return now
        throw new StoreError(
          'APPROVAL_STATE',
          `The approval ${id} is ${String(now.state)}: it cannot change to ${String(patch.state)}.`,
        )
      })
    },
  }
}
