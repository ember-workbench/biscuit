import { isArray, isNonEmptyString, isNumber, isPlainObject, isString } from '@sindresorhus/is'
import {
  BiscuitError,
  isBiscuitError,
  type Change,
  type MirrorRecord,
  type RecordRef,
  type SyncContext,
  type SyncPage,
  type SyncResource,
} from '@biscuit-ts/core'
import {
  isPullRequest,
  issueCommentRecord,
  issueRecord,
  parseId,
  pullRecord,
  repoRecord,
  reviewCommentRecord,
  reviewRecord,
  userRecord,
  ANCHORS,
  type GithubComment,
  type GithubIssue,
  type GithubPull,
  type GithubRepo,
  type GithubReview,
  type GithubUser,
} from './mapping.js'
import { isoAt } from './time.js'

/** The default of the setting `backfillDays`. */
export const DEFAULT_BACKFILL_DAYS = 90
const PAGE_SIZE = 100
/** A page of pull requests for the reviews: each one costs one more request. */
const REVIEW_PAGE_SIZE = 20
/** The next poll reads again from one minute before the start of the last pass. */
const OVERLAP_MS = 60_000

type Query = Readonly<Record<string, string | number | undefined>>

/** `.` or `..`. It is no name: it changes the path of a request. */
const isDots = (part: string): boolean => /^\.\.?$/.test(part)

/** `owner/repo`, with no part `.` or `..`. */
function isRepoName(text: string): boolean {
  return /^[^/\s]+\/[^/\s]+$/.test(text) && !text.split('/').some(isDots)
}

/** `owner/repo` as two path parts. */
function repoPath(repo: string): string {
  return repo.split('/').map(encodeURIComponent).join('/')
}

/**
 * One GET. GitHub reports a used-up rate limit with a 403. `Connector.classify`
 * (`githubClassify`) names that response, so the HTTP client throws `RATE_LIMITED` for it, for
 * a sync and for an action alike. The worker keeps the cursor and tries again after
 * `details.rateLimit.resetAt`.
 */
async function get<T>(context: SyncContext, url: string, query?: Query): Promise<T> {
  const response = await context.http.request<T>({
    url,
    ...(query ? { query } : {}),
    ...(context.signal ? { signal: context.signal } : {}),
  })
  return response.data
}

/** The statuses that mean "this repository has no such data": gone, off, or blocked. */
function absent(error: unknown): boolean {
  return (
    isBiscuitError(error, 'UPSTREAM') &&
    (error.status === 404 || error.status === 410 || error.status === 451)
  )
}

async function getOrUndefined<T>(context: SyncContext, url: string): Promise<T | undefined> {
  try {
    return await get<T>(context, url)
  } catch (error) {
    if (absent(error)) return undefined
    throw error
  }
}

function list<T>(value: unknown): T[] {
  return isArray(value) ? (value as T[]) : []
}

function upsert(record: MirrorRecord): Change {
  return { op: 'upsert', record }
}

function parseCursor(cursor: string | undefined, resource: string): Record<string, unknown> {
  if (cursor === undefined) return {}
  try {
    const value: unknown = JSON.parse(cursor)
    if (isPlainObject(value) && value['v'] === 1) return value
  } catch {
    // The error below covers it.
  }
  throw new BiscuitError('INVALID_INPUT', `github ${resource}: the sync cursor is not valid.`)
}

function backfillStart(context: SyncContext, now: Date): string | undefined {
  const setting = context.settings['backfillDays']
  const days = isNumber(setting) && setting >= 0 ? setting : DEFAULT_BACKFILL_DAYS
  // 0: no limit. The whole history is read. So is it for a start before 1970.
  const start = now.getTime() - days * 86_400_000
  return days === 0 || start < 0 ? undefined : isoAt(start)
}

/** One page of the repositories of the connection. */
async function repoPage(context: SyncContext, page: number): Promise<GithubRepo[]> {
  if (context.connection.kind === 'install') {
    const data = await get<{ repositories?: unknown }>(context, '/installation/repositories', {
      per_page: PAGE_SIZE,
      page,
    })
    return list<GithubRepo>(data?.repositories)
  }
  return list<GithubRepo>(
    await get(context, '/user/repos', { per_page: PAGE_SIZE, page, sort: 'full_name' }),
  )
}

// ───────────────────────────── A pass over each repository ─────────────────────────────

