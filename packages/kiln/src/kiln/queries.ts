// The GraphQL queries of Kiln, copied without a change.
//
// Ported from Kiln (https://github.com/ember-workbench/kiln, MIT, Copyright (c) 2026 Joe Gaudet),
// commit 2c7522b8ea9f12ee60bbe781a57e30ac74998810:
// - packages/github/src/queries/list.ts (`listSearch`, `LIST_QUERY`)
// - packages/github/src/queries/restack.ts (`restackQuery`, `readRestack`)
// - packages/github/src/queries/links.ts (`linksQuery`, `readLinks`, `CONFIG_PATH`)
// - packages/github/src/queries/pr.ts (`TIMELINE_TYPES`, `PR_QUERY`)
// The Kiln packages are private and not on npm, so this connector cannot depend on them.
// Kiln checks each query against the GitHub schema of @octokit/graphql-schema 16.0.0
// (packages/github/tests/queries.test.ts). `tests/kiln-source.test.ts` of this package compares
// each query with the Kiln source, when the clone is there.
import { isString } from '@sindresorhus/is'

/** The lists of Kiln: the pull requests that you made, and the ones that ask for your review. */
export type ListKind = 'created' | 'review-requests'

/** The search string of a list. */
export function listSearch(kind: ListKind): string {
  const base = 'is:pr is:open archived:false'
  return kind === 'created' ? `${base} author:@me` : `${base} review-requested:@me`
}

export const LIST_QUERY = /* GraphQL */ `
  query KilnList($search: String!, $first: Int!, $after: String) {
    rateLimit {
      cost
      remaining
      resetAt
    }
    viewer {
      login
    }
    search(query: $search, type: ISSUE, first: $first, after: $after) {
      issueCount
      pageInfo {
        hasNextPage
        endCursor
      }
      nodes {
        ... on PullRequest {
          id
          number
          title
          body
          url
          isDraft
          state
          updatedAt
          author {
            login
          }
          repository {
            nameWithOwner
          }
          baseRefName
          headRefName
          headRefOid
          isCrossRepository
          reviewDecision
          mergeable
          mergeStateStatus
          stack {
            number
            size
            baseRefName
          }
          stackEntry {
            position
          }
          statusCheckRollup {
            state
          }
        }
      }
    }
  }
`

/** The pull requests of one page. 50 keeps the cost of the list query low (Kiln NFR-6). */
export const PAGE_SIZE = 50

// ───────────────────────────── The restack query ─────────────────────────────

export interface RestackItem {
  /** The key of the answer, for example the node id of the pull request. */
  readonly key: string
  readonly owner: string
  readonly repo: string
  readonly base: string
  readonly head: string
}

/**
 * For each pull request, how many commits its head is behind its base. GraphQL cannot pass a
 * field of one node as an argument of another, so the query has one alias for each pull
 * request. Each name is a variable, never text of the query.
 */
export function restackQuery(items: readonly RestackItem[]): {
  query: string
  variables: Record<string, string>
} {
  const params: string[] = []
  const fields: string[] = []
  const variables: Record<string, string> = {}
  items.forEach((item, i) => {
    params.push(`$o${i}: String!, $n${i}: String!, $b${i}: String!, $h${i}: String!`)
    fields.push(
      `p${i}: repository(owner: $o${i}, name: $n${i}) { ref(qualifiedName: $b${i}) { compare(headRef: $h${i}) { behindBy } } }`,
    )
    variables[`o${i}`] = item.owner
    variables[`n${i}`] = item.repo
    variables[`b${i}`] = `refs/heads/${item.base}`
    variables[`h${i}`] = item.head
  })
  const signature = params.length === 0 ? '' : `(${params.join(', ')})`
  const query = `query KilnRestack${signature} {\n  rateLimit { cost remaining resetAt }\n  ${fields.join('\n  ')}\n}`
  return { query, variables }
}

type RestackData = Readonly<
  Record<string, { ref?: { compare?: { behindBy?: unknown } | null } | null } | null | undefined>
>

