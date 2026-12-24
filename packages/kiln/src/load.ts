// The loaders: they send the Kiln queries through the HTTP client of a connection.
//
// The steps of `loadList` and `loadLinks` follow Kiln (https://github.com/ember-workbench/kiln, MIT,
// Copyright (c) 2026 Joe Gaudet), packages/stacks/src/load.ts and
// packages/stacks/src/load-links.ts. Changes: `loadList` can read more than one page, and it
// sends the restack query in parts of 50 pull requests.
import { isArray, isNonEmptyString, isNumber, isPlainObject, isString } from '@sindresorhus/is'
import { BiscuitError, isBiscuitError, type ActionContext, type Json } from '@biscuit-ts/core'
import { githubHosts, type GithubHosts } from '@biscuit-ts/github/base'
import { fromPrNode, type PrFrame } from './kiln/frame.js'
import { groupPullRequests, type Group } from './kiln/groups.js'
import { DEFAULT_FOLDER, repoLinksFromFiles, treeFolder, type RepoLinks } from './kiln/links.js'
import { fromListNodes, readListNode, type ListNode, type PullRequest } from './kiln/model.js'
import {
  LIST_QUERY,
  PAGE_SIZE,
  PR_QUERY,
  linksQuery,
  listSearch,
  readLinks,
  readRestack,
  restackQuery,
  type LinksFiles,
  type LinksRepo,
  type ListKind,
  type RestackItem,
} from './kiln/queries.js'

/** The `rateLimit` field of a GraphQL answer: the cost of the query and the points that remain. */
export interface GraphqlPoints {
  readonly cost: number
  readonly remaining: number
  readonly resetAt: string
}

export interface GraphqlAnswer {
  /** The data of the query, without `rateLimit`. */
  readonly data: Readonly<Record<string, unknown>>
  readonly rateLimit: GraphqlPoints | null
}

/** One GraphQL call of one connection. */
export type GraphqlCall = (
  query: string,
  variables: Readonly<Record<string, unknown>>,
) => Promise<GraphqlAnswer>

/**
 * The URLs of the GitHub of a connection: the base URL stored on the connection, else the
 * `baseUrl` setting, else the option of `createKiln`. The same rule as the GitHub connector.
 */
export function hostsOf(
  fallback: string | undefined,
  settings?: Readonly<Record<string, Json>>,
  connection?: { readonly meta: Readonly<Record<string, Json>> },
): GithubHosts {
  const stored = connection?.meta['baseUrl']
  if (isNonEmptyString(stored)) return githubHosts(stored)
  const setting = settings?.['baseUrl']
  return githubHosts(isNonEmptyString(setting) ? setting : fallback)
}

function points(value: unknown): GraphqlPoints | null {
  if (!isPlainObject(value)) return null
  const { cost, remaining, resetAt } = value
  return isNumber(cost) && isNumber(remaining) && isString(resetAt)
    ? { cost, remaining, resetAt }
    : null
}

/** The GraphQL call of an action or a sync context. GraphQL errors throw. */
export function graphqlCall(context: ActionContext, baseUrl?: string): GraphqlCall {
  const { graphql } = hostsOf(baseUrl, context.settings, context.connection)
  return async (query, variables) => {
    const response = await context.http.request({
      method: 'POST',
      url: graphql,
      json: { query, variables },
      ...(context.signal ? { signal: context.signal } : {}),
    })
    const payload = dictOf(response.data)
    if (isArray(payload['errors']) && payload['errors'].length > 0) {
      throw graphqlError(payload['errors'], response.status)
    }
    const { rateLimit, ...data } = dictOf(payload['data'])
    return { data, rateLimit: points(rateLimit) }
  }
}

function dictOf(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {}
}

function textOf(value: unknown, fallback = ''): string {
  return isString(value) ? value : fallback
}

