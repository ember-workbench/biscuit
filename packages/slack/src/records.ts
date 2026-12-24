import type {
  Change,
  Connection,
  Json,
  MirrorRecord,
  NativeType,
  RecordRef,
} from '@biscuit-ts/core'
import { isArray, isBoolean, isNumber, isPlainObject, isString } from '@sindresorhus/is'
import { permalink } from './endpoints.js'
import { isoAt } from './time.js'

type Native = Readonly<Record<string, unknown>>

export const CONNECTOR = 'slack'

export const types: readonly NativeType[] = [
  { name: 'channel', title: 'Channel' },
  { name: 'message', title: 'Message', shared: 'message' },
  { name: 'thread', title: 'Thread', shared: 'thread' },
  { name: 'user', title: 'User', shared: 'person' },
]

/** What the mapping needs from the connection. */
export interface Workspace {
  /** For example `https://acme.slack.com/`. Permalinks need it. */
  readonly workspaceUrl?: string
  /** The team id. It is the `scope` of a user record. */
  readonly teamId?: string
}

export function workspaceOf(connection: Pick<Connection, 'meta' | 'account'>): Workspace {
  const { workspaceUrl, teamId } = connection.meta
  return {
    ...(isString(workspaceUrl) ? { workspaceUrl } : {}),
    teamId: isString(teamId) ? teamId : connection.account,
  }
}

/** A Slack timestamp (`1712345678.000200`) as an ISO time. */
export function tsToIso(ts: unknown): string | undefined {
  const seconds = Number(ts)
  if (!(isString(ts) || isNumber(ts)) || ts === '' || !Number.isFinite(seconds)) return undefined
  return isoAt(seconds * 1000)
}

/** The record id of a message: the channel id, a colon, the `ts`. A `ts` is unique in a channel only. */
export function messageId(channel: string, ts: string): string {
  return `${channel}:${ts}`
}

export function parseMessageId(id: string): { channel: string; ts: string } | undefined {
  const at = id.indexOf(':')
  if (at <= 0 || at === id.length - 1) return undefined
  return { channel: id.slice(0, at), ts: id.slice(at + 1) }
}

export const ref = (type: string, id: string): RecordRef => ({ connector: CONNECTOR, type, id })

function text(value: unknown): string {
  return isString(value) ? value : ''
}

function firstLine(value: string, max = 80): string | undefined {
  const line = value.split('\n').find(part => part.trim() !== '')
  if (!line) return undefined
  const trimmed = line.trim()
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed
}

function authorOf(message: Native): RecordRef | undefined {
  return isString(message['user']) && message['user'] !== ''
    ? ref('user', message['user'])
    : undefined
}

/** `true` for the root message of a thread. */
export function isThreadRoot(message: Native): boolean {
  return isString(message['ts']) && message['thread_ts'] === message['ts']
}

/**
 * A message → the shared `message`. `scope` is the channel id, so a host app can hide a
 * private channel. Reactions stay in `data.reactions`.
 */
