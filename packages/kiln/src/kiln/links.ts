// The links of a pull request to its issue and its plan. Kiln finds the issue ID with the rules
// of Linear, then reads it in `links.json` of the knowledge base of the repo. `skillsaw tree
// build` writes that file (version 1), next to `tree.json`.
//
// Ported from Kiln (https://github.com/ember-workbench/kiln, MIT, Copyright (c) 2026 Joe Gaudet),
// commit 2c7522b8ea9f12ee60bbe781a57e30ac74998810:
// - packages/stacks/src/links.ts (all of it but `linksMarkdown`)
// - packages/stacks/src/load-links.ts (`fromFiles`, here `repoLinksFromFiles`)
// - packages/github/src/values.ts (the rules of `LinksFileValue`: what is strict, what is dropped)
// Changes: plain checks for the Millwork value classes, string unions for the enum classes.
import { isArray, isPlainObject, isString } from '@sindresorhus/is'
import type { PullRequest } from './model.js'
import type { LinksFiles } from './queries.js'

export const LINKS_VERSION = 1

export interface LinkedItem {
  readonly title: string
  readonly issue: string | null
  readonly reqs: readonly string[]
  readonly decisions: readonly string[]
  readonly adrs: readonly string[]
  readonly depends: readonly string[]
}

export interface LinkedPage {
  readonly title: string
  readonly kind: string
  readonly path: string
  readonly onePager: string | null
  readonly tracker: { readonly kind: string; readonly url: string } | null
}

/** links.json of a knowledge base, version 1. */
export interface LinksFile {
  readonly version: typeof LINKS_VERSION
  readonly tracker: {
    readonly kind?: string
    readonly space?: string
    readonly issueUrl?: string
  } | null
  readonly issues: Readonly<Record<string, readonly string[]>>
  readonly items: Readonly<Record<string, LinkedItem>>
  readonly pages: Readonly<Record<string, LinkedPage>>
}

/** Where Kiln found the issue ID of a pull request. */
export type IssueSource = 'branch' | 'title' | 'description'

/** The gap mark of a pull request. */
export type Gap = 'no-issue' | 'not-in-plan' | 'no-knowledge-base'

export const GAP_LABELS: Readonly<Record<Gap, string>> = {
  'no-issue': 'No issue',
  'not-in-plan': 'Not in a plan',
  'no-knowledge-base': 'No knowledge base',
}

// ───────────────────────────── Reading links.json ─────────────────────────────

/** A field outside the forgiving records is bad: the whole file is refused. */
class Unreadable extends Error {}

function isHttpsUrl(value: unknown): value is string {
  if (!isString(value)) return false
  try {
    return new URL(value).protocol === 'https:'
  } catch {
    return false
  }
}

function isTextList(value: unknown): value is string[] {
  return isArray(value) && value.every(item => isString(item))
}

/** Null and missing read as `undefined`. Another value must pass the test. */
function optional<T>(value: unknown, test: (value: unknown) => value is T): T | undefined | false {
  if (value === null || value === undefined) return undefined
  return test(value) ? value : false
}

function readItem(raw: unknown): LinkedItem | undefined {
  if (!isPlainObject(raw) || !isString(raw['title'])) return undefined
  // Kiln opens each link of the file, so each one is https.
  const issue = optional(raw['issue'], isHttpsUrl)
  if (issue === false) return undefined
  const lists = ['reqs', 'decisions', 'adrs', 'depends'] as const
  if (!lists.every(key => isTextList(raw[key]))) return undefined
  const list = (key: (typeof lists)[number]): string[] => [...(raw[key] as string[])]
  return {
    title: raw['title'],
    issue: issue ?? null,
    reqs: list('reqs'),
    decisions: list('decisions'),
    adrs: list('adrs'),
    depends: list('depends'),
  }
}

function readPage(raw: unknown): LinkedPage | undefined {
  if (!isPlainObject(raw)) return undefined
  const { title, kind, path } = raw
  if (!isString(title) || !isString(kind) || !isString(path)) return undefined
  const onePager = optional(raw['onePager'], isString)
  const tracker = optional(raw['tracker'], isTrackerLink)
  if (onePager === false || tracker === false) return undefined
  return {
    title,
    kind,
    path,
    onePager: onePager ?? null,
    tracker: tracker ? { kind: tracker.kind, url: tracker.url } : null,
  }
}