/** The first error of an answer. The details hold 10 errors at most. */
function graphqlError(errors: readonly unknown[], status: number): BiscuitError {
  const list = errors.slice(0, 10).map(error => {
    const { message, type } = dictOf(error)
    return { message: textOf(message, 'Unknown error'), ...(isString(type) ? { type } : {}) }
  })
  const first = list[0]!
  return new BiscuitError(
    first.type === 'NOT_FOUND' ? 'NOT_FOUND' : 'UPSTREAM',
    `GitHub GraphQL error: ${first.message}`,
    { status, details: { errors: list } },
  )
}

// ───────────────────────────── The list ─────────────────────────────

export interface LoadedList {
  readonly kind: ListKind
  /** The login of the account that the list is for. */
  readonly login: string
  /** The open pull requests, in the order of the search. */
  readonly pullRequests: readonly PullRequest[]
  readonly groups: readonly Group[]
  /** The notice of a list with no stack data or with bad pull requests, or null. */
  readonly notice: string | null
  /** The pull requests of the answer that Kiln cannot read, and left out. */
  readonly unreadable: number
  /** True when the search has more pull requests than the pages that were read. */
  readonly more: boolean
  /** The points of the last answer. */
  readonly rateLimit: GraphqlPoints | null
}

/** The notice of the pull requests that Kiln cannot read, or null. */
export function unreadableNotice(count: number): string | null {
  if (count === 0) return null
  return `Kiln could not read ${count} pull ${count === 1 ? 'request' : 'requests'} of this list.`
}

function restackItem(node: ListNode): RestackItem {
  const [owner = '', repo = ''] = node.repository.nameWithOwner.split('/')
  return { key: node.id, owner, repo, base: node.baseRefName, head: node.headRefName }
}

/** An open pull request that is not of a fork. */
function canRestack(node: ListNode): boolean {
  return node.state === 'OPEN' && !node.isCrossRepository
}

/** The pages that `loadList` reads when the caller gives no number. Kiln reads one. */
export const DEFAULT_MAX_PAGES = 4
export const MAX_PAGES_LIMIT = 20

async function restackOf(
  graphql: GraphqlCall,
  items: readonly RestackItem[],
): Promise<{ behindBy: Map<string, number | null>; rateLimit: GraphqlPoints | null }> {
  const behindBy = new Map<string, number | null>()
  let rateLimit: GraphqlPoints | null = null
  for (let start = 0; start < items.length; start += PAGE_SIZE) {
    const part = items.slice(start, start + PAGE_SIZE)
    const { query, variables } = restackQuery(part)
    const answer = await graphql(query, variables)
    for (const [key, value] of readRestack(part, answer.data as Parameters<typeof readRestack>[1]))
      behindBy.set(key, value)
    rateLimit = answer.rateLimit ?? rateLimit
  }
  return { behindBy, rateLimit }
}

interface ListPage {
  readonly login: string
  readonly nodes: readonly unknown[]
  readonly more: boolean
  readonly cursor: unknown
}

/** One page of the list query. Throws for an answer of another shape. */
function readPage({ data }: GraphqlAnswer): ListPage {
  const { login } = dictOf(data['viewer'])
  const { nodes, pageInfo } = dictOf(data['search'])
  if (!isString(login) || !isArray(nodes) || !isPlainObject(pageInfo)) {
    throw new BiscuitError('UPSTREAM', 'Kiln cannot read the answer of the list query.')
  }
  return {
    login,
    nodes,
    more: pageInfo['hasNextPage'] === true,
    cursor: pageInfo['endCursor'],
  }
}

interface ListPages {
  readonly nodes: readonly (ListNode | 'empty')[]
  readonly login: string
  readonly unreadable: number
  readonly more: boolean
  readonly rateLimit: GraphqlPoints | null
}

