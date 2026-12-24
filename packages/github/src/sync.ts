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

/** `owner/repo`. A part `.` or `..` is no name: it changes the path of a request. */
function isRepoName(text: string): boolean {
  return /^[^/\s]+\/[^/\s]+$/.test(text) && !text.split('/').some(part => /^\.\.?$/.test(part))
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
  // 0: no limit. The whole history is read. So is it for a time before the first date.
  return days === 0 ? undefined : isoAt(now.getTime() - days * 86_400_000)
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
      const raw = parseCursor(cursor, resource.name)
      let state: PassCursor
      if (isArray(raw['names'])) {
        state = raw as unknown as PassCursor
      } else {
        const since = cursor === undefined ? backfillStart(context, now()) : raw['since']
        state = {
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
      const done = (changes: readonly Change[]): SyncPage => ({
        changes,
        done: true,
        nextPoll: JSON.stringify({
          v: 1,
          since: new Date(Date.parse(state.started) - OVERLAP_MS).toISOString(),
        }),
      })

      if (state.i >= state.names.length) {
        if (state.last) return done([])
        const repos = await repoPage(context, state.rp)
        state.names = repos.map(repo => repo.full_name).filter(isNonEmptyString)
        state.i = 0
        state.rp += 1
        state.last = repos.length < PAGE_SIZE
        if (state.names.length === 0) return done([])
      }

      const repo = state.names[state.i]!
      const phase = phases[state.phase]!
      let result: PhaseResult
      try {
        result = await phase.run(context, repo, state.page, state.since)
      } catch (error) {
        // The repository is gone, or the feature is off (issues can be disabled).
        if (!absent(error)) throw error
        // With the issues turned off (410), the repository still has pull requests.
        const off = isBiscuitError(error) && error.status === 410
        result = { changes: [], more: false, flag: off }
      }
      state.flag ||= result.flag === true

      if (result.more) {
        state.page += 1
      } else {
        state.page = 1
        state.phase += 1
        while (state.phase < phases.length && phases[state.phase]!.when?.(state.flag) === false) {
          state.phase += 1
        }
        if (state.phase >= phases.length) {
          state.phase = 0
          state.flag = false
          state.i += 1
        }
      }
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
  page: number,
  since: string | undefined,
  size: number,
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

async function fetchRecord(
  context: SyncContext,
  ref: RecordRef,
): Promise<MirrorRecord | undefined> {
  if (ref.type === 'repo') {
    if (!isRepoName(ref.id)) return undefined
    const repo = await getOrUndefined<GithubRepo>(context, `/repos/${repoPath(ref.id)}`)
    return repo ? repoRecord(repo) : undefined
  }
  if (ref.type === 'user') {
    const user = await getOrUndefined<GithubUser>(context, `/users/${encodeURIComponent(ref.id)}`)
    return user ? userRecord(user) : undefined
  }
  const id = parseId(ref.id)
  if (!id || !isRepoName(id.repo)) return undefined
  const base = `/repos/${repoPath(id.repo)}`
  const numeric = (prefix: string): string | undefined => {
    const rest = id.rest.startsWith(prefix) ? id.rest.slice(prefix.length) : ''
    return /^\d+$/.test(rest) ? rest : undefined
  }
  switch (ref.type) {
    case 'issue': {
      const number = numeric('')
      const issue = number
        ? await getOrUndefined<GithubIssue>(context, `${base}/issues/${number}`)
        : undefined
      // The issues API also answers for the number of a pull request. That is no issue.
      return issue && !isPullRequest(issue) ? issueRecord(issue, id.repo) : undefined
    }
    case 'pull_request': {
      const number = numeric('')
      const pull = number
        ? await getOrUndefined<GithubPull>(context, `${base}/pulls/${number}`)
        : undefined
      return pull ? pullRecord(pull, id.repo) : undefined
    }
    case 'issue_comment': {
      const comment = numeric(ANCHORS.issue_comment)
      const data = comment
        ? await getOrUndefined<GithubComment>(context, `${base}/issues/comments/${comment}`)
        : undefined
      return data ? issueCommentRecord(data, { repo: id.repo }) : undefined
    }
    case 'pull_request_review_comment': {
      const comment = numeric(ANCHORS.pull_request_review_comment)
      const data = comment
        ? await getOrUndefined<GithubComment>(context, `${base}/pulls/comments/${comment}`)
        : undefined
      return data ? reviewCommentRecord(data, { repo: id.repo }) : undefined
    }
    case 'pull_request_review': {
      // The id has the number of the pull request: `12-pullrequestreview-80`.
      const match = /^(\d+)-pullrequestreview-(\d+)$/.exec(id.rest)
      const data = match
        ? await getOrUndefined<GithubReview>(
            context,
            `${base}/pulls/${match[1]}/reviews/${match[2]}`,
          )
        : undefined
      return data && match
        ? reviewRecord(data, { repo: id.repo, number: Number(match[1]) })
        : undefined
    }
    default:
      return undefined
  }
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

/**
 * The sync resources of GitHub, in this order: `repos`, `issues`, `comments`, `reviews`,
 * `users`. Webhooks carry the live changes. The polls are the safety net.
 */
export function githubSync(
  options: { now?: () => Date; pollSeconds?: GithubPollSeconds } = {},
): readonly SyncResource[] {
  const now = options.now ?? (() => new Date())
  const poll = (name: keyof typeof DEFAULT_POLL_SECONDS): number => {
    const value = options.pollSeconds?.[name]
    return isNumber(value) && value >= 1 ? value : DEFAULT_POLL_SECONDS[name]
  }

  const repos: SyncResource = {
    name: 'repos',
    types: ['repo'],
    pollSeconds: poll('repos'),
    fetch: fetchRecord,
    // The whole list, at each pass. A repository that left the list stays in the mirror
    // until a `repository` or `installation_repositories` webhook removes it.
    async pull(context, cursor) {
      const raw = parseCursor(cursor, 'repos')
      const page = isNumber(raw['page']) ? raw['page'] : 1
      const items = await repoPage(context, page)
      const changes = items
        .filter(repo => isNonEmptyString(repo.full_name))
        .map(repo => upsert(repoRecord(repo)))
      return items.length < PAGE_SIZE
        ? { changes, done: true, nextPoll: JSON.stringify({ v: 1 }) }
        : { changes, cursor: JSON.stringify({ v: 1, page: page + 1 }), done: false }
    },
  }

  const issues = perRepo(
    {
      name: 'issues',
      types: ['issue', 'pull_request'],
      pollSeconds: poll('issues'),
      fetch: fetchRecord,
    },
    [
      {
        // Issues, oldest change first. The list also has the pull requests that changed:
        // they only set the flag, and the next phase reads them with their own fields.
        async run(context, repo, page, since) {
          const items = list<GithubIssue>(
            await get(context, `/repos/${repoPath(repo)}/issues`, {
              state: 'all',
              sort: 'updated',
              direction: 'asc',
              since,
              per_page: PAGE_SIZE,
              page,
            }),
          )
          return {
            changes: items
              .filter(item => !isPullRequest(item))
              .map(item => upsert(issueRecord(item, repo))),
            more: items.length === PAGE_SIZE,
            flag: items.some(isPullRequest),
          }
        },
      },
      {
        when: flag => flag,
        async run(context, repo, page, since) {
          const { pulls, more } = await pullsPage(context, repo, page, since, PAGE_SIZE)
          return { changes: pulls.map(pull => upsert(pullRecord(pull, repo))), more }
        },
      },
    ],
    now,
  )

  const sinceList =
    <T>(path: string, record: (item: T, repo: string) => MirrorRecord): Phase['run'] =>
    async (context, repo, page, since) => {
      const items = list<T>(
        await get(context, `/repos/${repoPath(repo)}/${path}`, {
          sort: 'updated',
          direction: 'asc',
          since,
          per_page: PAGE_SIZE,
          page,
        }),
      )
      return {
        changes: items.map(item => upsert(record(item, repo))),
        more: items.length === PAGE_SIZE,
      }
    }

  const comments = perRepo(
    {
      name: 'comments',
      types: ['issue_comment', 'pull_request_review_comment'],
      pollSeconds: poll('comments'),
      fetch: fetchRecord,
    },
    [
      {
        run: sinceList<GithubComment>('issues/comments', (item, repo) =>
          issueCommentRecord(item, { repo }),
        ),
      },
      {
        run: sinceList<GithubComment>('pulls/comments', (item, repo) =>
          reviewCommentRecord(item, { repo }),
        ),
      },
    ],
    now,
  )

  const reviews = perRepo(
    {
      name: 'reviews',
      types: ['pull_request_review'],
      pollSeconds: poll('reviews'),
      fetch: fetchRecord,
    },
    [
      {
        // GitHub lists reviews for one pull request only. So: the pull requests that changed,
        // then the reviews of each. One request after the other, as GitHub asks.
        async run(context, repo, page, since) {
          const { pulls, more } = await pullsPage(context, repo, page, since, REVIEW_PAGE_SIZE)
          const changes: Change[] = []
          for (const pull of pulls) {
            for (let reviewPage = 1; reviewPage <= 10; reviewPage++) {
              const items = list<GithubReview>(
                await get(context, `/repos/${repoPath(repo)}/pulls/${pull.number}/reviews`, {
                  per_page: PAGE_SIZE,
                  page: reviewPage,
                }),
              )
              for (const review of items) {
                changes.push(upsert(reviewRecord(review, { repo, number: pull.number })))
              }
              if (items.length < PAGE_SIZE) break
            }
          }
          return { changes, more }
        },
      },
    ],
    now,
  )

  const users: SyncResource = {
    name: 'users',
    types: ['user'],
    pollSeconds: poll('users'),
    fetch: fetchRecord,
    // An install on an organization: its members. An install on a user: that user.
    // A user connection: the user, then the members of each organization of the user.
    async pull(context, cursor) {
      const raw = parseCursor(cursor, 'users')
      const restart = JSON.stringify({ v: 1 })
      const changes: Change[] = []
      let orgs: string[]
      let index = 0
      let page = 1
      if (isArray(raw['orgs'])) {
        orgs = raw['orgs'].filter(isNonEmptyString)
        index = isNumber(raw['i']) ? raw['i'] : 0
        page = isNumber(raw['page']) ? raw['page'] : 1
      } else if (context.connection.kind === 'install') {
        const login = context.connection.meta['login']
        if (!isNonEmptyString(login)) return { changes, done: true, nextPoll: restart }
        if (context.connection.meta['targetType'] !== 'Organization') {
          const user = await getOrUndefined<GithubUser>(
            context,
            `/users/${encodeURIComponent(login)}`,
          )
          return { changes: user ? [upsert(userRecord(user))] : [], done: true, nextPoll: restart }
        }
        orgs = [login]
      } else {
        const me = await get<GithubUser>(context, '/user')
        if (isNonEmptyString(me?.login)) changes.push(upsert(userRecord(me)))
        const memberships = list<{ login?: string }>(
          await get(context, '/user/orgs', { per_page: PAGE_SIZE }),
        )
        orgs = memberships.map(org => org.login).filter(isNonEmptyString)
        return orgs.length === 0
          ? { changes, done: true, nextPoll: restart }
          : { changes, cursor: JSON.stringify({ v: 1, orgs, i: 0, page: 1 }), done: false }
      }
      const org = orgs[index]
      if (org === undefined) return { changes, done: true, nextPoll: restart }
      let members: GithubUser[] = []
      try {
        members = list<GithubUser>(
          await get(context, `/orgs/${encodeURIComponent(org)}/members`, {
            per_page: PAGE_SIZE,
            page,
          }),
        )
      } catch (error) {
        if (!absent(error) && !(isBiscuitError(error, 'UPSTREAM') && error.status === 403))
          throw error
      }
      for (const member of members) {
        if (isNonEmptyString(member?.login)) changes.push(upsert(userRecord(member)))
      }
      const next =
        members.length === PAGE_SIZE ? { i: index, page: page + 1 } : { i: index + 1, page: 1 }
      return next.i >= orgs.length
        ? { changes, done: true, nextPoll: restart }
        : { changes, cursor: JSON.stringify({ v: 1, orgs, ...next }), done: false }
    },
  }

  return [repos, issues, comments, reviews, users]
}