interface PhaseResult {
  readonly changes: readonly Change[]
  /** `true`: the same phase has one more page. */
  readonly more: boolean
  /** Kept for the next phases of the same repository. */
  readonly flag?: boolean
}

interface Phase {
  /** Skips the phase for a repository when it returns `false`. */
  readonly when?: (flag: boolean) => boolean
  run(
    context: SyncContext,
    repo: string,
    page: number,
    since: string | undefined,
  ): Promise<PhaseResult>
}

interface PassCursor {
  v: 1
  /** Only changes at or after this time. Absent: the whole history. */
  since?: string
  /** The start of this pass. The next poll reads from here. */
  started: string
  /** The next page of the list of repositories. */
  rp: number
  /** `true` when the list of repositories has no more pages. */
  last: boolean
  /** The repositories of the current page. So the cursor stays small. */
  names: string[]
  i: number
  phase: number
  page: number
  flag: boolean
}

/** The state of a pass: the stored one, or the start of a new pass. */
function passOf(
  context: SyncContext,
  cursor: string | undefined,
  resource: string,
  now: () => Date,
): PassCursor {
  const raw = parseCursor(cursor, resource)
  if (isArray(raw['names'])) return raw as unknown as PassCursor
  const since = cursor === undefined ? backfillStart(context, now()) : raw['since']
  return {
    v: 1,
    ...(isString(since) ? { since } : {}),
    started: now().toISOString(),
    rp: 1,
    last: false,
    names: [],
    i: 0,
    phase: 0,
    page: 1,
    flag: false,
  }
}

/** Runs one page of a phase. A repository without the data gives no change. */
async function runPhase(
  phase: Phase,
  context: SyncContext,
  repo: string,
  state: PassCursor,
): Promise<PhaseResult> {
  try {
    return await phase.run(context, repo, state.page, state.since)
  } catch (error) {
    // The repository is gone, or the feature is off (issues can be disabled).
    if (!absent(error)) throw error
    // With the issues turned off (410), the repository still has pull requests.
    const off = isBiscuitError(error) && error.status === 410
    return { changes: [], more: false, flag: off }
  }
}

/** Moves the state to the next page, the next phase or the next repository. */
function advance(state: PassCursor, more: boolean, phases: readonly Phase[]): void {
  if (more) {
    state.page += 1
    return
  }
  state.page = 1
  state.phase += 1
  while (state.phase < phases.length && phases[state.phase]!.when?.(state.flag) === false) {
    state.phase += 1
  }
  if (state.phase < phases.length) return
  state.phase = 0
  state.flag = false
  state.i += 1
}

/** Reads the next page of the repositories into the state. `false`: there is none left. */
async function nextNames(context: SyncContext, state: PassCursor): Promise<boolean> {
  if (state.last) return false
  const repos = await repoPage(context, state.rp)
  state.names = repos.map(repo => repo.full_name).filter(isNonEmptyString)
  state.i = 0
  state.rp += 1
  state.last = repos.length < PAGE_SIZE
  return state.names.length > 0
}

/**
 * A resource that reads each repository of the connection, one request for each call of
 * `pull`. The cursor holds the place: the page of the repository list, the repository, the
 * phase and the page. So a pass that stops goes on at the same request.
 * A backfill starts at `backfillDays` before now. The next poll starts at the start time of
 * the last pass.
 */
function perRepo(
  resource: Pick<SyncResource, 'name' | 'types' | 'pollSeconds' | 'fetch'>,
  phases: readonly Phase[],
  now: () => Date,
): SyncResource {
  return {
    ...resource,
    async pull(context, cursor): Promise<SyncPage> {
      const state = passOf(context, cursor, resource.name, now)
      const done = (changes: readonly Change[]): SyncPage => ({
        changes,
        done: true,
        nextPoll: JSON.stringify({
          v: 1,
          since: new Date(Date.parse(state.started) - OVERLAP_MS).toISOString(),
        }),
      })
      if (state.i >= state.names.length && !(await nextNames(context, state))) return done([])
      const repo = state.names[state.i]!
      const result = await runPhase(phases[state.phase]!, context, repo, state)
      state.flag ||= result.flag === true
      advance(state, result.more, phases)
      if (state.i >= state.names.length && state.last) return done(result.changes)
      return { changes: result.changes, cursor: JSON.stringify(state), done: false }
    },
  }
}

