import type {
  Change,
  MirrorRecord,
  RecordRef,
  SyncContext,
  SyncPage,
  SyncResource,
} from '@biscuit-ts/core'
import { BiscuitError, isBiscuitError } from '@biscuit-ts/core'
import { isArray, isNumber, isPlainObject, isString } from '@sindresorhus/is'
import { slackCall } from './call.js'
import { PAGE_SIZE } from './endpoints.js'
import {
  channelRecord,
  isThreadRoot,
  messageChanges,
  messageRecord,
  parseMessageId,
  threadRecord,
  userRecord,
  workspaceOf,
} from './records.js'

type Native = Readonly<Record<string, unknown>>

export const DEFAULT_BACKFILL_DAYS = 90
export const DEFAULT_CHANNEL_TYPES = 'public_channel,private_channel,mpim,im'
/** The next pass reads again from this long before the start of the last one. */
const OVERLAP_SECONDS = 60

/** Errors of one channel that must not stop the pass: the bot is not in it, or it is gone. */
const SKIP_CHANNEL = new Set(['not_in_channel', 'channel_not_found', 'missing_scope_for_channel'])
const GONE = new Set([
  'channel_not_found',
  'user_not_found',
  'users_not_found',
  'thread_not_found',
  'message_not_found',
  'not_in_channel',
])

function slackError(error: unknown): string | undefined {
  if (!isBiscuitError(error, 'UPSTREAM') || !isPlainObject(error.details)) return undefined
  const code = error.details['error']
  return isString(code) ? code : undefined
}

function list(value: unknown): Native[] {
  return isArray(value) ? value.filter((item): item is Native => isPlainObject(item)) : []
}

function nextCursor(body: Native): string | undefined {
  const metadata = body['response_metadata']
  const next = isPlainObject(metadata) ? metadata['next_cursor'] : undefined
  return isString(next) && next !== '' ? next : undefined
}

function decode<T>(cursor: string | undefined): Partial<T> {
  if (cursor === undefined || cursor === '') return {}
  try {
    const value: unknown = JSON.parse(cursor)
    if (isPlainObject(value) && value['v'] === 1) return value as Partial<T>
  } catch {
    // Falls through.
  }
  throw new BiscuitError('INVALID_INPUT', 'The Slack sync cursor is not valid.')
}

function upserts(records: readonly (MirrorRecord | undefined)[]): Change[] {
  return records
    .filter((record): record is MirrorRecord => record !== undefined)
    .map(record => ({ op: 'upsert', record }))
}

// ───────────────────────────── users and channels ─────────────────────────────

interface ListCursor {
  v: 1
  c?: string
}

/** A resource that reads one list from start to end, and starts again at each poll. */
function listResource(options: {
  name: string
  type: string
  pollSeconds: number
  page(context: SyncContext, cursor: string | undefined): Promise<Native>
  records(context: SyncContext, body: Native): (MirrorRecord | undefined)[]
  one(context: SyncContext, id: string): Promise<MirrorRecord | undefined>
}): SyncResource {
  return {
    name: options.name,
    types: [options.type],
    pollSeconds: options.pollSeconds,
    async pull(context, cursor): Promise<SyncPage> {
      const state = decode<ListCursor>(cursor)
      const body = await options.page(context, state.c)
      const next = nextCursor(body)
      const changes = upserts(options.records(context, body))
      // Slack has no "changed since" filter for these lists: a poll reads the list again.
      if (!next) return { changes, done: true, nextPoll: JSON.stringify({ v: 1 }) }
      return { changes, done: false, cursor: JSON.stringify({ v: 1, c: next }) }
    },
    async fetch(context, target: RecordRef) {
      try {
        return await options.one(context, target.id)
      } catch (error) {
        if (GONE.has(slackError(error) ?? '')) return undefined
        throw error
      }
    },
  }
}

function channelTypes(context: SyncContext): string {
  const value = context.settings['channelTypes']
  return isString(value) && value !== '' ? value : DEFAULT_CHANNEL_TYPES
}

