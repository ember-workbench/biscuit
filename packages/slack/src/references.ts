import type { Reference } from '@biscuit-ts/core'
import { messageId, ref } from './records.js'

/**
 * Finds Slack records in any text.
 * - A message permalink: `https://<workspace>.slack.com/archives/<channel>/p<ts>`, with or
 *   with no query (`?thread_ts=…&cid=…`). The record is the message that `p<ts>` names.
 * - A channel link: `https://<workspace>.slack.com/archives/<channel>`.
 * - A link of the web client: `https://app.slack.com/client/<team>/<channel>`.
 * - Slack mrkdwn mentions: `<#C123|name>` and `<@U123>`.
 */
export const references: readonly Reference[] = [
  {
    // The permalink and the channel link share one pattern, so a permalink is not also read
    // as a link to its channel.
    pattern:
      /https:\/\/[a-z0-9][a-z0-9-]*\.slack\.com\/archives\/([CDG][A-Z0-9]{2,})(?:\/p(\d{10})(\d{6}))?(?:\?[^\s<>|)\]"']*)?/g,
    resolve(match) {
      const [, channel, seconds, micros] = match
      if (!channel) return undefined
      return seconds && micros
        ? ref('message', messageId(channel, `${seconds}.${micros}`))
        : ref('channel', channel)
    },
  },
  {
    pattern: /https:\/\/app\.slack\.com\/client\/[TE][A-Z0-9]{2,}\/([CDG][A-Z0-9]{2,})/g,
    resolve: match => (match[1] ? ref('channel', match[1]) : undefined),
  },
  {
    // Slack escapes `<` in a label. A label that takes it makes a hostile text very slow.
    pattern: /<#([CG][A-Z0-9]{2,})(?:\|[^<>]*)?>/g,
    resolve: match => (match[1] ? ref('channel', match[1]) : undefined),
  },
  {
    pattern: /<@([UW][A-Z0-9]{2,})(?:\|[^<>]*)?>/g,
    resolve: match => (match[1] ? ref('user', match[1]) : undefined),
  },
]
