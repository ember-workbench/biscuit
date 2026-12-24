// The reviewed part of the Notion actions. Codegen writes one action for each SDK endpoint.
// This file sets the risk of each action by rule, marks the endpoint groups that may not be
// open to each integration, and rewrites the ~30 actions that an agent uses most.

import type { JsonSchema, Pagination, RestOperation, Risk } from '@biscuit-ts/core'
import { isPlainObject } from '@sindresorhus/is'

// ───────────────────────────── Skipped operations ─────────────────────────────

const OAUTH_REASON =
  'A credential endpoint. It needs the client id and secret in a Basic header, not the token ' +
  'of a connection. The auth specs of the connector call it.'

/** Schema operations with no action, with the reason. Keys are `METHOD /path`. */
export const skipped: Readonly<Record<string, string>> = {
  'POST /oauth/token': OAUTH_REASON,
  'POST /oauth/revoke': OAUTH_REASON,
  'POST /oauth/introspect': OAUTH_REASON,
}

/**
 * SDK endpoints that are a second form of an operation that has an action. They are not
 * separate schema operations, so they are not in `skipped`.
 */
export const variants: Readonly<Record<string, string>> = {
  updateSessionStream:
    'POST /sessions with `Accept: text/event-stream`. The HTTP client of Biscuit reads no ' +
    'event stream. `notion.agents.updateSession` covers the same operation without a stream.',
}

// ───────────────────────────── Groups that may not be available ─────────────────────────────

/**
 * Groups of endpoints that are in the SDK but may not be open to each integration. The SDK has
 * dated beta flags and some of these endpoints name a personal access token. No file here says
 * which endpoint needs what. So the actions exist, and their descriptions say this.
 */
export const UNVERIFIED_GROUPS: readonly string[] = [
  'agents',
  'agentSkills',
  'views',
  'meetingNotes',
]

export const AVAILABILITY_NOTE =
  'Availability is not verified: this endpoint may need a Notion plan, a beta flag or a ' +
  'personal access token.'

// ───────────────────────────── Risk, by rule ─────────────────────────────

/** POST operations that only read. Each other POST, PATCH or PUT is a write. */
const READ_POSTS: readonly RegExp[] = [
  /^POST \/search$/,
  // `.../query` returns a list. `POST /views/{view_id}/queries` is not here: it stores a query.
  /^POST \/.*\/query$/,
]

/** Writes that other people see as soon as they run. */
const PUBLIC: readonly RegExp[] = [/^POST \/comments$/, /^PATCH \/comments\/\{comment_id\}$/]

/** Writes that delete or cannot be undone, and that are not a DELETE. */
const DESTRUCTIVE: readonly RegExp[] = [
  // One of its operations is `delete`.
  /^POST \/agents\/batch$/,
]

/**
 * The risk of an operation.
 * - GET, `POST /search` and `POST .../query`: `read`.
 * - DELETE, and a batch that can delete: `destructive`.
 * - A new or changed comment: `public`. Each person with access to the page sees it.
 * - Each other write: `write`. A page, block or database is visible to the people that the
 *   parent is shared with. The API does not say who that is, so `public` would be a guess.
 */
export function riskOf(operation: Pick<RestOperation, 'method' | 'path'>): Risk {
  const id = `${operation.method} ${operation.path}`
  if (operation.method === 'GET') return 'read'
  if (operation.method === 'DELETE') return 'destructive'
  if (READ_POSTS.some(pattern => pattern.test(id))) return 'read'
  if (DESTRUCTIVE.some(pattern => pattern.test(id))) return 'destructive'
  if (PUBLIC.some(pattern => pattern.test(id))) return 'public'
  return 'write'
}

// ───────────────────────────── Trash, archive and erase ─────────────────────────────

/**
 * Input keys that move a record to the trash, archive it or erase its content. An update
 * action has the risk `write`, so these keys are not in its input. A separate action with a
 * fixed body and its own risk sets each of them (see `derived`).
 * `archived` is the deprecated name of `in_trash`. It has no action.
 */
export const strippedKeys: Readonly<Record<string, readonly string[]>> = {
  'notion.pages.update': ['in_trash', 'archived', 'is_archived', 'erase_content'],
  'notion.blocks.update': ['in_trash', 'archived'],
  'notion.databases.update': ['in_trash'],
  'notion.dataSources.update': ['in_trash', 'archived'],
}

export interface DerivedAction {
  readonly name: string
  /** The generated action that it is a fixed form of. */
  readonly base: string
  readonly title: string
  readonly description: string
  readonly risk: Risk
  /** The fixed body. The input has only the path keys of the base action. */
  readonly body: Readonly<Record<string, boolean>>
}