const users = listResource({
  name: 'users',
  type: 'user',
  pollSeconds: 3600,
  page: (context, cursor) => slackCall(context, 'users.list', { limit: PAGE_SIZE.users, cursor }),
  records: (context, body) =>
    list(body['members']).map(user => userRecord(user, workspaceOf(context.connection))),
  async one(context, id) {
    const body = await slackCall<Native>(context, 'users.info', { user: id })
    return isPlainObject(body['user'])
      ? userRecord(body['user'], workspaceOf(context.connection))
      : undefined
  },
})

const channels = listResource({
  name: 'channels',
  type: 'channel',
  pollSeconds: 3600,
  page: (context, cursor) =>
    slackCall(context, 'conversations.list', {
      types: channelTypes(context),
      exclude_archived: false,
      limit: PAGE_SIZE.channels,
      cursor,
    }),
  records: (context, body) =>
    list(body['channels']).map(channel => channelRecord(channel, workspaceOf(context.connection))),
  async one(context, id) {
    const body = await slackCall<Native>(context, 'conversations.info', { channel: id })
    return isPlainObject(body['channel'])
      ? channelRecord(body['channel'], workspaceOf(context.connection))
      : undefined
  },
})

// ───────────────────────────── messages and threads ─────────────────────────────

/**
 * The cursor of the `messages` resource. One `pull` makes one Slack call, so a pass can stop
 * and go on at each step.
 */
interface MessagesCursor {
  v: 1
  /** Only messages after this Unix time (seconds) are read in this pass. */
  oldest: string
  /** The Unix time when this pass started. The next pass starts from here. */
  started: number
  /** `true` after the first page of `conversations.list`. */
  listed?: boolean
  /** The cursor of the next page of `conversations.list`. */
  list?: string
  /** The channels of the current list page that are not done. */
  queue: string[]
  /** The cursor of the next history page of `queue[0]`. */
  history?: string
  /** `true` when `queue[0]` has no history page left. */
  historyDone?: boolean
  /** Thread roots of the last history page whose replies are not read. */
  threads?: string[]
  /** The cursor of the next replies page of `threads[0]`. */
  replies?: string
}

function backfillDays(context: SyncContext): number {
  const value = context.settings['backfillDays']
  return isNumber(value) && Number.isFinite(value) && value > 0 ? value : DEFAULT_BACKFILL_DAYS
}

/** Moves to the next thread, the next history page or the next channel. */
function advance(state: MessagesCursor): MessagesCursor {
  const next = { ...state }
  if (next.threads && next.threads.length === 0) {
    delete next.threads
    delete next.replies
  }
  if (!next.threads && next.historyDone) {
    next.queue = next.queue.slice(1)
    delete next.history
    delete next.historyDone
  }
  return next
}

function skipChannel(state: MessagesCursor): MessagesCursor {
  return advance({ ...state, threads: [], historyDone: true })
}

