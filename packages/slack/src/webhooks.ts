import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Change, Json, SyncContext, WebhookRequest, WebhookSpec } from '@biscuit-ts/core'
import { BiscuitError } from '@biscuit-ts/core'
import { isArray, isPlainObject, isString } from '@sindresorhus/is'
import {
  SIGNATURE_HEADER,
  SIGNATURE_VERSION,
  TIMESTAMP_HEADER,
  TIMESTAMP_TOLERANCE_SECONDS,
} from './endpoints.js'
import {
  channelRecord,
  messageChanges,
  messageId,
  messageRecord,
  ref,
  userRecord,
  workspaceOf,
  type Workspace,
} from './records.js'

type Native = Readonly<Record<string, unknown>>

function header(request: WebhookRequest, name: string): string | undefined {
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(request.headers)) {
    if (key.toLowerCase() === wanted) return value
  }
  return undefined
}

function envelope(request: WebhookRequest): Native | undefined {
  try {
    const value: unknown = JSON.parse(request.rawBody)
    return isPlainObject(value) ? value : undefined
  } catch {
    return undefined
  }
}

/** The signature of a Slack request: `v0=` and the hex HMAC-SHA256 of `v0:<timestamp>:<body>`. */
export function slackSignature(signingSecret: string, timestamp: string, rawBody: string): string {
  const digest = createHmac('sha256', signingSecret)
    .update(`${SIGNATURE_VERSION}:${timestamp}:${rawBody}`)
    .digest('hex')
  return `${SIGNATURE_VERSION}=${digest}`
}

function bad(message: string): never {
  throw new BiscuitError('WEBHOOK_SIGNATURE', message)
}

interface Reaction {
  name: string
  users: string[]
  count: number
}

function reactionsOf(value: unknown): Reaction[] {
  if (!isArray(value)) return []
  return value
    .filter((item): item is Native => isPlainObject(item) && isString(item['name']))
    .map(item => {
      const users = isArray(item['users']) ? item['users'].filter(user => isString(user)) : []
      return {
        name: item['name'] as string,
        users,
        count: Math.max(Number(item['count']) || 0, users.length),
      }
    })
}

/** Adds or removes one reaction of one user in the reaction list of a message. */
export function applyReaction(
  current: unknown,
  change: { name: string; user: string; added: boolean },
): Reaction[] {
  const reactions = reactionsOf(current)
  const found = reactions.find(reaction => reaction.name === change.name)
  const known = found?.users.includes(change.user) ?? false
  if (change.added) {
    if (!found) return [...reactions, { name: change.name, users: [change.user], count: 1 }]
    if (!known) {
      found.users = [...found.users, change.user]
      found.count += 1
    }
    return reactions
  }
  if (!found) return reactions
  if (known) {
    found.users = found.users.filter(user => user !== change.user)
    found.count = Math.max(0, found.count - 1)
  }
  return reactions.filter(reaction => reaction.count > 0)
}

const filled = (value: unknown): value is string => isString(value) && value !== ''

function deletedMessage(event: Native, channel: string): Change[] {
  const ts = event['deleted_ts']
  if (!filled(ts)) return []
  const id = messageId(channel, ts)
  const changes: Change[] = [
    { op: 'delete', ref: ref('message', id) },
    { op: 'delete', ref: ref('thread', id) },
  ]
  // The thread of a deleted reply has one reply less.
  const previous = isPlainObject(event['previous_message']) ? event['previous_message'] : {}
  const root = previous['thread_ts']
  if (filled(root) && root !== ts) {
    changes.push({ op: 'refetch', ref: ref('thread', messageId(channel, root)) })
  }
  return changes
}

function newMessage(event: Native, channel: string, workspace: Workspace): Change[] {
  const changes = messageChanges(event, channel, workspace)
  // A reply: the root has a new `reply_count` and `latest_reply`, and the event does not hold it.
  const root = event['thread_ts']
  if (filled(root) && root !== event['ts']) {
    const id = messageId(channel, root)
    changes.push({ op: 'refetch', ref: ref('message', id) })
    changes.push({ op: 'refetch', ref: ref('thread', id) })
  }
  return changes
}

async function messageEvent(event: Native, context: SyncContext): Promise<Change[]> {
  const workspace = workspaceOf(context.connection)
  const { channel, subtype } = event
  if (!filled(channel)) return []
  if (subtype === 'message_deleted') return deletedMessage(event, channel)
  if (subtype === 'message_changed' || subtype === 'message_replied') {
    // The new state of the message is in `event.message`.
    const message = event['message']
    return isPlainObject(message) ? messageChanges(message, channel, workspace) : []
  }
  return newMessage(event, channel, workspace)
}

/** The message, the name and the user of a reaction. `undefined` for a reaction on a file. */
function reactionOf(
  event: Native,
): { channel: string; ts: string; name: string; user: string } | undefined {
  const { channel, ts, type } = isPlainObject(event['item']) ? event['item'] : {}
  const { reaction: name, user } = event
  if (type !== 'message' || !filled(channel) || !filled(ts)) return undefined
  return isString(name) && isString(user) ? { channel, ts, name, user } : undefined
}

