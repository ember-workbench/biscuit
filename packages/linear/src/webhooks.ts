import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import {
  BiscuitError,
  type AuthContext,
  type Change,
  type WebhookRequest,
  type WebhookSpec,
} from '@biscuit-ts/core'
import is from '@sindresorhus/is'
import {
  commentRecord,
  cycleRecord,
  issueChanges,
  labelRecord,
  projectRecord,
  ref,
  toComment,
  toCycle,
  toIssue,
  toLabel,
  toProject,
  toUser,
  userRecord,
  type LinearType,
} from './records.js'
import { UNVERIFIED } from './unverified.js'

/** The header with the signature: the hex HMAC-SHA256 of the raw body. Verified from the SDK. */
export const SIGNATURE_HEADER = 'linear-signature'
/** The name of the secret that holds the signing secret of the webhook. */
export const SIGNING_SECRET = 'signingSecret'
/** A delivery older or newer than this is refused. The SDK of Linear uses the same value. */
export const TIMESTAMP_TOLERANCE_MS = 60_000

function header(request: WebhookRequest, name: string): string | undefined {
  const direct = request.headers[name]
  if (is.string(direct)) return direct
  for (const [key, value] of Object.entries(request.headers)) {
    if (key.toLowerCase() === name) return value
  }
  return undefined
}

function body(request: WebhookRequest): Readonly<Record<string, unknown>> | undefined {
  try {
    const parsed: unknown = JSON.parse(request.rawBody)
    return is.plainObject(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function refuse(reason: string): never {
  throw new BiscuitError('WEBHOOK_SIGNATURE', `Linear webhook: ${reason}.`)
}

/** The signature of a raw body, as Linear computes it. */
export function signature(rawBody: string, secret: string): string {
  return createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')
}

async function verify(request: WebhookRequest, context: AuthContext): Promise<void> {
  const given = header(request, SIGNATURE_HEADER)
  if (!given) refuse('the signature header is missing')
  const secret = await context.secret(SIGNING_SECRET)
  const expected = Buffer.from(signature(request.rawBody, secret), 'hex')
  const actual = /^[0-9a-f]+$/i.test(given) ? Buffer.from(given, 'hex') : Buffer.alloc(0)
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    refuse('the signature is wrong')
  }
  // The time is in the signed body, so no one can change it.
  const timestamp = body(request)?.['webhookTimestamp']
  if (!is.number(timestamp) || !Number.isFinite(timestamp)) refuse('the body has no timestamp')
  if (Math.abs(Date.now() - timestamp) > TIMESTAMP_TOLERANCE_MS) refuse('the timestamp is stale')
}

type Handler = (data: unknown, url: string | undefined) => Change[]

/** The webhook `type` values that the mirror follows. */
const HANDLERS: Readonly<Record<string, { type: LinearType; changes: Handler }>> = {
  Issue: { type: 'issue', changes: data => issueChanges(toIssue(data)) },
  Comment: {
    type: 'comment',
    changes: (data, url) => [{ op: 'upsert', record: commentRecord(toComment(data, url)) }],
  },
  Project: {
    type: 'project',
    changes: data => [{ op: 'upsert', record: projectRecord(toProject(data)) }],
  },
  Cycle: { type: 'cycle', changes: data => [{ op: 'upsert', record: cycleRecord(toCycle(data)) }] },
  IssueLabel: {
    type: 'issue_label',
    changes: data => [{ op: 'upsert', record: labelRecord(toLabel(data)) }],
  },
  User: { type: 'user', changes: data => [{ op: 'upsert', record: userRecord(toUser(data)) }] },
}

/** The webhook event types that give changes. Subscribe the webhook to these. */
export const WEBHOOK_TYPES: readonly string[] = Object.keys(HANDLERS)

/**
 * Turns a Linear webhook body into changes. The body holds the whole object, so a create or
 * an update is an upsert with no request. A `remove` is a delete.
 * An event of another type, or with no `data.id`, gives no change.
 */
export function webhookChanges(payload: Readonly<Record<string, unknown>>): Change[] {
  const { type } = payload
  const handler = is.string(type) && Object.hasOwn(HANDLERS, type) ? HANDLERS[type] : undefined
  const data = payload['data']
  if (!handler || !is.plainObject(data) || !is.nonEmptyString(data['id'])) return []
  if (payload['action'] === UNVERIFIED.webhookActions.remove) {
    // The record id of an issue is its identifier.
    const id = handler.type === 'issue' ? data['identifier'] : data['id']
    return is.nonEmptyString(id) ? [{ op: 'delete', ref: ref(handler.type, id) }] : []
  }
  if (handler.type === 'issue' && !is.nonEmptyString(data['identifier'])) return []
  const url = is.nonEmptyString(payload['url']) ? payload['url'] : undefined
  return handler.changes(data, url)
}

export const webhooks: WebhookSpec = {
  verify,
  /** The `Linear-Delivery` header. With no header: a hash of the body, so a resend is dropped. */
  deliveryId(request) {
    const id = header(request, UNVERIFIED.deliveryHeader)
    if (is.nonEmptyString(id)) return id
    return `body:${createHash('sha256').update(request.rawBody, 'utf8').digest('hex')}`
  },
  /** The workspace: `organizationId` of the body. It is the account of each connection. */
  account(request) {
    const id = body(request)?.['organizationId']
    return is.nonEmptyString(id) ? id : undefined
  },
  async changes(request) {
    const payload = body(request)
    return payload ? webhookChanges(payload) : []
  },
}