function messagesResource(now: () => Date): SyncResource {
  const seconds = (): number => Math.floor(now().getTime() / 1000)

  function start(context: SyncContext, cursor: string | undefined): MessagesCursor {
    const raw = decode<MessagesCursor & { since?: string }>(cursor)
    if (isArray(raw.queue) && isString(raw.oldest) && isNumber(raw.started)) {
      return raw as MessagesCursor
    }
    // A new pass. `since` comes from `nextPoll` of the pass before. With no `since`, it is
    // the backfill: it goes back `backfillDays` days and no further.
    const oldest = isString(raw.since)
      ? raw.since
      : String(Math.max(0, seconds() - Math.round(backfillDays(context) * 86_400)))
    return { v: 1, oldest, started: seconds(), queue: [] }
  }

  const page = (state: MessagesCursor, changes: Change[] = []): SyncPage => ({
    changes,
    done: false,
    cursor: JSON.stringify(state),
  })

  return {
    name: 'messages',
    types: ['message', 'thread'],
    pollSeconds: 300,
    async pull(context, cursor): Promise<SyncPage> {
      const state = start(context, cursor)
      const workspace = workspaceOf(context.connection)
      const channel = state.queue[0]

      // 1. The replies of one thread, one page.
      if (channel !== undefined && state.threads && state.threads.length > 0) {
        const root = state.threads[0]!
        let body: Native
        try {
          body = await slackCall<Native>(context, 'conversations.replies', {
            channel,
            ts: root,
            limit: PAGE_SIZE.replies,
            cursor: state.replies,
          })
        } catch (error) {
          const code = slackError(error)
          if (code === 'thread_not_found') {
            return page(advance({ ...state, threads: state.threads.slice(1), replies: undefined }))
          }
          if (SKIP_CHANNEL.has(code ?? '')) return page(skipChannel(state))
          throw error
        }
        const changes = list(body['messages']).flatMap(message =>
          messageChanges(message, channel, workspace),
        )
        const next = nextCursor(body)
        return page(
          advance(
            next
              ? { ...state, replies: next }
              : { ...state, threads: state.threads.slice(1), replies: undefined },
          ),
          changes,
        )
      }

      // 2. One history page of one channel.
      if (channel !== undefined) {
        let body: Native
        try {
          body = await slackCall<Native>(context, 'conversations.history', {
            channel,
            oldest: state.oldest,
            limit: PAGE_SIZE.history,
            cursor: state.history,
          })
        } catch (error) {
          if (SKIP_CHANNEL.has(slackError(error) ?? '')) return page(skipChannel(state))
          throw error
        }
        const messages = list(body['messages'])
        const changes = messages.flatMap(message => messageChanges(message, channel, workspace))
        const threads = messages
          .filter(message => isThreadRoot(message) && Number(message['reply_count'] ?? 1) > 0)
          .map(message => message['ts'] as string)
        const next = nextCursor(body)
        return page(
          advance({
            ...state,
            threads,
            replies: undefined,
            history: next,
            historyDone: next === undefined,
          }),
          changes,
        )
      }

      // 3. One page of the channel list.
      if (!state.listed || state.list !== undefined) {
        const body = await slackCall<Native>(context, 'conversations.list', {
          types: channelTypes(context),
          exclude_archived: true,
          limit: PAGE_SIZE.channels,
          cursor: state.list,
        })
        // A bot can read the history of a channel only when it is a member. A DM has no flag.
        const queue = list(body['channels'])
          .filter(item => item['is_member'] !== false && isString(item['id']))
          .map(item => item['id'] as string)
        return page({ ...state, listed: true, list: nextCursor(body), queue })
      }

      // 4. Each channel is done.
      const since = String(Math.max(0, state.started - OVERLAP_SECONDS))
      return { changes: [], done: true, nextPoll: JSON.stringify({ v: 1, since }) }
    },

    async fetch(context, target: RecordRef) {
      const id = parseMessageId(target.id)
      if (!id) return undefined
      const workspace = workspaceOf(context.connection)
      const find = (body: Native): Native | undefined =>
        list(body['messages']).find(message => message['ts'] === id.ts)
      let message: Native | undefined
      try {
        message = find(
          await slackCall<Native>(context, 'conversations.history', {
            channel: id.channel,
            latest: id.ts,
            oldest: id.ts,
            inclusive: true,
            limit: 1,
          }),
        )
        // A reply is not in the history of the channel. `conversations.replies` has it.
        message ??= find(
          await slackCall<Native>(context, 'conversations.replies', {
            channel: id.channel,
            ts: id.ts,
            latest: id.ts,
            oldest: id.ts,
            inclusive: true,
            limit: 1,
          }),
        )
      } catch (error) {
        if (GONE.has(slackError(error) ?? '')) return undefined
        throw error
      }
      if (!message) return undefined
      return target.type === 'thread'
        ? threadRecord(message, id.channel, workspace)
        : messageRecord(message, id.channel, workspace)
    },
  }
}

/** The sync resources: `channels`, `users`, `messages` (messages and threads). */
export function slackSync(options: { now?: () => Date } = {}): SyncResource[] {
  return [channels, users, messagesResource(options.now ?? (() => new Date()))]
}