async function reactionEvent(
  event: Native,
  context: SyncContext,
  added: boolean,
): Promise<Change[]> {
  const reaction = reactionOf(event)
  if (!reaction) return []
  const { channel, ts, name, user } = reaction
  const target = ref('message', messageId(channel, ts))
  const existing = await context.record(target)
  if (!existing || !isPlainObject(existing.data)) return [{ op: 'refetch', ref: target }]
  const data = existing.data as Record<string, Json>
  const reactions = applyReaction(data['reactions'], { name, user, added }) as unknown as Json
  const record = messageRecord({ ...data, reactions }, channel, workspaceOf(context.connection))
  return [record ? { op: 'upsert', record } : { op: 'refetch', ref: target }]
}

/**
 * The channel after an event, from the event and the record of the mirror. `undefined`: the two
 * do not hold the whole channel.
 */
function channelAfter(event: Native, known: Native | undefined): Native | undefined {
  const { type, channel } = event
  if (type === 'channel_archive' || type === 'channel_unarchive') {
    return known && { ...known, is_archived: type === 'channel_archive' }
  }
  if (!isPlainObject(channel) || (type === 'channel_rename' && !known)) return undefined
  return { ...known, ...channel }
}

async function channelEvent(event: Native, context: SyncContext): Promise<Change[]> {
  const workspace = workspaceOf(context.connection)
  const value = event['channel']
  const id = isPlainObject(value) ? value['id'] : value
  if (!filled(id)) return []
  const target = ref('channel', id)
  const existing = await context.record(target)
  const next = channelAfter(event, isPlainObject(existing?.data) ? existing.data : undefined)
  const record = next ? channelRecord(next, workspace) : undefined
  // The event does not hold the whole channel: read it again.
  return [record ? { op: 'upsert', record } : { op: 'refetch', ref: target }]
}

/** Membership is not a record. The channel has a new member count: read it again. */
function memberEvent({ channel }: Native): Change[] {
  return filled(channel) ? [{ op: 'refetch', ref: ref('channel', channel) }] : []
}

function userEvent({ user }: Native, context: SyncContext): Change[] {
  const record = isPlainObject(user) ? userRecord(user, workspaceOf(context.connection)) : undefined
  return record ? [{ op: 'upsert', record }] : []
}

type EventHandler = (event: Native, context: SyncContext) => Change[] | Promise<Change[]>

/** The event types that change the mirror. A `Map`, so a type like `constructor` finds nothing. */
const EVENT_HANDLERS: ReadonlyMap<unknown, EventHandler> = new Map<unknown, EventHandler>([
  ['message', messageEvent],
  ['reaction_added', (event, context) => reactionEvent(event, context, true)],
  ['reaction_removed', (event, context) => reactionEvent(event, context, false)],
  ['channel_created', channelEvent],
  ['channel_rename', channelEvent],
  ['channel_archive', channelEvent],
  ['channel_unarchive', channelEvent],
  ['member_joined_channel', memberEvent],
  ['user_change', userEvent],
  ['team_join', userEvent],
])

/** The changes of one Events API event. An event type with no rule gives no change. */
export async function eventChanges(event: Native, context: SyncContext): Promise<Change[]> {
  return (await EVENT_HANDLERS.get(event['type'])?.(event, context)) ?? []
}

/** Refuses a time that is not a count of seconds, or that is too old: it can be a replay. */
function checkTimestamp(timestamp: string, now: Date): void {
  const sent = Number(timestamp)
  if (!/^\d+$/.test(timestamp) || !Number.isFinite(sent)) bad('The timestamp is not valid.')
  if (Math.abs(now.getTime() / 1000 - sent) > TIMESTAMP_TOLERANCE_SECONDS) {
    bad('The Slack request is too old.')
  }
}

function sameText(left: string, right: string): boolean {
  const [a, b] = [Buffer.from(left), Buffer.from(right)]
  return a.length === b.length && timingSafeEqual(a, b)
}

/**
 * The enterprise id of an org-wide install: it is one connection for the whole organization.
 * Each other install is a connection of one team.
 */
function enterpriseOf(body: Native): string | undefined {
  const first = isArray(body['authorizations']) ? body['authorizations'][0] : undefined
  const org = isPlainObject(first) && first['is_enterprise_install'] === true
  return org && filled(body['enterprise_id']) ? body['enterprise_id'] : undefined
}

/**
 * The Events API over HTTP. Socket Mode is out of scope.
 * The secret `signingSecret` is the signing secret of the Slack app of the host.
 */
export function slackWebhooks(options: { now?: () => Date } = {}): WebhookSpec {
  const now = options.now ?? (() => new Date())
  return {
    async verify(request, context) {
      const signature = header(request, SIGNATURE_HEADER)
      const timestamp = header(request, TIMESTAMP_HEADER)
      if (!signature || !timestamp) bad('The Slack signature headers are missing.')
      checkTimestamp(timestamp, now())
      const secret = await context.secret('signingSecret')
      if (!sameText(signature, slackSignature(secret, timestamp, request.rawBody))) {
        bad('The Slack signature does not match.')
      }
      const body = envelope(request)
      if (body?.['type'] === 'url_verification' && isString(body['challenge'])) {
        return { response: { status: 200, body: body['challenge'], contentType: 'text/plain' } }
      }
      return undefined
    },

    deliveryId(request) {
      const id = envelope(request)?.['event_id']
      return isString(id) && id !== '' ? id : undefined
    },

    account(request) {
      const body = envelope(request)
      if (!body) return undefined
      return enterpriseOf(body) ?? (filled(body['team_id']) ? body['team_id'] : undefined)
    },

    async changes(request, context) {
      const body = envelope(request)
      if (body?.['type'] !== 'event_callback' || !isPlainObject(body['event'])) return []
      return eventChanges(body['event'], context)
    },
  }
}
