import { isArray, isNumber, isString } from '@sindresorhus/is'
import type { Json } from '@biscuit-ts/core'
import { knownKeys, type RepoLinks } from './kiln/links.js'
import type { PullRequest } from './kiln/model.js'
import type { ListKind } from './kiln/queries.js'
import { loadLinks, loadList, type GraphqlCall, type LoadedList } from './load.js'
import { linkViews, stackView, type LinkView, type StackView } from './mapping.js'

export const LIST_KINDS: readonly ListKind[] = ['created', 'review-requests']

export interface DeriveOptions {
  readonly lists: readonly ListKind[]
  readonly maxPages?: number
  /** Read links.json of each repo of the lists, and of `repos`. */
  readonly withLinks: boolean
  /** More repos whose links.json to read, as owner/name. */
  readonly repos?: readonly string[]
  /** `false` leaves out the restack query: each restack need is then unknown. */
  readonly restack?: boolean
  readonly appUrl?: string
}

export interface Derived {
  readonly lists: readonly LoadedList[]
  /** The groups of each list as stacks. A stack of two lists shows one time: the first wins. */
  readonly stacks: readonly StackView[]
  /** The open pull requests of the lists, each one time. */
  readonly pullRequests: readonly PullRequest[]
  /** With `withLinks`: the links of each repo, by owner/name. */
  readonly links?: ReadonlyMap<string, RepoLinks>
  readonly keys?: ReadonlySet<string>
  /** True when a list is not whole: it has more pages, or a pull request that Kiln cannot read. */
  readonly partial: boolean
}

/** Adds each item whose key is not there. The first one wins. */
function addNew<T>(all: Map<string, T>, key: string, item: T): void {
  if (!all.has(key)) all.set(key, item)
}

type Links = Required<Pick<Derived, 'links' | 'keys'>>

/** The links of each repo of the pull requests, and of more repos. */
async function readLinksOf(
  graphql: GraphqlCall,
  pullRequests: readonly PullRequest[],
  more: readonly string[] = [],
): Promise<Links> {
  const repos = new Map<string, string>()
  for (const repo of [...pullRequests.map(pr => pr.repo), ...more]) {
    addNew(repos, repo.toLowerCase(), repo)
  }
  const links = await loadLinks(graphql, [...repos.values()])
  return { links, keys: knownKeys(links.values()) }
}

/** The stacks of the lists, each one time. */
function stacksOf(
  lists: readonly LoadedList[],
  found: Links | undefined,
  appUrl: string | undefined,
): StackView[] {
  const stacks = new Map<string, StackView>()
  for (const { kind, groups } of lists) {
    for (const group of groups) {
      const view = stackView(group, {
        list: kind,
        ...(appUrl === undefined ? {} : { appUrl }),
        ...(found ? { links: { repos: found.links, keys: found.keys } } : {}),
      })
      addNew(stacks, view.id, view)
    }
  }
  return [...stacks.values()]
}

/** Loads the lists, and the links when asked, and builds the stacks. */
export async function derive(graphql: GraphqlCall, options: DeriveOptions): Promise<Derived> {
  const { maxPages, restack } = options
  const limits = {
    ...(maxPages === undefined ? {} : { maxPages }),
    ...(restack === undefined ? {} : { restack }),
  }
  const lists: LoadedList[] = []
  for (const kind of options.lists) lists.push(await loadList(graphql, kind, limits))

  const byId = new Map<string, PullRequest>()
  for (const pr of lists.flatMap(list => list.pullRequests)) addNew(byId, pr.id, pr)
  const pullRequests = [...byId.values()]
  const found = options.withLinks
    ? await readLinksOf(graphql, pullRequests, options.repos)
    : undefined
  return {
    lists,
    stacks: stacksOf(lists, found, options.appUrl),
    pullRequests,
    ...found,
    partial: lists.some(list => list.more || list.unreadable > 0),
  }
}

/** The plan items of each repo whose links.json was read. */
export function derivedLinkViews(derived: Derived): LinkView[] {
  const views: LinkView[] = []
  for (const [repo, links] of derived.links ?? []) {
    if (links.state !== 'ok') continue
    views.push(...linkViews(repo, links.docs, derived.pullRequests, derived.keys))
  }
  return views
}

// ───────────────────────────── Settings ─────────────────────────────

type Settings = Readonly<Record<string, Json>>

/** The setting `lists`: the lists that the mirror reads. Default: `created`. */
export function listsSetting(settings: Settings): ListKind[] {
  const value = settings['lists']
  const lists = isArray(value) ? LIST_KINDS.filter(kind => value.includes(kind)) : []
  return lists.length > 0 ? lists : ['created']
}

/** The setting `repos`: more repos whose links.json the mirror reads. */
export function reposSetting(settings: Settings): string[] {
  const value = settings['repos']
  return isArray(value)
    ? value.filter((repo): repo is string => isString(repo) && /^[^/\s]+\/[^/\s]+$/.test(repo))
    : []
}

export function maxPagesSetting(settings: Settings): number | undefined {
  const value = settings['maxPages']
  return isNumber(value) && Number.isInteger(value) && value > 0 ? value : undefined
}
