// Who can do what: the hooks of the host app. With no hook, the answer is no.
import {
  BiscuitError,
  type Approval,
  type Caller,
  type ConnectionKind,
  type Json,
} from '@biscuit-ts/core'
import type { ManageContext } from './handler.js'
import { HttpError } from './problem.js'
import type { Setup } from './setup.js'

export interface Access {
  /** Throws `FORBIDDEN` for a caller who cannot manage such a connection. */
  mustManage(
    caller: Caller,
    connectorId: string,
    kind: ConnectionKind,
    context: ManageContext,
  ): Promise<void>
  /** Throws `FORBIDDEN` when the caller sends settings and the host app does not allow them. */
  mustAllowSettings(
    caller: Caller,
    connectorId: string,
    settings: Readonly<Record<string, Json>> | undefined,
  ): Promise<void>
  canSee(caller: Caller, approval: Approval): Promise<boolean>
  visibleApproval(caller: Caller, id: string): Promise<Approval>
  /** Throws when the caller cannot decide the approval. */
  mustDecide(caller: Caller, id: string): Promise<void>
}

function sameRequester(approval: Approval, caller: Caller): boolean {
  if (approval.caller.userId !== undefined || caller.userId !== undefined) {
    return approval.caller.userId === caller.userId
  }
  return approval.caller.agent !== undefined && approval.caller.agent === caller.agent
}

/** A person manages only their own grant. */
function ownsGrant(caller: Caller, kind: ConnectionKind, { connection }: ManageContext): boolean {
  if (kind !== 'user' || caller.userId === undefined) return false
  return connection === undefined || connection.userId === caller.userId
}

function noApproval(id: string): BiscuitError {
  return new BiscuitError('NOT_FOUND', `No approval "${id}".`)
}

export function accessOf({ biscuit, options }: Setup): Access {
  async function canDecide(caller: Caller, approval: Approval): Promise<boolean> {
    if (!options.canApprove) return false
    return (await options.canApprove(caller, approval)) === true
  }

  async function canSee(caller: Caller, approval: Approval): Promise<boolean> {
    return sameRequester(approval, caller) || (await canDecide(caller, approval))
  }

  return {
    async mustManage(caller, connectorId, kind, context) {
      // Fail closed: with no hook, a person manages only their own grant.
      const allowed = options.canManageConnections
        ? (await options.canManageConnections(caller, connectorId, kind, context)) === true
        : ownsGrant(caller, kind, context)
      if (!allowed) {
        throw new HttpError('FORBIDDEN', 'This caller cannot manage that connection.')
      }
    },

    // Fail closed: settings can point the server at a URL, so the host app must allow them.
    async mustAllowSettings(caller, connectorId, settings) {
      if (settings === undefined) return
      const allowed =
        options.canSetConnectionSettings !== undefined &&
        (await options.canSetConnectionSettings(caller, connectorId, settings)) === true
      if (!allowed) {
        throw new HttpError('FORBIDDEN', 'This caller cannot send settings for a connection.')
      }
    },

    canSee,

    async visibleApproval(caller, id) {
      const approval = await biscuit.approvals.get(caller, id)
      if (!(await canSee(caller, approval))) throw noApproval(id)
      return approval
    },

    async mustDecide(caller, id) {
      const approval = await biscuit.approvals.get(caller, id)
      if (await canDecide(caller, approval)) return
      // A caller who cannot see it learns nothing about it.
      if (!sameRequester(approval, caller)) throw noApproval(id)
      throw new HttpError('FORBIDDEN', 'This caller cannot decide approvals.')
    },
  }
}