/** The commits behind for each key, or null when GitHub has no such base branch. */
export function readRestack(
  items: readonly RestackItem[],
  data: RestackData,
): Map<string, number | null> {
  return new Map(
    items.map((item, i) => {
      const behindBy = data[`p${i}`]?.ref?.compare?.behindBy
      return [item.key, Number.isFinite(behindBy) ? (behindBy as number) : null]
    }),
  )
}

// ───────────────────────────── The links query ─────────────────────────────

export interface LinksRepo {
  readonly owner: string
  readonly name: string
  /** The folder of the knowledge base: docs, or the folder that the config gives. */
  readonly folder: string
}

export const CONFIG_PATH = '.skillsaw/config.json'

const BLOB = '... on Blob { text isTruncated }'

/**
 * For each repo, the text of `.skillsaw/config.json`, `links.json` and `tree.json` on the
 * default branch. The query has no connection, so it costs 1 point.
 */
export function linksQuery(repos: readonly LinksRepo[]): {
  query: string
  variables: Record<string, string>
} {
  const params: string[] = []
  const fields: string[] = []
  const variables: Record<string, string> = {}
  repos.forEach((repo, i) => {
    params.push(
      `$o${i}: String!, $n${i}: String!, $c${i}: String!, $l${i}: String!, $t${i}: String!`,
    )
    fields.push(
      `r${i}: repository(owner: $o${i}, name: $n${i}) { config: object(expression: $c${i}) { ${BLOB} } links: object(expression: $l${i}) { ${BLOB} } tree: object(expression: $t${i}) { ${BLOB} } }`,
    )
    variables[`o${i}`] = repo.owner
    variables[`n${i}`] = repo.name
    variables[`c${i}`] = `HEAD:${CONFIG_PATH}`
    variables[`l${i}`] = `HEAD:${repo.folder}/links.json`
    variables[`t${i}`] = `HEAD:${repo.folder}/tree.json`
  })
  const signature = params.length === 0 ? '' : `(${params.join(', ')})`
  const query = `query KilnLinks${signature} {\n  rateLimit { cost remaining resetAt }\n  ${fields.join('\n  ')}\n}`
  return { query, variables }
}

/** The text of a file, or null when the file is not there or is not text. */
export type FileText = { readonly text: string; readonly truncated: boolean } | null

export interface LinksFiles {
  readonly config: FileText
  readonly links: FileText
  readonly tree: FileText
}

type Blob = { text?: unknown; isTruncated?: unknown } | null | undefined
type LinksData = Readonly<
  Record<string, { config?: Blob; links?: Blob; tree?: Blob } | null | undefined>
>

const fileText = (blob: Blob): FileText =>
  isString(blob?.text) ? { text: blob.text, truncated: blob.isTruncated === true } : null

/** The files of each repo, in the order of the repos. Null for a repo that GitHub did not give. */
export function readLinks(repos: readonly LinksRepo[], data: LinksData): (LinksFiles | null)[] {
  return repos.map((_repo, i) => {
    const repo = data[`r${i}`]
    if (!repo) return null
    return { config: fileText(repo.config), links: fileText(repo.links), tree: fileText(repo.tree) }
  })
}

// ───────────────────────────── The query of the PR frame ─────────────────────────────

/** The types of the timeline, in the order of PullRequestTimelineItemsItemType. */
export const TIMELINE_TYPES = [
  'PULL_REQUEST_COMMIT',
  'PULL_REQUEST_REVIEW',
  'BASE_REF_CHANGED_EVENT',
  'CONVERT_TO_DRAFT_EVENT',
  'HEAD_REF_FORCE_PUSHED_EVENT',
  'MERGED_EVENT',
  'READY_FOR_REVIEW_EVENT',
  'REVIEW_REQUESTED_EVENT',
  'ISSUE_COMMENT',
  'CLOSED_EVENT',
  'REOPENED_EVENT',
] as const

const PUSHED_COMMIT = /* GraphQL */ `
  oid
  abbreviatedOid
  messageHeadline
  authoredDate
  parents(first: 1) {
    nodes {
      oid
    }
  }
`

/**
 * One query for one pull request: the header, the stack, the timeline, the commits, the
 * checks, the threads and the files. It costs 2 or 3 points (Kiln NFR-6).
 */