/** Actions with a fixed body, for the keys in `strippedKeys`. */
export const derived: readonly DerivedAction[] = [
  {
    name: 'notion.pages.trash',
    base: 'notion.pages.update',
    title: 'Move a page to the trash',
    description:
      'Moves a page to the trash (`in_trash: true`). Its content and its child pages go with ' +
      'it. `notion.pages.restore` brings it back while Notion keeps the trash.',
    risk: 'destructive',
    body: { in_trash: true },
  },
  {
    name: 'notion.pages.restore',
    base: 'notion.pages.update',
    title: 'Restore a page from the trash',
    description: 'Takes a page out of the trash (`in_trash: false`).',
    risk: 'write',
    body: { in_trash: false },
  },
  {
    name: 'notion.pages.archive',
    base: 'notion.pages.update',
    title: 'Archive a page',
    description:
      'Archives a page (`is_archived: true`). A query of a data source leaves archived pages ' +
      'out by default.',
    risk: 'destructive',
    body: { is_archived: true },
  },
  {
    name: 'notion.pages.unarchive',
    base: 'notion.pages.update',
    title: 'Unarchive a page',
    description: 'Makes an archived page active again (`is_archived: false`).',
    risk: 'write',
    body: { is_archived: false },
  },
  {
    name: 'notion.pages.eraseContent',
    base: 'notion.pages.update',
    title: 'Erase the content of a page',
    description:
      'Erases all the content of a page (`erase_content: true`). The API has no action to ' +
      'bring the content back.',
    risk: 'destructive',
    body: { erase_content: true },
  },
  {
    name: 'notion.blocks.restore',
    base: 'notion.blocks.update',
    title: 'Restore a block from the trash',
    description:
      'Takes a block out of the trash (`in_trash: false`). `notion.blocks.delete` moves a ' +
      'block to the trash.',
    risk: 'write',
    body: { in_trash: false },
  },
  {
    name: 'notion.databases.trash',
    base: 'notion.databases.update',
    title: 'Move a database to the trash',
    description: 'Moves a database and its data sources to the trash (`in_trash: true`).',
    risk: 'destructive',
    body: { in_trash: true },
  },
  {
    name: 'notion.databases.restore',
    base: 'notion.databases.update',
    title: 'Restore a database from the trash',
    description: 'Takes a database out of the trash (`in_trash: false`).',
    risk: 'write',
    body: { in_trash: false },
  },
  {
    name: 'notion.dataSources.trash',
    base: 'notion.dataSources.update',
    title: 'Move a data source to the trash',
    description: 'Moves a data source and its pages to the trash (`in_trash: true`).',
    risk: 'destructive',
    body: { in_trash: true },
  },
  {
    name: 'notion.dataSources.restore',
    base: 'notion.dataSources.update',
    title: 'Restore a data source from the trash',
    description: 'Takes a data source out of the trash (`in_trash: false`).',
    risk: 'write',
    body: { in_trash: false },
  },
]

// ───────────────────────────── Reviewed actions ─────────────────────────────

export interface Reviewed {
  readonly title: string
  readonly description: string
  /** Replaces the pagination that codegen found. `null` removes it. */
  readonly pagination?: Pagination | null
}

const LIST: Pagination = {
  style: 'cursor',
  cursorParam: 'start_cursor',
  nextPath: 'next_cursor',
  itemsPath: 'results',
  hasMorePath: 'has_more',
}

const PAGED = 'Results come in pages: pass `next_cursor` of one answer as `start_cursor`.'
const IDS = 'An id is a UUID, with or without dashes.'

/**
 * The actions that a person checked against the SDK types: a title and a description for a
 * model, and the pagination. Their risk comes from `riskOf`, which a test checks for each one.
 */
