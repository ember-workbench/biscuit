// Reads the result of a Biscuit tool (`@biscuit-ts/tools`) as a chat holds it.
//
// A transport can give the output in more than one form: the `ToolResult` of `execute`, its
// `structured` object, its JSON `text`, or the result of the MCP server (`structuredContent`).
// `readToolResult` takes each form and gives one of four views.
import is from '@sindresorhus/is'
import type { MirrorRecord, RecordRef, SharedRecord } from '@biscuit-ts/core'
import { isRef } from './links.ts'

export type BiscuitToolView =
  | {
      readonly kind: 'done'
      /** The action name, for a result of an action. */
      readonly action?: string
      /** The content. It is data of a service: show it as text. */
      readonly data: unknown
      /** `true` when the tool cut the output to fit its size limit. */
      readonly truncated: boolean
      /** `true` when the cut left `data` as the start of a JSON text, not as a value. */
      readonly partial: boolean
    }
  | {
      readonly kind: 'pending'
      /** The id of the approval. The card loads the approval from the server with it. */
      readonly approvalId: string
      readonly action?: string
    }
  | {
      readonly kind: 'error'
      /** The code of the `BiscuitError`: `REFUSED`, `NO_POLICY`, `NOT_FOUND`, … */
      readonly code: string
      readonly message: string
      readonly hint?: string
    }
  /** A value that is not a result of a Biscuit tool. */
  | { readonly kind: 'unknown'; readonly value: unknown }

const clip = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max)}…` : text

function parse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/** The first text of an MCP `content` list, when the object is not a result itself. */
function contentText(output: Readonly<Record<string, unknown>>): string | undefined {
  if (!is.array(output['content']) || 'status' in output) return undefined
  const first = output['content'].find(
    item => is.plainObject(item) && item['type'] === 'text' && is.string(item['text']),
  ) as { text: string } | undefined
  return first?.text
}

/** The structured object in any of the forms that a transport gives. */
function unwrap(output: unknown, depth = 0): unknown {
  if (depth > 3) return output
  if (is.string(output)) {
    const parsed = parse(output)
    return is.plainObject(parsed) ? unwrap(parsed, depth + 1) : output
  }
  return is.plainObject(output) ? unwrapObject(output, depth) : output
}

function unwrapObject(output: Readonly<Record<string, unknown>>, depth: number): unknown {
  // The `ToolResult` of `execute`.
  if (is.plainObject(output['structured'])) return output['structured']
  // The result of the MCP server.
  if (is.plainObject(output['structuredContent'])) return output['structuredContent']
  const text = contentText(output)
  return text === undefined ? output : unwrap(text, depth + 1)
}

const optional = <K extends string>(key: K, value: unknown): { [P in K]?: string } =>
  (is.nonEmptyString(value) ? { [key]: clip(value, 500) } : {}) as { [P in K]?: string }

type Fields = Readonly<Record<string, unknown>>
type ViewOf<K extends BiscuitToolView['kind']> = Extract<BiscuitToolView, { kind: K }>

const textOr = (value: unknown, max: number, fallback: string): string =>
  is.nonEmptyString(value) ? clip(value, max) : fallback

function pendingView(value: Fields): ViewOf<'pending'> | undefined {
  const { status, approvalId, action } = value
  if (status !== 'pending_approval' && status !== 'pending') return undefined
  if (!is.nonEmptyString(approvalId)) return undefined
  return { kind: 'pending', approvalId, ...optional('action', action) }
}

function errorView(value: Fields): ViewOf<'error'> | undefined {
  if (value['status'] !== 'error') return undefined
  return {
    kind: 'error',
    code: textOr(value['code'], 40, 'ERROR'),
    message: textOr(value['message'], 500, 'The tool failed.'),
    ...optional('hint', value['hint']),
  }
}

function doneView(value: Fields): ViewOf<'done'> | undefined {
  // `untrusted()` of core: `{ notice, data }`. The tools add `status: 'done'` around it.
  const wrapped = 'data' in value && is.string(value['notice'])
  if (value['status'] !== 'done' && !wrapped) return undefined
  const truncated = value['truncated'] === true
  const data = contentOf(value)
  return {
    kind: 'done',
    ...optional('action', value['action']),
    data,
    truncated,
    partial: truncated && is.string(data),
  }
}

function contentOf(value: Fields): unknown {
  if ('data' in value) return value['data']
  // A result of Biscuit itself (`biscuit_find_actions`): the fields are the content.
  const { status: _status, truncated: _truncated, truncation: _truncation, ...rest } = value
  return rest
}

/** Reads the output of a tool call. It never throws. */
export function readToolResult(output: unknown): BiscuitToolView {
  const value = unwrap(output)
  if (!is.plainObject(value)) return { kind: 'unknown', value }
  return pendingView(value) ?? errorView(value) ?? doneView(value) ?? { kind: 'unknown', value }
}

/** One record of a tool result, with the short text of a search hit. */
export interface ToolRecord {
  readonly key: string
  readonly record: MirrorRecord
  /** The part of the text that `biscuit_search` gives. */
  readonly snippet?: string
}

function toolRecord(item: unknown, index: number): ToolRecord | undefined {
  if (!isRef(item)) return undefined
  const { connector, type, id } = item
  const { title, url, shared, snippet } = item as RecordRef & Record<string, unknown>
  const record: MirrorRecord = {
    connector,
    type,
    id,
    data: null,
    ...(is.string(title) ? { title } : {}),
    ...(is.string(url) ? { url } : {}),
    ...(isShared(shared) ? { shared } : {}),
  }
  return {
    key: `${index}:${connector}:${type}:${id}`,
    record,
    ...(is.nonEmptyString(snippet) ? { snippet } : {}),
  }
}

const isShared = (value: unknown): value is SharedRecord =>
  is.plainObject(value) && is.string(value['type'])

/**
 * The records of a `biscuit_query` result (`data.records`), the hits of a `biscuit_search`
 * result (`data.hits`), or the one record of `biscuit_get_record`. `undefined` when the data
 * has another shape, for example a result that was cut as text.
 */
export function recordsOf(data: unknown): readonly ToolRecord[] | undefined {
  if (!is.plainObject(data)) return undefined
  const list = is.array(data['records']) ? data['records'] : data['hits']
  if (is.array(list)) {
    return list.flatMap((item, index) => toolRecord(item, index) ?? [])
  }
  const one = toolRecord(data, 0)
  return one ? [one] : undefined
}

/** The links of a `biscuit_links` result. `undefined` when the data has another shape. */
export function linksOf(data: unknown): readonly unknown[] | undefined {
  return is.plainObject(data) && is.array(data['links']) ? data['links'] : undefined
}

/** `true` when a query result names a next page. */
export function hasCursor(data: unknown): boolean {
  return is.plainObject(data) && is.nonEmptyString(data['cursor'])
}