export const PR_QUERY = /* GraphQL */ `
  query KilnPr($owner: String!, $name: String!, $number: Int!) {
    rateLimit {
      cost
      remaining
      resetAt
    }
    viewer {
      login
    }
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        id
        number
        title
        body
        bodyHTML
        url
        isDraft
        state
        createdAt
        updatedAt
        author {
          login
        }
        repository {
          nameWithOwner
        }
        baseRefName
        headRefName
        baseRefOid
        headRefOid
        isCrossRepository
        reviewDecision
        mergeable
        mergeStateStatus
        additions
        deletions
        changedFiles
        stack {
          number
          size
          baseRefName
          entries(first: 20) {
            nodes {
              position
              pullRequest {
                number
                title
                state
                isDraft
                headRefName
              }
            }
          }
        }
        stackEntry {
          position
        }
        statusCheckRollup {
          state
          contexts(first: 100) {
            nodes {
              __typename
              ... on CheckRun {
                databaseId
                name
                status
                conclusion
                detailsUrl
                startedAt
                completedAt
                checkSuite {
                  workflowRun {
                    databaseId
                    workflow {
                      name
                    }
                  }
                }
                annotations(first: 50) {
                  nodes {
                    path
                    annotationLevel
                    title
                    message
                    location {
                      start {
                        line
                      }
                      end {
                        line
                      }
                    }
                  }
                }
              }
              ... on StatusContext {
                context
                state
                description
                targetUrl
                createdAt
              }
            }
          }
        }
        labels(first: 20) {
          nodes {
            name
            color
          }
        }
        assignees(first: 10) {
          nodes {
            login
          }
        }
        latestReviews(first: 50) {
          nodes {
            author {
              login
            }
            state
            submittedAt
            commit {
              oid
            }
          }
        }
        commits(last: 100) {
          totalCount
          nodes {
            commit {
              oid
              abbreviatedOid
              messageHeadline
              committedDate
              authoredDate
              author {
                name
                user {
                  login
                }
              }
              statusCheckRollup {
                state
              }
            }
          }
        }
        timelineItems(last: 100, itemTypes: [${TIMELINE_TYPES.join(', ')}]) {
          totalCount
          nodes {
            __typename
            ... on PullRequestCommit {
              commit {
                oid
                abbreviatedOid
                messageHeadline
                committedDate
                author {
                  name
                  user {
                    login
                  }
                }
              }
            }
            ... on PullRequestReview {
              author {
                login
              }
              state
              submittedAt
              bodyHTML
            }
            ... on IssueComment {
              author {
                login
              }
              createdAt
              bodyHTML
            }
            ... on HeadRefForcePushedEvent {
              actor {
                login
              }
              createdAt
              beforeCommit {
                ${PUSHED_COMMIT}
              }
              afterCommit {
                ${PUSHED_COMMIT}
              }
            }
            ... on ReviewRequestedEvent {
              actor {
                login
              }
              createdAt
              requestedReviewer {
                ... on User {
                  login
                }
                ... on Team {
                  name
                }
              }
            }
            ... on ReadyForReviewEvent {
              actor {
                login
              }
              createdAt
            }
            ... on ConvertToDraftEvent {
              actor {
                login
              }
              createdAt
            }
            ... on ClosedEvent {
              actor {
                login
              }
              createdAt
            }
            ... on ReopenedEvent {
              actor {
                login
              }
              createdAt
            }
            ... on MergedEvent {
              actor {
                login
              }
              createdAt
              mergeRefName
              mergeCommit: commit {
                abbreviatedOid
              }
            }
            ... on BaseRefChangedEvent {
              actor {
                login
              }
              createdAt
              previousRefName
              currentRefName
            }
          }
        }
        reviewThreads(first: 100) {
          totalCount
          nodes {
            id
            path
            line
            startLine
            originalLine
            diffSide
            isResolved
            isOutdated
            subjectType
            comments(first: 20) {
              totalCount
              nodes {
                id
                author {
                  login
                }
                bodyText
                createdAt
              }
            }
          }
        }
        files(first: 100) {
          totalCount
          nodes {
            path
            additions
            deletions
            changeType
            viewerViewedState
          }
        }
      }
    }
  }
`