const atOrAfter = (time: string | undefined, since: string | undefined): boolean =>
  since === undefined || (isString(time) && Date.parse(time) >= Date.parse(since))

/** Pull requests, newest change first. The API has no `since`, so the page order ends it. */
async function pullsPage(
  context: SyncContext,
  repo: string,
  { page, since, size }: { page: number; since: string | undefined; size: number },
): Promise<{ pulls: GithubPull[]; more: boolean }> {
  const items = list<GithubPull>(
    await get(context, `/repos/${repoPath(repo)}/pulls`, {
      state: 'all',
      sort: 'updated',
      direction: 'desc',
      per_page: size,
      page,
    }),
  )
  const pulls = items.filter(pull => atOrAfter(pull.updated_at, since))
  return { pulls, more: items.length === size && pulls.length === items.length }
}

// ───────────────────────────── Fetch one record again ─────────────────────────────

async function fetchRepo(context: SyncContext, name: string): Promise<MirrorRecord | undefined> {
  if (!isRepoName(name)) return undefined
  const repo = await getOrUndefined<GithubRepo>(context, `/repos/${repoPath(name)}`)
  return repo ? repoRecord(repo) : undefined
}

async function fetchUser(context: SyncContext, login: string): Promise<MirrorRecord | undefined> {
  if (isDots(login)) return undefined
  const user = await getOrUndefined<GithubUser>(context, `/users/${encodeURIComponent(login)}`)
  return user ? userRecord(user) : undefined
}

/** How to read a record that is in a repository again. */
interface InRepo {
  /** The part of the id after `#`. The groups go to `path` and `record`. */
  readonly rest: RegExp
  /** The path below the repository. */
  path(...groups: string[]): string
  record(data: never, repo: string, ...groups: string[]): MirrorRecord | undefined
}

const IN_REPO: ReadonlyMap<string, InRepo> = new Map<string, InRepo>([
  [
    'issue',
    {
      rest: /^(\d+)$/,
      path: number => `issues/${number}`,
      // The issues API also answers for the number of a pull request. That is no issue.
      record: (issue: GithubIssue, repo) =>
        isPullRequest(issue) ? undefined : issueRecord(issue, repo),
    },
  ],
  [
    'pull_request',
    {
      rest: /^(\d+)$/,
      path: number => `pulls/${number}`,
      record: (pull: GithubPull, repo) => pullRecord(pull, repo),
    },
  ],
  [
    'issue_comment',
    {
      rest: new RegExp(`^${ANCHORS.issue_comment}(\\d+)$`),
      path: id => `issues/comments/${id}`,
      record: (comment: GithubComment, repo) => issueCommentRecord(comment, { repo }),
    },
  ],
  [
    'pull_request_review_comment',
    {
      rest: new RegExp(`^${ANCHORS.pull_request_review_comment}(\\d+)$`),
      path: id => `pulls/comments/${id}`,
      record: (comment: GithubComment, repo) => reviewCommentRecord(comment, { repo }),
    },
  ],
  [
    'pull_request_review',
    {
      // The id has the number of the pull request: `12-pullrequestreview-80`.
      rest: new RegExp(`^(\\d+)-${ANCHORS.pull_request_review}(\\d+)$`),
      path: (number, id) => `pulls/${number}/reviews/${id}`,
      record: (review: GithubReview, repo, number) =>
        reviewRecord(review, { repo, number: Number(number) }),
    },
  ],
])

async function fetchRecord(
  context: SyncContext,
  ref: RecordRef,
): Promise<MirrorRecord | undefined> {
  if (ref.type === 'repo') return fetchRepo(context, ref.id)
  if (ref.type === 'user') return fetchUser(context, ref.id)
  const id = parseId(ref.id)
  if (!id || !isRepoName(id.repo)) return undefined
  const kind = IN_REPO.get(ref.type)
  const groups = kind?.rest.exec(id.rest)?.slice(1)
  if (!kind || !groups) return undefined
  const url = `/repos/${repoPath(id.repo)}/${kind.path(...groups)}`
  const data = await getOrUndefined<never>(context, url)
  return data ? kind.record(data, id.repo, ...groups) : undefined
}

// ───────────────────────────── The resources ─────────────────────────────

/**
 * Seconds between the polls of each resource. Webhooks carry the live changes, so a poll is
 * the safety net: one request for each repository and resource. An hour keeps that load low
 * for an installation with many repositories.
 */
