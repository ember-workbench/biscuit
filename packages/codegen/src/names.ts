import { camel, pascal, words } from './util.js'

const VERSION = /^v\d+$/i

/** The static parts of a path, without a version part such as `v1`. */
function staticParts(path: string): string[] {
  return path.split('/').filter(part => part !== '' && !part.startsWith('{') && !VERSION.test(part))
}

/** The path as words: `/users/{id}` gives `users By id`. */
function pathText(path: string): string {
  return path
    .split('/')
    .filter(part => part !== '' && !VERSION.test(part))
    .map(part => (part.startsWith('{') ? `By ${part.slice(1, -1)}` : part))
    .join(' ')
}

function idParts(operationId: string): string[] {
  return operationId
    .split(/[/.:_]+/)
    .map(camel)
    .filter(part => part !== '')
}

const METHOD_VERB = {
  GET: 'get',
  POST: 'create',
  PUT: 'replace',
  PATCH: 'update',
  DELETE: 'delete',
}

/**
 * The default name of a REST action: `<connector>.<group>.<verb>`.
 * - An `operationId` splits at `/`, `.`, `:` and `_`. Each part goes to camel case:
 *   `issues/list-for-repo` gives `github.issues.listForRepo`.
 * - An id with one part gets a group: the first tag, or else the first static part of the path.
 * - With no id, the verb comes from the method and the path.
 */
export function restName(
  connector: string,
  operation: {
    method: keyof typeof METHOD_VERB
    path: string
    operationId?: string
    tags: readonly string[]
  },
): string {
  const group = camel(operation.tags[0] ?? staticParts(operation.path)[0] ?? 'api') || 'api'
  let parts: string[]
  if (operation.operationId) {
    parts = idParts(operation.operationId)
    if (parts.length < 2) parts = [group, parts[0] ?? camel(operation.method)]
  } else {
    parts = [group, camel(`${METHOD_VERB[operation.method]} ${pathText(operation.path)}`)]
  }
  return [connector, ...parts].join('.')
}

const VERBS = new Set(
  (
    'create update delete remove archive unarchive add set get list search import export ' +
    'upload download send sync connect disconnect join leave start stop restart suspend ' +
    'unsuspend subscribe unsubscribe revoke rotate reset refresh move merge convert approve ' +
    'reject resolve unresolve mark publish unpublish invite accept decline cancel complete ' +
    'restore purge destroy resend verify assign unassign enable disable install uninstall ' +
    'link unlink pin unpin snooze unsnooze reorder duplicate copy apply dismiss'
  ).split(' '),
)

/**
 * The default name of a GraphQL action.
 * - A query: `<connector>.<field>.list` when it returns a connection, or else `.get`.
 * - A mutation splits at its first verb word: `issueRelationCreate` gives
 *   `linear.issueRelation.create`, `issueAddLabel` gives `linear.issue.addLabel`.
 *   With no known verb it splits after the first word. One word gives `<word>.run`.
 */
export function graphqlName(
  connector: string,
  operation: { operationType: 'query' | 'mutation'; field: string; connection: boolean },
): string {
  if (operation.operationType === 'query') {
    return `${connector}.${operation.field}.${operation.connection ? 'list' : 'get'}`
  }
  const all = words(operation.field)
  if (all.length < 2) return `${connector}.${operation.field}.run`
  let at = all.findIndex((word, index) => index > 0 && VERBS.has(word.toLowerCase()))
  if (at === -1) at = 1
  return `${connector}.${camel(all.slice(0, at).join(' '))}.${camel(all.slice(at).join(' '))}`
}

/** The operation name of a generated GraphQL document. */
export function documentName(field: string): string {
  return pascal(field) || 'Operation'
}