export function messageRecord(
  message: Native,
  channel: string,
  workspace: Workspace = {},
): MirrorRecord | undefined {
  const ts = message['ts']
  if (!isString(ts) || ts === '' || channel === '') return undefined
  const threadTs = isString(message['thread_ts']) ? message['thread_ts'] : undefined
  const body = text(message['text'])
  const edited = isPlainObject(message['edited']) ? tsToIso(message['edited']['ts']) : undefined
  const author = authorOf(message)
  const sentAt = tsToIso(ts)
  const updatedAt = edited ?? sentAt
  const title = firstLine(body)
  return {
    connector: CONNECTOR,
    type: 'message',
    id: messageId(channel, ts),
    data: { ...message, channel } as Json,
    ...(workspace.workspaceUrl
      ? { url: permalink(workspace.workspaceUrl, channel, ts, threadTs) }
      : {}),
    text: body,
    ...(title ? { title } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    scope: channel,
    shared: {
      type: 'message',
      body,
      ...(author ? { author } : {}),
      ...(threadTs ? { thread: ref('thread', messageId(channel, threadTs)) } : {}),
      ...(sentAt ? { sentAt } : {}),
    },
  }
}

/** The root message of a thread → the shared `thread`. `undefined` when it is not a root. */
export function threadRecord(
  message: Native,
  channel: string,
  workspace: Workspace = {},
): MirrorRecord | undefined {
  const ts = message['ts']
  if (!isString(ts) || !isThreadRoot(message) || channel === '') return undefined
  const body = text(message['text'])
  const author = authorOf(message)
  const startedAt = tsToIso(ts)
  const updatedAt = tsToIso(message['latest_reply']) ?? startedAt
  const title = firstLine(body)
  const data: Record<string, Json> = { channel, thread_ts: ts }
  for (const key of ['reply_count', 'reply_users_count', 'latest_reply', 'reply_users', 'user']) {
    const value = message[key]
    if (isString(value) || isNumber(value) || isBoolean(value)) data[key] = value
    else if (isArray(value)) data[key] = value.filter(item => isString(item))
  }
  return {
    connector: CONNECTOR,
    type: 'thread',
    id: messageId(channel, ts),
    data,
    ...(workspace.workspaceUrl ? { url: permalink(workspace.workspaceUrl, channel, ts) } : {}),
    text: body,
    ...(title ? { title } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    scope: channel,
    shared: {
      type: 'thread',
      ...(title ? { title } : {}),
      container: channel,
      ...(author ? { author } : {}),
      ...(startedAt ? { startedAt } : {}),
    },
  }
}

/** The changes of one message: the message, and the thread when it is a root. */
export function messageChanges(
  message: Native,
  channel: string,
  workspace: Workspace = {},
): Change[] {
  const changes: Change[] = []
  const record = messageRecord(message, channel, workspace)
  if (record) changes.push({ op: 'upsert', record })
  const thread = threadRecord(message, channel, workspace)
  if (thread) changes.push({ op: 'upsert', record: thread })
  return changes
}

/** A user → the shared `person`. The email is there only with the scope `users:read.email`. */
export function userRecord(user: Native, workspace: Workspace = {}): MirrorRecord | undefined {
  const id = user['id']
  if (!isString(id) || id === '') return undefined
  const profile = isPlainObject(user['profile']) ? user['profile'] : {}
  const pick = (...values: unknown[]): string | undefined =>
    values.find((value): value is string => isString(value) && value.trim() !== '')
  const handle = pick(profile['display_name'], user['name'])
  const name = pick(user['real_name'], profile['real_name'], handle) ?? id
  const email = pick(profile['email'])
  const avatarUrl = pick(profile['image_192'], profile['image_72'], profile['image_48'])
  const scope = pick(user['team_id'], workspace.teamId)
  const updatedAt =
    isNumber(user['updated']) && user['updated'] > 0 ? isoAt(user['updated'] * 1000) : undefined
  const title = pick(profile['title'])
  return {
    connector: CONNECTOR,
    type: 'user',
    id,
    data: user as Json,
    ...(workspace.workspaceUrl
      ? { url: `${workspace.workspaceUrl.replace(/\/+$/, '')}/team/${id}` }
      : {}),
    title: name,
    text: [name, handle, title].filter(Boolean).join('\n'),
    ...(updatedAt ? { updatedAt } : {}),
    ...(scope ? { scope } : {}),
    shared: {
      type: 'person',
      name,
      ...(handle ? { handle } : {}),
      ...(email ? { email } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
      bot: user['is_bot'] === true,
    },
  }
}

/** A channel, a private channel, a DM or a group DM. No shared type: it is the `scope`. */
export function channelRecord(
  channel: Native,
  workspace: Workspace = {},
): MirrorRecord | undefined {
  const id = channel['id']
  if (!isString(id) || id === '') return undefined
  const name = isString(channel['name']) && channel['name'] !== '' ? channel['name'] : undefined
  const title = name
    ? `#${name}`
    : channel['is_im'] === true && isString(channel['user'])
      ? `DM with ${channel['user']}`
      : id
  const part = (key: string): string => {
    const value = channel[key]
    return isPlainObject(value) ? text(value['value']) : ''
  }
  // `updated` is in milliseconds, `created` in seconds.
  const updated = isNumber(channel['updated']) && channel['updated'] > 0 ? channel['updated'] : 0
  const created = isNumber(channel['created']) && channel['created'] > 0 ? channel['created'] : 0
  const time = updated > 0 ? updated : created * 1000
  const updatedAt = time > 0 ? isoAt(time) : undefined
  return {
    connector: CONNECTOR,
    type: 'channel',
    id,
    data: channel as Json,
    ...(workspace.workspaceUrl
      ? { url: `${workspace.workspaceUrl.replace(/\/+$/, '')}/archives/${id}` }
      : {}),
    title,
    text: [title, part('topic'), part('purpose')].filter(Boolean).join('\n'),
    ...(updatedAt ? { updatedAt } : {}),
    scope: id,
  }
}
