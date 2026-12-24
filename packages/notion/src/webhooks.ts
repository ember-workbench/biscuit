// Notion webhooks.
//
// Confirmed in `@notionhq/client` 5.35.0 (`webhooks.ts`, `api-endpoints/webhooks.ts`):
// - The header `X-Notion-Signature` is `sha256=<hex>`: HMAC-SHA256 of the raw body, keyed with
//   the verification token of the subscription.
// - Each event has `id`, `timestamp`, `workspace_id`, `type`, `entity` and `attempt_number`.
// - There are 32 event types. An event carries ids, not content.
//
// UNVERIFIED (from memory of the Notion documentation, not in the SDK source):
// - The first request to a new subscription is the JSON body `{ "verification_token": "…" }`.
//   A person then pastes that token in the integration settings of Notion.
// - That first request has no signature.

import { createHmac, timingSafeEqual } from 'node:crypto'
import {
  BiscuitError,
  type Change,
  type MirrorRecord,
  type RecordRef,
  type WebhookRequest,
  type WebhookSpec,
} from '@biscuit-ts/core'
import { isArray, isNonEmptyString, isPlainObject, isString } from '@sindresorhus/is'
import { dashed } from './ids.js'
import { NOTION } from './constants.js'
import { ref } from './records.js'

/** The name of the secret that holds the verification token of the webhook subscription. */
export const WEBHOOK_SECRET = 'webhookVerificationToken'

const SIGNATURE_HEADER = 'x-notion-signature'
const PREFIX = 'sha256='

/** What the connector does with each event type. */
export type EventHandling =
  | {
      readonly op: 'refetch' | 'delete'
      readonly type: 'page' | 'database' | 'data_source' | 'comment'
    }
  | { readonly op: 'ignore'; readonly reason: string }

const NO_RECORD = 'The mirror has no record of this type.'
const page = (op: 'refetch' | 'delete'): EventHandling => ({ op, type: 'page' })
const database = (op: 'refetch' | 'delete'): EventHandling => ({ op, type: 'database' })
const dataSource = (op: 'refetch' | 'delete'): EventHandling => ({ op, type: 'data_source' })
const comment = (op: 'refetch' | 'delete'): EventHandling => ({ op, type: 'comment' })

/** The 32 event types of `api-endpoints/webhooks.ts`. A test compares the keys with that file. */
export const WEBHOOK_EVENTS: Readonly<Record<string, EventHandling>> = {
  'comment.created': comment('refetch'),
  'comment.updated': comment('refetch'),
  'comment.deleted': comment('delete'),
  'data_source.content_updated': dataSource('refetch'),
  'data_source.created': dataSource('refetch'),
  'data_source.deleted': dataSource('delete'),
  'data_source.moved': dataSource('refetch'),
  'data_source.schema_updated': dataSource('refetch'),
  'data_source.undeleted': dataSource('refetch'),
  'database.content_updated': database('refetch'),
  'database.created': database('refetch'),
  'database.deleted': database('delete'),
  'database.moved': database('refetch'),
  'database.schema_updated': database('refetch'),
  'database.undeleted': database('refetch'),
  'file_upload.completed': { op: 'ignore', reason: NO_RECORD },
  'file_upload.created': { op: 'ignore', reason: NO_RECORD },
  'file_upload.expired': { op: 'ignore', reason: NO_RECORD },
  'file_upload.upload_failed': { op: 'ignore', reason: NO_RECORD },
  'page.content_updated': page('refetch'),
  'page.created': page('refetch'),
  'page.deleted': page('delete'),
  'page.locked': page('refetch'),
  'page.moved': page('refetch'),
  'page.permissions_updated': page('refetch'),
  'page.properties_updated': page('refetch'),
  'page.transcription_block.transcript_deleted': page('refetch'),
  'page.undeleted': page('refetch'),
  'page.unlocked': page('refetch'),
  'view.created': { op: 'ignore', reason: NO_RECORD },
  'view.deleted': { op: 'ignore', reason: NO_RECORD },
  'view.updated': { op: 'ignore', reason: NO_RECORD },
}

function header(request: WebhookRequest, name: string): string | undefined {
  for (const [key, value] of Object.entries(request.headers)) {
    if (key.toLowerCase() === name) return value
  }
  return undefined
}

function payload(request: WebhookRequest): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(request.rawBody)
    return isPlainObject(value) ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * The verification token of the first request to a new subscription, or `undefined` for any
 * other body. The host app can call it in its webhook route to store the token as the secret
 * `webhookVerificationToken`. The value is a secret: do not log it.
 */
export function verificationTokenOf(rawBody: string): string | undefined {
  let value: unknown
  try {
    value = JSON.parse(rawBody)
  } catch {
    return undefined
  }
  if (!isPlainObject(value) || 'type' in value) return undefined
  const token = value['verification_token']
  return isNonEmptyString(token) ? token : undefined
}