export const reviewed: Readonly<Record<string, Reviewed>> = {
  'notion.search.search': {
    title: 'Search pages and data sources',
    description:
      'Finds pages and data sources by title, among those shared with the integration. ' +
      '`query` matches titles only, not page content. Use `filter` to get only pages or only ' +
      `data sources, and \`sort\` to order by the last edit time. ${PAGED}`,
    pagination: LIST,
  },
  'notion.pages.get': {
    title: 'Get a page',
    description:
      'Reads the properties of one page: title, parent, URL, property values and edit times. ' +
      'It does not return the content. Use `notion.pages.getMarkdown` or ' +
      `\`notion.blocks.listChildren\` for the content. ${IDS}`,
  },
  'notion.pages.getMarkdown': {
    title: 'Get the content of a page as Markdown',
    description:
      'Reads the whole content of a page as one Markdown text. This is the shortest way to ' +
      'read a page. A long page can come back truncated, with block ids to read the rest.',
  },
  'notion.pages.getProperty': {
    title: 'Get one property of a page',
    description:
      'Reads one property value of a page. Use it for a property with many values (a ' +
      `relation, a rollup, people, long text) that \`notion.pages.get\` cuts short. ${PAGED}`,
    pagination: { ...LIST },
  },
  'notion.pages.create': {
    title: 'Create a page',
    description:
      'Creates a page under a parent page, in a data source (a database row) or at the top ' +
      'of the workspace. Set `properties` to match the schema of the data source. For a page ' +
      'under a page, set the `title` property. Give the content as `markdown`, or as ' +
      '`children` blocks. Each person with access to the parent sees the new page.',
  },
  'notion.pages.update': {
    title: 'Update the properties of a page',
    description:
      'Changes property values, the icon, the cover or the lock of a page. This is how to ' +
      'change a status, an assignee or a date of a database row. It does not change the ' +
      'content: use `notion.pages.updateMarkdown` or `notion.blocks.appendChildren`. To move ' +
      'a page to the trash, use `notion.pages.trash`.',
  },
  'notion.pages.move': {
    title: 'Move a page',
    description:
      'Moves a page to another parent page or data source. The page takes the sharing of ' +
      'the new parent, so other people can gain or lose access.',
  },
  'notion.pages.updateMarkdown': {
    title: 'Edit the content of a page with Markdown',
    description:
      'Changes the content of a page. `type` picks one command: `insert_content` adds ' +
      'Markdown, `update_content` does search-and-replace, `replace_content_range` replaces ' +
      'a part, `replace_content` replaces the whole page. Read the page first with ' +
      '`notion.pages.getMarkdown`.',
  },
  'notion.blocks.get': {
    title: 'Get a block',
    description:
      'Reads one block: its type, its text and whether it has children. A page id is also a ' +
      'block id.',
  },
  'notion.blocks.listChildren': {
    title: 'List the child blocks of a block or page',
    description:
      'Reads the content of a page, or of a block, one level deep. Pass a page id as ' +
      '`block_id` to read the top-level blocks of the page. A block with `has_children` ' +
      `needs one more call with its own id. ${PAGED}`,
    pagination: LIST,
  },
  'notion.blocks.appendChildren': {
    title: 'Append blocks to a page or block',
    description:
      'Adds new blocks at the end of a page or block, or at `position`. Pass a page id as ' +
      '`block_id` to add content to the page.',
    // `after` is a block id here, not a cursor.
    pagination: null,
  },
  'notion.blocks.update': {
    title: 'Update a block',
    description:
      'Changes the content of one block. Send one key with the name of the block type ' +
      '(`paragraph`, `to_do`, `heading_1`, …) and the new value. The type of a block ' +
      'cannot change.',
  },
  'notion.blocks.delete': {
    title: 'Delete a block',
    description:
      'Moves a block and its children to the trash. A page id works too, and moves the ' +
      'page to the trash. `notion.blocks.restore` brings a block back.',
  },
  'notion.comments.list': {
    title: 'List the comments of a page or block',
    description:
      'Reads the open (not resolved) comments of a page or block. Comments with one ' +
      `\`discussion_id\` form one thread. ${PAGED}`,
    pagination: LIST,
  },
  'notion.comments.get': {
    title: 'Get a comment',
    description: 'Reads one comment by its id.',
  },
  'notion.comments.create': {
    title: 'Add a comment',
    description:
      'Posts a comment on a page (`parent`), or a reply in a thread (`discussion_id`). Give ' +
      'the text as `markdown` or as `rich_text`. Each person with access to the page sees ' +
      'the comment and can get a notification. The author is the integration.',
  },
  'notion.comments.update': {
    title: 'Edit a comment',
    description:
      'Replaces the text of a comment. Each person with access to the page sees the change.',
  },
  'notion.comments.delete': {
    title: 'Delete a comment',
    description: 'Deletes a comment by its id. The API has no action to bring it back.',
  },
  'notion.dataSources.get': {
    title: 'Get a data source',
    description:
      'Reads a data source: the table of a database. It returns the title and the schema ' +
      '(`properties`: each column with its type and its options). Read it before you ' +
      'create or update a row, to know the property names and the status options.',
  },
  'notion.dataSources.query': {
    title: 'Query the rows of a data source',
    description:
      'Lists the pages (rows) of a data source, with `filter` and `sorts` on its ' +
      `properties. This reads only, although it is a POST. ${PAGED}`,
    pagination: LIST,
  },
  'notion.dataSources.create': {
    title: 'Create a data source',
    description: 'Adds a data source (a table with its own schema) to a database.',
  },
  'notion.dataSources.update': {
    title: 'Update a data source',
    description:
      'Changes the title, the icon or the schema of a data source: add, rename or remove ' +
      'a property. To remove a property, set it to `null`: each row loses that value.',
  },
  'notion.dataSources.listTemplates': {
    title: 'List the page templates of a data source',
    description: `Lists the templates that a new page of the data source can use. ${PAGED}`,
  },
  'notion.databases.get': {
    title: 'Get a database',
    description:
      'Reads a database: the container that holds one or more data sources. It returns the ' +
      'title, the parent and the ids of its data sources. The schema is on the data source.',
  },
  'notion.databases.create': {
    title: 'Create a database',
    description:
      'Creates a database under a page or at the top of the workspace, with a first data ' +
      'source. Each person with access to the parent sees it.',
  },
  'notion.databases.update': {
    title: 'Update a database',
    description:
      'Changes the title, description, icon, cover, lock or parent of a database. To change ' +
      'the columns, use `notion.dataSources.update`.',
  },
  'notion.users.list': {
    title: 'List the users of the workspace',
    description:
      'Lists the people and the bots of the workspace. The integration needs the user ' +
      `information capability. An email is there only with the email capability. ${PAGED}`,
    pagination: LIST,
  },
  'notion.users.get': {
    title: 'Get a user',
    description: 'Reads one person or bot of the workspace by id.',
  },
  'notion.users.getSelf': {
    title: 'Get the bot user of the connection',
    description:
      'Reads the bot user that the token belongs to, with the workspace id and name and ' +
      'the owner of the bot.',
  },
  'notion.fileUploads.create': {
    title: 'Start a file upload',
    description:
      'Creates a file upload object. Then send the bytes with `notion.fileUploads.send`, ' +
      'and use the id in a file block, a files property or a comment attachment. With ' +
      '`mode: external_url`, Notion fetches the file from a public HTTPS URL.',
  },
}