/** Reads the pages of a list, up to `maxPages`. */
async function readPages(
  graphql: GraphqlCall,
  kind: ListKind,
  maxPages: number,
): Promise<ListPages> {
  const raws: unknown[] = []
  let last: ListPage = { login: '', nodes: [], more: false, cursor: null }
  let after: string | null = null
  let rateLimit: GraphqlPoints | null = null
  for (let page = 0; page < maxPages; page++) {
    const answer = await graphql(LIST_QUERY, { search: listSearch(kind), first: PAGE_SIZE, after })
    rateLimit = answer.rateLimit ?? rateLimit
    last = readPage(answer)
    raws.push(...last.nodes.filter(raw => raw !== null && raw !== undefined))
    if (!last.more || !isNonEmptyString(last.cursor) || last.cursor === after) break
    after = last.cursor
  }
  const read = raws.map(readListNode)
  const nodes = read.filter(node => node !== undefined)
  const { login, more } = last
  return { nodes, login, unreadable: read.length - nodes.length, more, rateLimit }
}

/**
 * Loads one list: the list query, then the restack query for the pull requests on it, then
 * the groups. A pull request of a fork is left out of the restack query: the compare of its
 * base repo cannot find its head.
 */
export async function loadList(
  graphql: GraphqlCall,
  kind: ListKind,
  options: { maxPages?: number; restack?: boolean } = {},
): Promise<LoadedList> {
  const maxPages = Math.min(Math.max(1, options.maxPages ?? DEFAULT_MAX_PAGES), MAX_PAGES_LIMIT)
  const { nodes, login, unreadable, more, rateLimit } = await readPages(graphql, kind, maxPages)
  const items = nodes
    .filter((node): node is ListNode => node !== 'empty' && canRestack(node))
    .map(restackItem)
  // `restack: false` leaves the query out. Each restack need is then unknown.
  const restack = await restackOf(graphql, options.restack === false ? [] : items)
  const pullRequests = fromListNodes(nodes, restack.behindBy)
  const { groups, notice } = groupPullRequests(pullRequests)
  const notices = [notice, unreadableNotice(unreadable)].filter(text => text !== null)
  return {
    kind,
    login,
    pullRequests,
    groups,
    notice: notices.length > 0 ? notices.join(' ') : null,
    unreadable,
    more,
    rateLimit: restack.rateLimit ?? rateLimit,
  }
}

// ───────────────────────────── The links ─────────────────────────────

type KeyedRepo = LinksRepo & { readonly key: string }

function toRepo(nameWithOwner: string, folder: string): KeyedRepo {
  const [owner = '', name = ''] = nameWithOwner.split('/')
  return { key: nameWithOwner, owner, name, folder }
}

/** The repos of one links query. Each repo is three aliases of the query. */
const LINKS_PART = 25

/** An error that is about the connection, not about one repo: the caller must see it. */
function fatal(error: unknown): boolean {
  return isBiscuitError(error, 'NEEDS_REAUTH') || isBiscuitError(error, 'RATE_LIMITED')
}

async function readFiles(
  graphql: GraphqlCall,
  repos: readonly KeyedRepo[],
): Promise<Map<string, LinksFiles | null> | string> {
  const out = new Map<string, LinksFiles | null>()
  try {
    for (let start = 0; start < repos.length; start += LINKS_PART) {
      const part = repos.slice(start, start + LINKS_PART)
      const { query, variables } = linksQuery(part)
      const answer = await graphql(query, variables)
      const files = readLinks(part, answer.data as Parameters<typeof readLinks>[1])
      part.forEach((repo, i) => out.set(repo.key, files[i] ?? null))
    }
    return out
  } catch (error) {
    if (fatal(error)) throw error
    return error instanceof Error ? error.message : String(error)
  }
}

/**
 * The links of each repo, by owner/name: one links query for the repos, then one more for the
 * repos whose config puts the knowledge base in another folder. A read that fails gives an
 * error for its repos.
 */
export async function loadLinks(
  graphql: GraphqlCall,
  repos: readonly string[],
): Promise<Map<string, RepoLinks>> {
  const result = new Map<string, RepoLinks>()
  if (repos.length === 0) return result
  const first = repos.map(repo => toRepo(repo, DEFAULT_FOLDER))
  const files = await readFiles(graphql, first)
  if (isString(files)) {
    for (const repo of repos) result.set(repo, { state: 'error', message: files })
    return result
  }
  const again: KeyedRepo[] = []
  for (const [repo, found] of files) {
    const folder = folderOf(found)
    if (folder !== DEFAULT_FOLDER) again.push(toRepo(repo, folder))
    else result.set(repo, repoLinksFromFiles(DEFAULT_FOLDER, found))
  }
  for (const [repo, links] of await readAgain(graphql, again)) result.set(repo, links)
  return result
}

