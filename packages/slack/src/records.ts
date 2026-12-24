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
import { given } from './given.js'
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
  if (ts === '' || !(isString(ts) || isNumber(ts))) return undefined
  return isoAt(Number(ts) * 1000)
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

function filled(value: unknown): string | undefined {
  return isString(value) && value !== '' ? value : undefined
}

function authorOf(message: Native): RecordRef | undefined {
  const user = filled(message['user'])
  return user === undefined ? undefined : ref('user', user)
}

/** A page of the workspace. `undefined`: the workspace URL is not known. */
function pageOf(workspace: Workspace, path: string): string | undefined {
  return workspace.workspaceUrl
    ? `${workspace.workspaceUrl.replace(/\/+$/, '')}/${path}`
    : undefined
}

function linkOf(workspace: Workspace, ...at: [string, string, string?]): string | undefined {
  return workspace.workspaceUrl ? permalink(workspace.workspaceUrl, ...at) : undefined
}

/** The time of the last edit, or the time of the message. */
function changedAt(message: Native): string | undefined {
  const edited = message['edited']
  return (isPlainObject(edited) ? tsToIso(edited['ts']) : undefined) ?? tsToIso(message['ts'])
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
  const threadTs = filled(message['thread_ts'])
  const body = text(message['text'])
  return {
    connector: CONNECTOR,
    type: 'message',
    id: messageId(channel, ts),
    data: { ...message, channel } as Json,
    ...given('url', linkOf(workspace, channel, ts, threadTs)),
    text: body,
    ...given('title', firstLine(body)),
    ...given('updatedAt', changedAt(message)),
    scope: channel,
    shared: {
      type: 'message',
      body,
      ...given('author', authorOf(message)),
      ...(threadTs ? { thread: ref('thread', messageId(channel, threadTs)) } : {}),
      ...given('sentAt', tsToIso(ts)),
    },
  }
}

const THREAD_KEYS = ['reply_count', 'reply_users_count', 'latest_reply', 'reply_users', 'user']

/** The keys of a root message that say something about its thread. */
function threadData(message: Native): Record<string, Json> {
  const data: Record<string, Json> = {}
  for (const key of THREAD_KEYS) {
    const value = message[key]
    if (isString(value) || isNumber(value) || isBoolean(value)) data[key] = value
    else if (isArray(value)) data[key] = value.filter(item => isString(item))
  }
  return data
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
  const startedAt = tsToIso(ts)
  const title = firstLine(body)
  return {
    connector: CONNECTOR,
    type: 'thread',
    id: messageId(channel, ts),
    data: { channel, thread_ts: ts, ...threadData(message) },
    ...given('url', linkOf(workspace, channel, ts)),
    text: body,
    ...given('title', title),
    ...given('updatedAt', tsToIso(message['latest_reply']) ?? startedAt),
    scope: channel,
    shared: {
      type: 'thread',
      ...given('title', title),
      container: channel,
      ...given('author', authorOf(message)),
      ...given('startedAt', startedAt),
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

/** The first value that is a text with something in it. */
function pick(...values: unknown[]): string | undefined {
  return values.find((value): value is string => isString(value) && value.trim() !== '')
}

const positive = (value: unknown): number => (isNumber(value) && value > 0 ? value : 0)

/** A time in milliseconds. `undefined` for 0: Slack gave no time. */
const timeOf = (ms: number): string | undefined => (ms > 0 ? isoAt(ms) : undefined)

/** A user → the shared `person`. The email is there only with the scope `users:read.email`. */
export function userRecord(user: Native, workspace: Workspace = {}): MirrorRecord | undefined {
  const id = user['id']
  if (!isString(id) || id === '') return undefined
  const profile = isPlainObject(user['profile']) ? user['profile'] : {}
  const handle = pick(profile['display_name'], user['name'])
  const name = pick(user['real_name'], profile['real_name'], handle) ?? id
  return {
    connector: CONNECTOR,
    type: 'user',
    id,
    data: user as Json,
    ...given('url', pageOf(workspace, `team/${id}`)),
    title: name,
    text: [name, handle, pick(profile['title'])].filter(Boolean).join('\n'),
    ...given('updatedAt', timeOf(positive(user['updated']) * 1000)),
    ...given('scope', pick(user['team_id'], workspace.teamId)),
    shared: {
      type: 'person',
      name,
      ...given('handle', handle),
      ...given('email', pick(profile['email'])),
      ...given('avatarUrl', pick(profile['image_192'], profile['image_72'], profile['image_48'])),
      bot: user['is_bot'] === true,
    },
  }
}

function channelTitle(channel: Native, id: string): string {
  const name = filled(channel['name'])
  if (name !== undefined) return `#${name}`
  const { user } = channel
  return channel['is_im'] === true && isString(user) ? `DM with ${user}` : id
}

/** A channel, a private channel, a DM or a group DM. No shared type: it is the `scope`. */
export function channelRecord(
  channel: Native,
  workspace: Workspace = {},
): MirrorRecord | undefined {
  const id = channel['id']
  if (!isString(id) || id === '') return undefined
  const title = channelTitle(channel, id)
  const part = (key: string): string => {
    const value = channel[key]
    return isPlainObject(value) ? text(value['value']) : ''
  }
  return {
    connector: CONNECTOR,
    type: 'channel',
    id,
    data: channel as Json,
    ...given('url', pageOf(workspace, `archives/${id}`)),
    title,
    text: [title, part('topic'), part('purpose')].filter(Boolean).join('\n'),
    // `updated` is in milliseconds, `created` in seconds.
    ...given(
      'updatedAt',
      timeOf(positive(channel['updated']) || positive(channel['created']) * 1000),
    ),
    scope: id,
  }
}
