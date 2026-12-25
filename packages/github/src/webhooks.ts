import { createHmac, timingSafeEqual } from 'node:crypto'
import { isArray, isNonEmptyString, isNumber, isPlainObject, isString } from '@sindresorhus/is'
import {
  BiscuitError,
  type Change,
  type MirrorRecord,
  type RecordRef,
  type WebhookRequest,
  type WebhookSpec,
} from '@biscuit-ts/core'
import {
  commentRef,
  issueCommentRecord,
  issueRecord,
  issueRef,
  pullRecord,
  repoRecord,
  repoRef,
  reviewCommentRecord,
  reviewRecord,
  userRecord,
  type GithubComment,
  type GithubIssue,
  type GithubPull,
  type GithubRepo,
  type GithubReview,
  type GithubUser,
} from './mapping.js'

type Dict = Readonly<Record<string, unknown>>

/** The events that change the mirror. Subscribe the app to these. */
export const WEBHOOK_EVENTS = [
  'issues',
  'issue_comment',
  'pull_request',
  'pull_request_review',
  'pull_request_review_comment',
  'repository',
  'installation',
  'installation_repositories',
  'member',
] as const

function header(request: WebhookRequest, name: string): string | undefined {
  const direct = request.headers[name]
  if (isString(direct)) return direct
  for (const [key, value] of Object.entries(request.headers)) {
    if (key.toLowerCase() === name) return value
  }
  return undefined
}

function payloadOf(request: WebhookRequest): Dict | undefined {
  try {
    const value: unknown = JSON.parse(request.rawBody)
    return isPlainObject(value) ? value : undefined
  } catch {
    return undefined
  }
}

function dict(value: unknown): Dict | undefined {
  return isPlainObject(value) ? value : undefined
}

/** `sha256=<hex>`: the HMAC-SHA256 of the raw body with the webhook secret. */
export function githubSignature(secret: string, rawBody: string): string {
  return `sha256=${createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex')}`
}

/** The full name of the repository of an event. */
function repoName(payload: Dict): string | undefined {
  const name = dict(payload['repository'])?.['full_name']
  return isNonEmptyString(name) ? name : undefined
}

function listed(value: unknown): GithubRepo[] {
  const items: unknown[] = isArray(value) ? value : []
  return items.filter(
    (item): item is GithubRepo => isPlainObject(item) && isNonEmptyString(item['full_name']),
  )
}

interface Delivery {
  readonly payload: Dict
  readonly action: unknown
  /** The full name of the repository, when the event has one. */
  readonly repo: string | undefined
}

const upsert = (record: MirrorRecord): Change => ({ op: 'upsert', record })
const remove = (ref: RecordRef): Change => ({ op: 'delete', ref })
const refetch = (ref: RecordRef): Change => ({ op: 'refetch', ref })

/** The number of the pull request of an event, for the parent of a review or a comment. */
function pullParent(payload: Dict, repo: string): { repo: string; number?: number } {
  const number = dict(payload['pull_request'])?.['number']
  return isNumber(number) ? { repo, number } : { repo }
}

function issueChanges({ payload, action, repo }: Delivery): Change[] {
  const issue = dict(payload['issue']) as GithubIssue | undefined
  if (!issue || !repo || !isNumber(issue.number)) return []
  const ref = issueRef(repo, issue.number)
  if (action === 'deleted') return [remove(ref)]
  if (action !== 'transferred') return [upsert(issueRecord(issue, repo))]
  // The issue left this repository. The new one is in `changes`, when GitHub sends it.
  const changes = dict(payload['changes'])
  const moved = dict(changes?.['new_issue']) as GithubIssue | undefined
  const target = dict(changes?.['new_repository'])?.['full_name']
  return moved && isNonEmptyString(target)
    ? [remove(ref), upsert(issueRecord(moved, target))]
    : [remove(ref)]
}

/** The comment of an event, when the event names it and its repository. */
function commentOf({ payload }: Delivery, key: string): GithubComment | undefined {
  const comment = dict(payload[key]) as GithubComment | undefined
  return comment && isNumber(comment.id) ? comment : undefined
}

function issueCommentChanges(delivery: Delivery): Change[] {
  const { payload, action, repo } = delivery
  const comment = commentOf(delivery, 'comment')
  if (!comment || !repo) return []
  if (action === 'deleted') return [remove(commentRef('issue_comment', repo, comment.id))]
  const issue = dict(payload['issue']) as GithubIssue | undefined
  const parent = isNumber(issue?.number)
    ? { repo, number: issue.number, pull: isPlainObject(issue.pull_request) }
    : { repo }
  return [upsert(issueCommentRecord(comment, parent))]
}

function pullChanges({ payload, repo }: Delivery): Change[] {
  const pull = dict(payload['pull_request']) as GithubPull | undefined
  if (!pull || !repo || !isNumber(pull.number)) return []
  return [upsert(pullRecord(pull, repo))]
}

function reviewChanges(delivery: Delivery): Change[] {
  const { payload, repo } = delivery
  const review: GithubReview | undefined = commentOf(delivery, 'review')
  return review && repo ? [upsert(reviewRecord(review, pullParent(payload, repo)))] : []
}