/** The folder of the knowledge base of a repo. */
function folderOf(files: LinksFiles | null): string {
  return files === null ? DEFAULT_FOLDER : treeFolder(files.config?.text ?? null)
}

/** The links of the repos whose config names another folder. */
async function readAgain(
  graphql: GraphqlCall,
  repos: readonly KeyedRepo[],
): Promise<[string, RepoLinks][]> {
  if (repos.length === 0) return []
  const files = await readFiles(graphql, repos)
  return repos.map(repo => [
    repo.key,
    isString(files)
      ? { state: 'error', message: files }
      : repoLinksFromFiles(repo.folder, files.get(repo.key) ?? null),
  ])
}

// ───────────────────────────── One pull request ─────────────────────────────

/** `owner/name` as its two parts. Throws for another text. */
export function splitRepo(repo: string): { owner: string; name: string } {
  const match = /^([^/\s]+)\/([^/\s]+)$/.exec(repo)
  if (!match) throw new BiscuitError('INVALID_INPUT', '"repo" must be owner/name.')
  return { owner: match[1]!, name: match[2]! }
}

/** Reads the PR frame of one pull request: the PR query, then its restack need. */
export async function loadFrame(
  graphql: GraphqlCall,
  repo: string,
  number: number,
): Promise<{ frame: PrFrame; rateLimit: GraphqlPoints | null }> {
  const answer = await graphql(PR_QUERY, { ...splitRepo(repo), number })
  const node = dictOf(answer.data['repository'])['pullRequest']
  if (node === null || node === undefined) throw noPullRequest(repo, number)
  const listNode = readListNode(node)
  if (listNode === undefined || listNode === 'empty') {
    throw new BiscuitError('UPSTREAM', 'Kiln cannot read the answer of the PR query.')
  }
  const restack = await restackOf(graphql, canRestack(listNode) ? [restackItem(listNode)] : [])
  const behindBy = restack.behindBy.get(listNode.id) ?? null
  const frame = fromPrNode(node, textOf(dictOf(answer.data['viewer'])['login']), behindBy)
  if (!frame) throw noPullRequest(repo, number)
  return { frame, rateLimit: restack.rateLimit ?? answer.rateLimit }
}

function noPullRequest(repo: string, number: number): BiscuitError {
  return new BiscuitError('NOT_FOUND', `GitHub gave no pull request ${repo}#${number}.`)
}

/**
 * Not a query of Kiln: the fields of one pull request that `findIssue` reads. Each field name
 * is also in the list query of Kiln.
 */
export const PR_HEAD_QUERY = /* GraphQL */ `
  query KilnConnectorPrHead($owner: String!, $name: String!, $number: Int!) {
    rateLimit {
      cost
      remaining
      resetAt
    }
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        number
        title
        body
        url
        headRefName
        repository {
          nameWithOwner
        }
      }
    }
  }
`

export interface PullRequestHead {
  readonly repo: string
  readonly number: number
  readonly title: string
  readonly body: string
  readonly url: string
  readonly head: string
}

export async function loadHead(
  graphql: GraphqlCall,
  repo: string,
  number: number,
): Promise<PullRequestHead> {
  const answer = await graphql(PR_HEAD_QUERY, { ...splitRepo(repo), number })
  const node = dictOf(answer.data['repository'])['pullRequest']
  if (!isPlainObject(node)) throw noPullRequest(repo, number)
  return {
    repo: textOf(dictOf(node['repository'])['nameWithOwner'], repo),
    number: isNumber(node['number']) ? node['number'] : number,
    title: textOf(node['title']),
    body: textOf(node['body']),
    url: textOf(node['url']),
    head: textOf(node['headRefName']),
  }
}