function isTrackerLink(value: unknown): value is { kind: string; url: string } {
  return isPlainObject(value) && isString(value['kind']) && isHttpsUrl(value['url'])
}

/** A record with no inherited keys: a file can name an entry `constructor`. */
function emptyRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>
}

/** A record of entries. A bad entry is dropped, and the others stay. */
function readEntries<T>(
  name: string,
  raw: unknown,
  read: (value: unknown) => T | undefined,
): Record<string, T> {
  if (raw === undefined || raw === null) throw new Unreadable(`${name}: required`)
  if (!isPlainObject(raw)) throw new Unreadable(`${name}: not an object`)
  const out = emptyRecord<T>()
  for (const [key, value] of Object.entries(raw)) {
    const item = read(value)
    if (item !== undefined) out[key] = item
  }
  return out
}

function readTracker(raw: unknown): LinksFile['tracker'] {
  if (raw === null || raw === undefined) return null
  if (!isPlainObject(raw)) throw new Unreadable('tracker: not an object')
  const kind = field(raw, 'kind', isString, 'not a string')
  const space = field(raw, 'space', isString, 'not a string')
  const issueUrl = field(raw, 'issueUrl', isHttpsUrl, 'not an https URL')
  return {
    ...(kind === undefined ? {} : { kind }),
    ...(space === undefined ? {} : { space }),
    ...(issueUrl === undefined ? {} : { issueUrl }),
  }
}

/** A field of the tracker. A wrong value refuses the whole file. */
function field<T>(
  raw: Record<string, unknown>,
  name: string,
  test: (value: unknown) => value is T,
  problem: string,
): T | undefined {
  const value = optional(raw[name], test)
  if (value === false) throw new Unreadable(`tracker.${name}: ${problem}`)
  return value
}

/**
 * Reads links.json. It refuses a file of another version. An item or a page with a link that
 * is not https is left out, and the others stay. A tracker rule that is not https refuses the
 * file.
 */
export function parseLinks(text: string): LinksFile {
  const value = versionOne(text)
  try {
    return {
      version: LINKS_VERSION,
      tracker: readTracker(value['tracker']),
      issues: readEntries('issues', value['issues'], item =>
        isTextList(item) ? [...item] : undefined,
      ),
      items: readEntries('items', value['items'], readItem),
      pages: readEntries('pages', value['pages'], readPage),
    }
  } catch (error) {
    if (error instanceof Unreadable) {
      throw new Error(`Kiln cannot read links.json: ${error.message}.`, { cause: error })
    }
    throw error
  }
}

/** The object of a links.json of the version 1. Throws for another text. */
function versionOne(text: string): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    throw new Error('links.json is not valid JSON.')
  }
  const version: unknown = isPlainObject(value) ? value['version'] : undefined
  if (isPlainObject(value) && version === LINKS_VERSION) return value
  throw new Error(
    `links.json has the version ${version === undefined ? 'none' : String(version)}. Kiln reads the version ${LINKS_VERSION}.`,
  )
}

// ───────────────────────────── The knowledge base of a repo ─────────────────────────────

/** The knowledge base of one repo, as Kiln reads it from the default branch. */
export interface RepoDocs {
  /** The folder of links.json and tree.json. */
  readonly folder: string
  readonly links: LinksFile
  /** The claude.ai link of each published page, by page key. */
  readonly published: Readonly<Record<string, string>>
  /** tracker.pagesUrl of the config, or null. */
  readonly pagesUrl: string | null
}

/** The links of one repo: read, not there, or a read that failed. */
export type RepoLinks =
  | { readonly state: 'ok'; readonly docs: RepoDocs }
  | { readonly state: 'none' }
  | { readonly state: 'error'; readonly message: string }

