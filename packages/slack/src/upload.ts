import type { Action, ActionContext } from '@biscuit-ts/core'
import { BiscuitError, defineAction } from '@biscuit-ts/core'
import { isString } from '@sindresorhus/is'
import { slackCall } from './call.js'

export interface UploadFileInput {
  readonly filename: string
  /** The file as text (UTF-8). Pass this or `content_base64`. */
  readonly content?: string
  /** The file as base64, for a file that is not text. */
  readonly content_base64?: string
  readonly title?: string
  readonly channel_id?: string
  readonly thread_ts?: string
  readonly initial_comment?: string
  readonly alt_txt?: string
  readonly snippet_type?: string
}

/** `Buffer` drops each character that is not base64, so a wrong text makes a broken file. */
function base64Bytes(name: string, text: string): Uint8Array<ArrayBuffer> {
  const [digits = ''] = text.replace(/\s+/g, '').split(/={1,2}$/)
  // One digit after the last group of four holds no byte.
  if (!/^[\w+/-]*$/.test(digits) || digits.length % 4 === 1) {
    throw new BiscuitError('INVALID_INPUT', `${name}: content_base64 is not base64.`)
  }
  return Uint8Array.from(Buffer.from(text, 'base64'))
}

function bytesOf(name: string, input: UploadFileInput): Uint8Array<ArrayBuffer> {
  if (isString(input.content) === isString(input.content_base64)) {
    throw new BiscuitError('INVALID_INPUT', `${name}: pass one of content and content_base64.`)
  }
  const bytes = isString(input.content)
    ? new TextEncoder().encode(input.content)
    : base64Bytes(name, input.content_base64 ?? '')
  if (bytes.byteLength === 0) {
    throw new BiscuitError('INVALID_INPUT', `${name}: the file is empty.`)
  }
  return bytes
}

/**
 * `files.uploadV2` is not one Slack method. The official SDK runs three calls, and this
 * action does the same:
 * 1. `files.getUploadURLExternal` gives an upload URL and a file id.
 * 2. The bytes go to that URL (another host), with no token: the URL itself is the grant.
 * 3. `files.completeUploadExternal` ends the upload and shares the file.
 */
export const uploadFile: Action<UploadFileInput, unknown> = defineAction({
  name: 'slack.files.uploadV2',
  connector: 'slack',
  title: 'Upload a file',
  description:
    'Uploads a file and shares it. Pass `filename` and the file as `content` (text) or ' +
    '`content_base64`. With `channel_id`, each member of that channel sees the file; add ' +
    '`thread_ts` to put it in a thread and `initial_comment` for a message with it. With no ' +
    '`channel_id`, the file stays private to the connection.',
  risk: 'public',
  generated: false,
  scopes: ['files:write'],
  input: {
    type: 'object',
    required: ['filename'],
    properties: {
      filename: { type: 'string', minLength: 1, description: 'The name of the file.' },
      content: { type: 'string', description: 'The file as UTF-8 text.' },
      content_base64: { type: 'string', description: 'The file as base64.' },
      title: { type: 'string', description: 'The title of the file in Slack.' },
      channel_id: { type: 'string', description: 'The channel to share the file in.' },
      thread_ts: { type: 'string', description: 'The `ts` of a root message, for a thread.' },
      initial_comment: { type: 'string', description: 'A message to post with the file.' },
      alt_txt: { type: 'string', description: 'A description of an image for a screen reader.' },
      snippet_type: {
        type: 'string',
        description: 'The syntax of a snippet, for example `python`.',
      },
    },
  },
  async run(context: ActionContext, input: UploadFileInput): Promise<unknown> {
    const name = 'slack.files.uploadV2'
    const bytes = bytesOf(name, input)
    const slot = await slackCall<{ upload_url?: unknown; file_id?: unknown }>(
      context,
      'files.getUploadURLExternal',
      {
        filename: input.filename,
        length: bytes.byteLength,
        alt_txt: input.alt_txt,
        snippet_type: input.snippet_type,
      },
    )
    if (!isString(slot.upload_url) || !isString(slot.file_id)) {
      throw new BiscuitError('UPSTREAM', `${name}: Slack gave no upload URL.`)
    }
    await context.http.request({
      method: 'POST',
      url: slot.upload_url,
      headers: { 'content-type': 'application/octet-stream' },
      body: new Blob([bytes]),
      auth: false,
      signal: context.signal,
    })
    return slackCall(context, 'files.completeUploadExternal', {
      files: [{ id: slot.file_id, ...(input.title ? { title: input.title } : {}) }],
      channel_id: input.channel_id,
      thread_ts: input.thread_ts,
      initial_comment: input.initial_comment,
    })
  },
})