/** The value of `X-Notion-Signature` for a body, as `signWebhookPayload` of the SDK makes it. */
export function signatureOf(rawBody: string, verificationToken: string): string {
  return PREFIX + createHmac('sha256', verificationToken).update(rawBody, 'utf8').digest('hex')
}

/** `true` when the signature is the HMAC of the body. The compare takes constant time. */
export function validSignature(
  rawBody: string,
  signature: string | undefined,
  verificationToken: string,
): boolean {
  if (!isString(signature) || !signature.startsWith(PREFIX)) return false
  const given = signature.slice(PREFIX.length).toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(given)) return false
  const expected = signatureOf(rawBody, verificationToken).slice(PREFIX.length)
  return timingSafeEqual(Buffer.from(given, 'hex'), Buffer.from(expected, 'hex'))
}

function handlingOf(type: unknown): EventHandling | undefined {
  return isString(type) && Object.hasOwn(WEBHOOK_EVENTS, type) ? WEBHOOK_EVENTS[type] : undefined
}

export const webhooks: WebhookSpec = {
  async verify(request, context) {
    const signature = header(request, SIGNATURE_HEADER)
    // The first request of a subscription (unverified shape, see the top of this file). It
    // changes nothing in the mirror, so it gets a 200 with no signature check.
    if (signature === undefined && verificationTokenOf(request.rawBody) !== undefined) {
      return { response: { status: 200, body: 'OK' } }
    }
    const token = await context.secret(WEBHOOK_SECRET)
    if (!validSignature(request.rawBody, signature, token)) {
      throw new BiscuitError('WEBHOOK_SIGNATURE', 'The Notion webhook signature is not valid.')
    }
    return undefined
  },

  // A resend of one event has the same `id` and a higher `attempt_number`.
  deliveryId(request) {
    const id = payload(request)?.['id']
    return isNonEmptyString(id) ? id : undefined
  },

  account(request) {
    const workspace = payload(request)?.['workspace_id']
    return isNonEmptyString(workspace) ? dashed(workspace) : undefined
  },

  async changes(request, context) {
    const event = payload(request)
    const handling = event && handlingOf(event['type'])
    if (!handling || handling.op === 'ignore') return []
    const entity = event['entity']
    if (!isPlainObject(entity) || !isNonEmptyString(entity['id'])) return []
    const target = ref(handling.type, entity['id'])
    const changes: Change[] = [{ op: handling.op, ref: target }]
    // A page that is a work item has a second record of the type `task`, with the same id.
    if (handling.type === 'page') changes.push({ op: handling.op, ref: ref('task', entity['id']) })
    if (handling.type === 'comment' && handling.op === 'refetch') {
      const thread = await discussionOf(event, context)
      if (thread) changes.push(thread)
    }
    return changes
  },
}

/** The first person of an event. */
function authorOf(event: Record<string, unknown>): { author?: RecordRef } {
  const authors = isArray(event['authors']) ? event['authors'] : []
  for (const candidate of authors) {
    if (isPlainObject(candidate) && isNonEmptyString(candidate['id'])) {
      return { author: ref('user', candidate['id']) }
    }
  }
  return {}
}

/** The record of a discussion, from the event of one of its comments. */
function threadRecord(
  id: string,
  event: Record<string, unknown>,
  page: { id: string | undefined; scope: string | undefined },
): MirrorRecord {
  const { timestamp } = event
  const hasTime = isNonEmptyString(timestamp)
  return {
    connector: NOTION,
    type: 'discussion',
    id,
    data: { id, ...(page.id ? { page_id: page.id } : {}) },
    ...(hasTime ? { updatedAt: timestamp } : {}),
    ...(page.scope ? { scope: page.scope } : {}),
    shared: {
      type: 'thread',
      ...(page.id ? { container: page.id } : {}),
      ...authorOf(event),
      ...(hasTime ? { startedAt: timestamp } : {}),
    },
  }
}

/**
 * A comment event names its discussion and its page. When the mirror has no record of the
 * discussion, this makes one from the event, so that the message has a thread to point at.
 */
async function discussionOf(
  event: Record<string, unknown>,
  context: Parameters<WebhookSpec['changes']>[1],
): Promise<Change | undefined> {
  const { data } = event
  if (!isPlainObject(data) || !isNonEmptyString(data['discussion_id'])) return undefined
  const discussion = ref('discussion', data['discussion_id'])
  if (await context.record(discussion)) return undefined
  const pageId = isNonEmptyString(data['page_id']) ? dashed(data['page_id']) : undefined
  const page = pageId ? await context.record(ref('page', pageId)) : undefined
  return {
    op: 'upsert',
    record: threadRecord(discussion.id, event, { id: pageId, scope: page?.scope }),
  }
}