export const DEFAULT_POLL_SECONDS = {
  repos: 3600,
  issues: 3600,
  comments: 3600,
  reviews: 3600,
  users: 86_400,
} as const

export type GithubPollSeconds = Partial<Record<keyof typeof DEFAULT_POLL_SECONDS, number>>

/** A page of a list that GitHub sorts by the last change, oldest first. */
async function changedPage<T>(
  context: SyncContext,
  path: string,
  { state, since, page }: { state?: string; since: string | undefined; page: number },
): Promise<{ items: T[]; more: boolean }> {
  const items = list<T>(
    await get(context, path, {
      ...(state ? { state } : {}),
      sort: 'updated',
      direction: 'asc',
      since,
      per_page: PAGE_SIZE,
      page,
    }),
  )
  return { items, more: items.length === PAGE_SIZE }
}

/**
 * Issues. The list also has the pull requests that changed: they only set the flag, and the
 * next phase reads them with their own fields.
 */
const issuePhase: Phase = {
  async run(context, repo, page, since) {
    const path = `/repos/${repoPath(repo)}/issues`
    const query = { state: 'all', since, page }
    const { items, more } = await changedPage<GithubIssue>(context, path, query)
    return {
      changes: items
        .filter(item => !isPullRequest(item))
        .map(item => upsert(issueRecord(item, repo))),
      more,
      flag: items.some(isPullRequest),
    }
  },
}

const pullPhase: Phase = {
  when: flag => flag,
  async run(context, repo, page, since) {
    const { pulls, more } = await pullsPage(context, repo, { page, since, size: PAGE_SIZE })
    return { changes: pulls.map(pull => upsert(pullRecord(pull, repo))), more }
  },
}

/** The comments of a repository, from one of its two lists. */
function commentPhase(
  list: string,
  record: (item: GithubComment, parent: { repo: string }) => MirrorRecord,
): Phase {
  return {
    async run(context, repo, page, since) {
      const path = `/repos/${repoPath(repo)}/${list}`
      const { items, more } = await changedPage<GithubComment>(context, path, { since, page })
      return { changes: items.map(item => upsert(record(item, { repo }))), more }
    },
  }
}

/** The reviews of one pull request, 1000 at most. */
async function reviewsOf(context: SyncContext, repo: string, number: number): Promise<Change[]> {
  const changes: Change[] = []
  for (let page = 1; page <= 10; page++) {
    const query = { per_page: PAGE_SIZE, page }
    const path = `/repos/${repoPath(repo)}/pulls/${number}/reviews`
    const items = list<GithubReview>(await get(context, path, query))
    for (const review of items) changes.push(upsert(reviewRecord(review, { repo, number })))
    if (items.length < PAGE_SIZE) break
  }
  return changes
}

/**
 * GitHub lists reviews for one pull request only. So: the pull requests that changed, then the
 * reviews of each. One request after the other, as GitHub asks.
 */
const reviewPhase: Phase = {
  async run(context, repo, page, since) {
    const size = REVIEW_PAGE_SIZE
    const { pulls, more } = await pullsPage(context, repo, { page, since, size })
    const changes: Change[] = []
    for (const pull of pulls) {
      for (const change of await reviewsOf(context, repo, pull.number)) changes.push(change)
    }
    return { changes, more }
  },
}

/**
 * The whole list of the repositories, at each pass. A repository that left the list stays in
 * the mirror until a `repository` or `installation_repositories` webhook removes it.
 */
async function pullRepos(context: SyncContext, cursor: string | undefined): Promise<SyncPage> {
  const raw = parseCursor(cursor, 'repos')
  const page = isNumber(raw['page']) ? raw['page'] : 1
  const items = await repoPage(context, page)
  const changes = items
    .filter(repo => isNonEmptyString(repo.full_name))
    .map(repo => upsert(repoRecord(repo)))
  return items.length < PAGE_SIZE
    ? { changes, done: true, nextPoll: JSON.stringify({ v: 1 }) }
    : { changes, cursor: JSON.stringify({ v: 1, page: page + 1 }), done: false }
}

const usersDone = (changes: readonly Change[]): SyncPage => ({
  changes,
  done: true,
  nextPoll: JSON.stringify({ v: 1 }),
})