function reviewCommentChanges(delivery: Delivery): Change[] {
  const { payload, action, repo } = delivery
  const comment = commentOf(delivery, 'comment')
  if (!comment || !repo) return []
  if (action === 'deleted') {
    return [remove(commentRef('pull_request_review_comment', repo, comment.id))]
  }
  return [upsert(reviewCommentRecord(comment, pullParent(payload, repo)))]
}

/** The full name that a repository had before a rename or a transfer. */
function oldNameOf(payload: Dict, repo: string): string {
  const from = dict(payload['changes'])
  const oldName = dict(dict(from?.['repository'])?.['name'])?.['from']
  const oldOwner = dict(dict(from?.['owner'])?.['from'])
  const login = dict(oldOwner?.['user'])?.['login'] ?? dict(oldOwner?.['organization'])?.['login']
  const [owner, name] = repo.split('/') as [string, string]
  return `${isNonEmptyString(login) ? login : owner}/${isNonEmptyString(oldName) ? oldName : name}`
}

function repositoryChanges({ payload, action, repo }: Delivery): Change[] {
  const repository = dict(payload['repository']) as GithubRepo | undefined
  if (!repository || !repo) return []
  if (action === 'deleted') return [remove(repoRef(repo))]
  const now = upsert(repoRecord(repository))
  if (action !== 'renamed' && action !== 'transferred') return [now]
  // The old id is the old full name. The records of its issues keep their old ids
  // until the next sync writes them again.
  const before = oldNameOf(payload, repo)
  return before.toLowerCase() === repo.toLowerCase() ? [now] : [remove(repoRef(before)), now]
}

const INSTALLED: ReadonlySet<unknown> = new Set([
  'created',
  'unsuspend',
  'new_permissions_accepted',
])

function installationChanges({ payload, action }: Delivery): Change[] {
  const repos = listed(payload['repositories']).map(item => repoRef(item.full_name))
  // The list has only the name of each repository. `refetch` reads the whole record.
  if (INSTALLED.has(action)) return repos.map(refetch)
  return action === 'deleted' ? repos.map(remove) : []
}

function installedRepoChanges({ payload }: Delivery): Change[] {
  const refs = (key: string): RecordRef[] =>
    listed(payload[key]).map(item => repoRef(item.full_name))
  return [...refs('repositories_added').map(refetch), ...refs('repositories_removed').map(remove)]
}

function memberChanges({ payload, action }: Delivery): Change[] {
  const member = dict(payload['member']) as GithubUser | undefined
  // `removed` takes away access to one repository. The person can still be in others.
  if (!member || !isNonEmptyString(member.login) || action === 'removed') return []
  return [upsert(userRecord(member))]
}

type WebhookEvent = (typeof WEBHOOK_EVENTS)[number]

/** A `Map`, so an event with a name like `constructor` finds nothing. */
const HANDLERS: ReadonlyMap<string, (delivery: Delivery) => Change[]> = new Map(
  Object.entries({
    issues: issueChanges,
    issue_comment: issueCommentChanges,
    pull_request: pullChanges,
    pull_request_review: reviewChanges,
    pull_request_review_comment: reviewCommentChanges,
    repository: repositoryChanges,
    installation: installationChanges,
    installation_repositories: installedRepoChanges,
    member: memberChanges,
  } satisfies Record<WebhookEvent, (delivery: Delivery) => Change[]>),
)

function changesOf(event: string, payload: Dict): Change[] {
  const delivery = { payload, action: payload['action'], repo: repoName(payload) }
  return HANDLERS.get(event)?.(delivery) ?? []
}

/** The login of the owner of the repository of an event, or of its organization. */
function ownerOf(payload: Dict): string | undefined {
  const owner = dict(dict(payload['repository'])?.['owner'])?.['login']
  if (isNonEmptyString(owner)) return owner
  const organization = dict(payload['organization'])?.['login']
  return isNonEmptyString(organization) ? organization : undefined
}

/**
 * The webhooks of a GitHub App or of a repository.
 * - `verify`: `X-Hub-Signature-256` over the raw body, with the secret `webhookSecret`.
 *   GitHub signs no time, so there is no stale check: `deliveryId` drops a replay.
 * - `deliveryId`: `X-GitHub-Delivery`.
 * - `account`: the installation id. With no installation: the login of the repository owner.
 */
export const githubWebhooks: WebhookSpec = {
  async verify(request, context) {
    const given = header(request, 'x-hub-signature-256')
    if (!isNonEmptyString(given)) {
      throw new BiscuitError('WEBHOOK_SIGNATURE', 'The X-Hub-Signature-256 header is missing.')
    }
    const expected = Buffer.from(
      githubSignature(await context.secret('webhookSecret'), request.rawBody),
    )
    const actual = Buffer.from(given.trim())
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      throw new BiscuitError('WEBHOOK_SIGNATURE', 'The GitHub signature does not match.')
    }
  },
  deliveryId(request) {
    const id = header(request, 'x-github-delivery')
    return isNonEmptyString(id) ? id : undefined
  },
  account(request) {
    const payload = payloadOf(request)
    if (!payload) return undefined
    const installation = dict(payload['installation'])?.['id']
    if (isNumber(installation) || isNonEmptyString(installation)) return String(installation)
    return ownerOf(payload)
  },
  async changes(request) {
    const payload = payloadOf(request)
    const event = header(request, 'x-github-event')
    if (!payload || !isNonEmptyString(event)) return []
    return changesOf(event, payload)
  },
}