// ───────────────────────────── Apply ─────────────────────────────

function group(operation: RestOperation): string {
  return operation.name.split('.')[1] ?? ''
}

/**
 * The description of an action that no person reviewed. The SDK gives one short line for each
 * endpoint. The method and the path say the rest.
 */
function generatedDescription(operation: RestOperation, unverified: boolean): string {
  const line = operation.description.replace(/\.$/, '')
  const text = `${line}. Calls ${operation.method} ${operation.path} of the Notion API.`
  return unverified ? `${text} ${AVAILABILITY_NOTE}` : text
}

function withoutKeys(input: JsonSchema, keys: readonly string[]): JsonSchema {
  const properties = isPlainObject(input['properties']) ? { ...input['properties'] } : {}
  for (const key of keys) delete properties[key]
  return { ...input, properties }
}

/** The reviewed text, else the generated one with the note of its group. */
function texts(operation: RestOperation, review: Reviewed | undefined): Partial<RestOperation> {
  if (review) return { title: review.title, description: review.description, generated: false }
  const unverified = UNVERIFIED_GROUPS.includes(group(operation))
  return { description: generatedDescription(operation, unverified) }
}

/** A write has no pages to follow, whatever its parameters are called. */
function paginationOf(
  review: Reviewed | undefined,
  risk: Risk,
  found: Pagination | undefined,
): Pagination | undefined {
  if (review?.pagination === null) return undefined
  return review?.pagination ?? (risk === 'read' ? found : undefined)
}

/** The input and the parameters with no key that moves a record to the trash. */
function withoutTrashKeys(operation: RestOperation): Partial<RestOperation> {
  const strip = strippedKeys[operation.name]
  if (!strip) return {}
  const params = { ...operation.params }
  for (const key of strip) delete params[key]
  return { input: withoutKeys(operation.input, strip), params }
}

/**
 * Applies this file to the generated operations: drops the skipped ones, sets each risk, strips
 * the trash keys, marks the unverified groups and puts the reviewed text in place.
 */
export function applyOverrides(operations: readonly RestOperation[]): RestOperation[] {
  return operations
    .filter(({ operation }) => operation === undefined || !(operation in skipped))
    .map(operation => {
      const review = reviewed[operation.name]
      const { pagination: found, ...rest } = operation
      const risk = riskOf(operation)
      const pagination = paginationOf(review, risk, found)
      return {
        ...rest,
        risk,
        ...texts(operation, review),
        ...withoutTrashKeys(operation),
        ...(pagination ? { pagination } : {}),
      }
    })
}