function parseJson(text: string | null): unknown {
  if (text === null) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** The kind folders of skillsaw, by kind. */
const KIND_DIRS: Readonly<Record<string, string>> = {
  adr: 'docs/adr',
  prd: 'docs/prd',
  'one-pager': 'docs/one-pagers',
  walkthrough: 'docs/walkthroughs',
  quality: 'docs/quality',
  'design-review': 'docs/design-reviews',
  triage: 'docs/triage',
}

function commonParent(dirs: readonly string[]): string {
  const parents = dirs.map(d => d.split('/').slice(0, -1))
  const first = parents[0] ?? []
  let n = 0
  while (n < first.length && parents.every(p => p[n] === first[n])) n++
  return first.slice(0, n).join('/')
}

export const DEFAULT_FOLDER = 'docs'

/**
 * The folder of links.json in a repo, from the text of `.skillsaw/config.json` (or null):
 * `docs.tree`, else the common parent of the kind folders, else `docs`.
 */
export function treeFolder(configText: string | null): string {
  const config = parseJson(configText)
  const docs = isPlainObject(config) && isPlainObject(config['docs']) ? config['docs'] : {}
  const given = (key: string): string => {
    const value = docs[key]
    return isString(value) ? value : ''
  }
  if (given('tree')) return given('tree')
  const parent = commonParent(Object.keys(KIND_DIRS).filter(given).map(given))
  const folders = Object.entries(KIND_DIRS).map(([kind, dir]) => {
    if (given(kind)) return given(kind)
    return parent ? `${parent}/${dir.split('/').at(-1)}` : dir
  })
  return commonParent(folders) || DEFAULT_FOLDER
}

/** The knowledge base of a repo from the text of its files. */
export function repoDocs(files: {
  folder: string
  links: LinksFile
  tree: string | null
  config: string | null
}): RepoDocs {
  const pagesUrl = dictOf(dictOf(parseJson(files.config))['tracker'])['pagesUrl']
  return {
    folder: files.folder,
    links: files.links,
    published: publishedPages(files.tree),
    pagesUrl: isHttpsLink(pagesUrl) ? pagesUrl : null,
  }
}

function dictOf(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {}
}

/** A text that starts as an https link. */
function isHttpsLink(value: unknown): value is string {
  return isString(value) && /^https:\/\//.test(value)
}

/** The claude.ai link of each page of tree.json. */
function publishedPages(tree: string | null): Record<string, string> {
  const published = emptyRecord<string>()
  for (const [key, entry] of Object.entries(dictOf(dictOf(parseJson(tree))['published']))) {
    const { url } = dictOf(entry)
    if (isHttpsLink(url)) published[key] = url
  }
  return published
}

/** The links of a repo from the files of the links query (`fromFiles` of load-links.ts). */
export function repoLinksFromFiles(folder: string, files: LinksFiles | null): RepoLinks {
  if (files === null) return { state: 'error', message: 'GitHub did not give the repo.' }
  if (files.links === null) return { state: 'none' }
  if (files.links.truncated) return { state: 'error', message: 'links.json is too large to read.' }
  try {
    const links = parseLinks(files.links.text)
    return {
      state: 'ok',
      docs: repoDocs({
        folder,
        links,
        tree: files.tree?.text ?? null,
        config: files.config?.text ?? null,
      }),
    }
  } catch (error) {
    return { state: 'error', message: error instanceof Error ? error.message : String(error) }
  }
}

/** The URL that opens a page: its claude.ai link, else its path under pagesUrl, else null. */
export function pageUrl(docs: RepoDocs, key: string, anchor?: string): string | null {
  const hash = anchor ? `#${anchor}` : ''
  const published = docs.published[key]
  if (published) return `${published}${hash}`
  const path = docs.links.pages[key]?.path
  if (docs.pagesUrl && path) return `${docs.pagesUrl.replace(/\/$/, '')}/${path}${hash}`
  return null
}

// ───────────────────────────── The issue of a pull request ─────────────────────────────

const KEY = /^[A-Z][A-Z0-9_]*$/
const ISSUE_KEY = /^([A-Z][A-Z0-9_]*)-\d+$/

/** The issue keys of the links files: the space of each tracker and the key of each issue. */
export function knownKeys(repos: Iterable<RepoLinks>): Set<string> {
  const keys = new Set<string>()
  for (const repo of repos) {
    if (repo.state !== 'ok') continue
    const space = repo.docs.links.tracker?.space
    if (space && KEY.test(space)) keys.add(space)
    for (const id of Object.keys(repo.docs.links.issues)) {
      const key = ISSUE_KEY.exec(id)?.[1]
      if (key) keys.add(key)
    }
  }
  return keys
}

/** The closing words, then the words that link with no close. */
const MAGIC_WORDS = [
  'close',
  'closes',
  'closed',
  'closing',
  'fix',
  'fixes',
  'fixed',
  'fixing',
  'resolve',
  'resolves',
  'resolved',
  'resolving',
  'complete',
  'completes',
  'completed',
  'completing',
  'implement',
  'implements',
  'implemented',
  'implementing',
  'ref',
  'refs',
  'references',
  'part of',
  'related to',
  'relates to',
  'contributes to',
  'toward',
  'towards',
]

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

export interface FoundIssue {
  /** ABC-123, or owner/name#123 for a GitHub issue. */
  readonly id: string
  readonly source: IssueSource
  /** The text that names the issue: the branch, the title, or the words of the description. */
  readonly quote: string
}

/**
 * The issue of a pull request, by the rules of Linear: an ID in the branch name, else in the
 * title, else after a magic word in the description. A GitHub issue counts only after a magic
 * word. Only an ID with a known key counts, and the case does not matter.
 */
export function findIssue(
  pr: Pick<PullRequest, 'repo' | 'head' | 'title' | 'body'>,
  keys: ReadonlySet<string>,
): FoundIssue | null {
  const alternatives = [...keys].map(escape).join('|')
  return (alternatives ? namedIssue(pr, alternatives) : null) ?? magicIssue(pr, alternatives)
}

/** An issue ID in the branch name, else in the title. */
function namedIssue(
  pr: Pick<PullRequest, 'head' | 'title'>,
  alternatives: string,
): FoundIssue | null {
  const named = new RegExp(`(?<![A-Za-z0-9])(${alternatives})-(\\d+)(?!\\d)`, 'i')
  for (const [source, text] of [
    ['branch', pr.head],
    ['title', pr.title],
  ] as const) {
    const match = named.exec(text)
    if (match) return { id: `${match[1]!.toUpperCase()}-${match[2]}`, source, quote: text }
  }
  return null
}

/** The owner or the name of a repo. GitHub permits 39 and 100 characters. */
const NAME_PART = '[A-Za-z0-9_.-]{1,100}'

/** The first issue after a magic word in the description. */
function magicIssue(
  pr: Pick<PullRequest, 'repo' | 'body'>,
  alternatives: string,
): FoundIssue | null {
  const words = [...MAGIC_WORDS]
    .sort((a, b) => b.length - a.length)
    .map(word => escape(word).replace(/ /g, '\\s+'))
    .join('|')
  // With no known key, the group matches nothing.
  const ids = [
    `(${alternatives || '(?!)'})-(\\d+)(?!\\d)`,
    `(${NAME_PART}\\/${NAME_PART})?#(\\d+)(?!\\d)`,
  ].join('|')
  // One run of spaces has one way to match, so a long run stays fast.
  const magic = new RegExp(`(?<![A-Za-z])(?:${words})\\s*(?::\\s*)?\\[?(?:${ids})`, 'i')
  const match = magic.exec(pr.body)
  if (!match) return null
  const [quote, key, number, repo, issue] = match
  const id = key ? `${key.toUpperCase()}-${number}` : `${repo ?? pr.repo}#${issue}`
  return { id, source: 'description', quote: quote.replace(/\s+/g, ' ') }
}

// ───────────────────────────── The links of a pull request ─────────────────────────────

export interface PageLink {
  readonly key: string
  readonly title: string
  readonly url: string | null
}

export interface ItemLink {
  /** prd/<dir>#WI-n */
  readonly key: string
  /** WI-n */
  readonly id: string
  readonly title: string
  readonly reqs: readonly string[]
  readonly decisions: readonly string[]
  readonly url: string | null
  readonly prd: PageLink
}

export interface AdrLink extends PageLink {
  /** ADR-0003 */
  readonly label: string
}

export interface PrLinks {
  readonly issue: (FoundIssue & { readonly url: string | null }) | null
  readonly items: readonly ItemLink[]
  readonly adrs: readonly AdrLink[]
  readonly project: { readonly kind: string; readonly url: string } | null
  readonly gap: Gap | null
}

const GITHUB_ISSUE = /^([^/\s]+\/[^/\s#]+)#(\d+)$/

function issueUrl(id: string, docs: RepoDocs | null, items: readonly LinkedItem[]): string | null {
  const github = GITHUB_ISSUE.exec(id)
  if (github) return `https://github.com/${github[1]}/issues/${github[2]}`
  const rule = docs?.links.tracker?.issueUrl
  if (rule?.includes('{id}')) return rule.replace('{id}', id)
  return items.map(item => item.issue).find(url => url !== null && /^https:\/\//.test(url)) ?? null
}

function pageLink(docs: RepoDocs, key: string): PageLink {
  return { key, title: docs.links.pages[key]?.title ?? key, url: pageUrl(docs, key) }
}

/** The project or epic of a PRD: its own tracker link, else the one of its one-pager. */
function projectOf(docs: RepoDocs, prd: string): PrLinks['project'] {
  const page = docs.links.pages[prd]
  const onePager = page?.onePager ? docs.links.pages[page.onePager] : undefined
  const tracker = page?.tracker ?? onePager?.tracker ?? null
  return tracker && { kind: tracker.kind, url: tracker.url }
}

/**
 * The chips and the gap mark of a pull request. Null while the links of its repo are not read,
 * or when the read failed.
 */
export function prLinks(
  pr: Pick<PullRequest, 'repo' | 'head' | 'title' | 'body'>,
  repo: RepoLinks | undefined,
  keys: ReadonlySet<string>,
): PrLinks | null {
  if (repo === undefined || repo.state === 'error') return null
  const found = findIssue(pr, keys)
  if (repo.state === 'none') {
    const issue = found ? { ...found, url: issueUrl(found.id, null, []) } : null
    return withoutItems(issue, 'no-knowledge-base')
  }
  const { docs } = repo
  if (!found) return withoutItems(null, 'no-issue')

  const keysOfItems = (docs.links.issues[found.id] ?? []).filter(key => docs.links.items[key])
  const linked = keysOfItems.map(key => docs.links.items[key]!)
  const issue = { ...found, url: issueUrl(found.id, docs, linked) }
  if (keysOfItems.length === 0) return withoutItems(issue, 'not-in-plan')

  const items = keysOfItems.map((key, i) => itemLink(docs, key, linked[i]!))
  const adrs = [...new Set(linked.flatMap(item => item.adrs))].map(key => ({
    ...pageLink(docs, key),
    label: `ADR-${/^adr\/(\d+)/.exec(key)?.[1] ?? key}`,
  }))
  return { issue, items, adrs, project: projectOf(docs, items[0]!.prd.key), gap: null }
}

function withoutItems(issue: PrLinks['issue'], gap: Gap): PrLinks {
  return { issue, items: [], adrs: [], project: null, gap }
}

function itemLink(docs: RepoDocs, key: string, item: LinkedItem): ItemLink {
  const [prd = '', id = ''] = key.split('#')
  return {
    key,
    id,
    title: item.title,
    reqs: [...item.reqs],
    decisions: [...item.decisions],
    url: pageUrl(docs, prd, id),
    prd: pageLink(docs, prd),
  }
}

export interface PlanLine {
  readonly prd: PageLink
  readonly items: readonly { readonly id: string; readonly url: string | null }[]
  readonly project: PrLinks['project']
}

const itemNumber = (id: string) => Number(/\d+$/.exec(id)?.[0] ?? 0)

/** The plan line of a stack: each PRD of its pull requests, with their work items in order. */
export function planLines(all: readonly (PrLinks | null)[]): PlanLine[] {
  const lines = new Map<
    string,
    { prd: PageLink; items: { id: string; url: string | null }[]; project: PrLinks['project'] }
  >()
  for (const { items, project } of all.filter(links => links !== null && links !== undefined)) {
    for (const item of items) {
      const line = lines.get(item.prd.key) ?? { prd: item.prd, items: [], project }
      if (!line.items.some(i => i.id === item.id)) line.items.push({ id: item.id, url: item.url })
      lines.set(item.prd.key, line)
    }
  }
  for (const line of lines.values()) line.items.sort((a, b) => itemNumber(a.id) - itemNumber(b.id))
  return [...lines.values()]
}