/** The changes of a list of users. An entry with no login gives none. */
function userChanges(users: readonly (GithubUser | null | undefined)[]): Change[] {
  return users.flatMap(user =>
    user && isNonEmptyString(user.login) ? [upsert(userRecord(user))] : [],
  )
}

/** The members of an organization, one page. An organization can hide them: then there are none. */
async function membersPage(context: SyncContext, org: string, page: number): Promise<GithubUser[]> {
  const path = `/orgs/${encodeURIComponent(org)}/members`
  try {
    return list<GithubUser>(await get(context, path, { per_page: PAGE_SIZE, page }))
  } catch (error) {
    if (absent(error) || (isBiscuitError(error, 'UPSTREAM') && error.status === 403)) return []
    throw error
  }
}

interface OrgPlace {
  readonly orgs: readonly string[]
  readonly i: number
  readonly page: number
}

async function pullMembers(context: SyncContext, { orgs, i, page }: OrgPlace): Promise<SyncPage> {
  const org = orgs[i]
  if (org === undefined) return usersDone([])
  const members = await membersPage(context, org, page)
  const changes = userChanges(members)
  const next = members.length === PAGE_SIZE ? { i, page: page + 1 } : { i: i + 1, page: 1 }
  return next.i >= orgs.length
    ? usersDone(changes)
    : { changes, cursor: JSON.stringify({ v: 1, orgs, ...next }), done: false }
}

/** An install on an organization: its members. An install on a user: that user. */
async function pullInstallUsers(context: SyncContext): Promise<SyncPage> {
  const { login, targetType } = context.connection.meta
  if (!isNonEmptyString(login)) return usersDone([])
  if (targetType === 'Organization') {
    return pullMembers(context, { orgs: [login], i: 0, page: 1 })
  }
  const user = await getOrUndefined<GithubUser>(context, `/users/${encodeURIComponent(login)}`)
  return usersDone(user ? [upsert(userRecord(user))] : [])
}

/** A user connection: the user, then the members of each organization of the user. */
async function pullOwnUsers(context: SyncContext): Promise<SyncPage> {
  const changes = userChanges([await get<GithubUser>(context, '/user')])
  const memberships = list<{ login?: string }>(
    await get(context, '/user/orgs', { per_page: PAGE_SIZE }),
  )
  const orgs = memberships.map(org => org.login).filter(isNonEmptyString)
  return orgs.length === 0
    ? usersDone(changes)
    : { changes, cursor: JSON.stringify({ v: 1, orgs, i: 0, page: 1 }), done: false }
}

async function pullUsers(context: SyncContext, cursor: string | undefined): Promise<SyncPage> {
  const raw = parseCursor(cursor, 'users')
  if (isArray(raw['orgs'])) {
    return pullMembers(context, {
      orgs: raw['orgs'].filter(isNonEmptyString),
      i: isNumber(raw['i']) ? raw['i'] : 0,
      page: isNumber(raw['page']) ? raw['page'] : 1,
    })
  }
  return context.connection.kind === 'install' ? pullInstallUsers(context) : pullOwnUsers(context)
}

/**
 * The sync resources of GitHub, in this order: `repos`, `issues`, `comments`, `reviews`,
 * `users`. Webhooks carry the live changes. The polls are the safety net.
 */
export function githubSync(
  options: { now?: () => Date; pollSeconds?: GithubPollSeconds } = {},
): readonly SyncResource[] {
  const now = options.now ?? (() => new Date())
  const base = (name: keyof typeof DEFAULT_POLL_SECONDS, types: readonly string[]) => {
    const value = options.pollSeconds?.[name]
    const pollSeconds = isNumber(value) && value >= 1 ? value : DEFAULT_POLL_SECONDS[name]
    return { name, types, pollSeconds, fetch: fetchRecord }
  }
  const comments = [
    commentPhase('issues/comments', issueCommentRecord),
    commentPhase('pulls/comments', reviewCommentRecord),
  ]
  return [
    { ...base('repos', ['repo']), pull: pullRepos },
    perRepo(base('issues', ['issue', 'pull_request']), [issuePhase, pullPhase], now),
    perRepo(base('comments', ['issue_comment', 'pull_request_review_comment']), comments, now),
    perRepo(base('reviews', ['pull_request_review']), [reviewPhase], now),
    { ...base('users', ['user']), pull: pullUsers },
  ]
}
