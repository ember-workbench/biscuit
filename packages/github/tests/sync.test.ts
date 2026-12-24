import { isBiscuitError, type Change } from '@biscuit-ts/core'
import { harness, reply, type FakeService } from '@biscuit-ts/test-support'
import { describe, expect, it } from 'vitest'
import { DEFAULT_BACKFILL_DAYS, DEFAULT_POLL_SECONDS, githubConnector } from '../src/base.js'
import { body, copies, installConnection, paged, smallGithub, userConnection } from './helpers.js'

const now = () => new Date('2026-12-11T00:00:00Z')
const connector = githubConnector({ actions: [], now })
const ISSUES = '/repos/{owner}/{repo}/issues'
const PULLS = '/repos/{owner}/{repo}/pulls'

const start = (
  options: {
    routes?: (service: FakeService) => void
    settings?: Record<string, number>
    user?: boolean
  } = {},
) =>
  harness(connector, {
    connection: options.user ? userConnection : installConnection,
    // 0: no limit. The examples of the schema are from 2011.
    settings: options.settings ?? { backfillDays: 0 },
    routes(service) {
      smallGithub(service, { install: !options.user })
      options.routes?.(service)
    },
    now,
  })

const ids = (changes: readonly Change[]): string[] =>
  changes.map(change =>
    change.op === 'upsert'
      ? `${change.record.type} ${change.record.id}`
      : `${change.op} ${change.ref.id}`,
  )

describe('sync: resources', () => {
  it('has five resources, and each type is a type of the connector', () => {
    expect(connector.sync?.map(resource => resource.name)).toEqual([
      'repos',
      'issues',
      'comments',
      'reviews',
      'users',
    ])
    const types = new Set(connector.types.map(type => type.name))
    for (const resource of connector.sync ?? [])
      for (const type of resource.types) expect(types.has(type)).toBe(true)
    expect(DEFAULT_BACKFILL_DAYS).toBe(90)
  })

  it('polls each per-repo resource one time in an hour by default, and takes other values', () => {
    const seconds = (made: typeof connector) =>
      Object.fromEntries((made.sync ?? []).map(resource => [resource.name, resource.pollSeconds]))
    expect(seconds(connector)).toEqual({
      repos: 3600,
      issues: 3600,
      comments: 3600,
      reviews: 3600,
      users: 86_400,
    })
    expect(DEFAULT_POLL_SECONDS.issues).toBe(3600)
    const fast = githubConnector({ actions: [], pollSeconds: { issues: 300, comments: 600 } })
    expect(seconds(fast)).toMatchObject({ issues: 300, comments: 600, reviews: 3600 })
  })
})

describe('sync: repos', () => {
  it('lists the repositories of an install', async () => {
    const h = await start()
    const run = await h.sync('repos')
    expect(ids(run.changes)).toEqual(['repo octocat/hello-world', 'repo octocat/spoon-knife'])
    expect(run.pages.at(-1)).toMatchObject({ done: true, nextPoll: '{"v":1}' })
    expect(
      h.service.requestsTo('GET', '/installation/repositories')[0]?.query.get('per_page'),
    ).toBe('100')
    h.verify()
  })

  it('lists the repositories of a user, page after page', async () => {
    const repo = body('api/repos.get')
    const many = copies(repo, 101, index => ({ name: `r${index}`, full_name: `octocat/r${index}` }))
    const h = await start({
      user: true,
      routes: service => service.on('GET', '/user/repos', paged(many)),
    })
    const run = await h.sync('repos')
    expect(run.pages.map(page => page.changes.length)).toEqual([100, 1])
    expect(run.cursors[0]).toBe('{"v":1,"page":2}')
    // The poll after `done` starts at page 1 again.
    const again = await h.sync('repos', { cursor: run.pages.at(-1)?.nextPoll })
    expect(again.records).toHaveLength(101)
  })
})

describe('sync: issues and pull requests', () => {
  it('backfills each repository: issues, then the pull requests that the issue list shows', async () => {
    const h = await start()
    const run = await h.sync('issues')
    expect(run.done).toBe(true)
    expect(ids(run.changes)).toEqual([
      'issue octocat/hello-world#1',
      'pull_request octocat/hello-world#1347',
    ])
    const [first] = h.service.requestsTo('GET', ISSUES)
    expect(Object.fromEntries(first!.query)).toEqual({
      state: 'all',
      sort: 'updated',
      direction: 'asc',
      per_page: '100',
      page: '1',
    })
    // Spoon-Knife has no pull request in its issue list, so its pulls are not read.
    expect(h.service.requestsTo('GET', PULLS).map(request => request.params['repo'])).toEqual([
      'Hello-World',
    ])
    expect(Object.fromEntries(h.service.requestsTo('GET', PULLS)[0]!.query)).toMatchObject({
      state: 'all',
      sort: 'updated',
      direction: 'desc',
    })
    // The mirror has the shared records, with the repository as the scope.
    const pull = await h.store.getRecord('tenant-1', {
      connector: 'github',
      type: 'pull_request',
      id: 'octocat/hello-world#1347',
    })
    expect(pull).toMatchObject({
      scope: 'octocat/Hello-World',
      shared: { type: 'work-item', kind: 'pull-request' },
    })
    h.verify()
  })

  it('limits the backfill to backfillDays (default 90)', async () => {
    const h = await start({ settings: {} })
    const run = await h.sync('issues')
    expect(h.service.requestsTo('GET', ISSUES)[0]?.query.get('since')).toBe(
      '2026-09-12T00:00:00.000Z',
    )
    // The pulls API has no `since`: the pull request of 2011 is older than the limit.
    expect(ids(run.changes)).toEqual(['issue octocat/hello-world#1'])
    const short = await start({ settings: { backfillDays: 7 } })
    await short.sync('issues')
    expect(short.service.requestsTo('GET', ISSUES)[0]?.query.get('since')).toBe(
      '2026-12-04T00:00:00.000Z',
    )
  })

  it('goes on from a stored cursor, at the same request', async () => {
    const h = await start()
    const part = await h.sync('issues', { maxPages: 1 })
    expect(part.done).toBe(false)
    expect(ids(part.changes)).toEqual(['issue octocat/hello-world#1'])
    expect(JSON.parse(part.cursors[0]!)).toMatchObject({
      names: ['octocat/Hello-World', 'octocat/Spoon-Knife'],
      i: 0,
      phase: 1,
      page: 1,
      flag: true,
    })

    const rest = await start()
    const run = await rest.sync('issues', { cursor: part.cursors[0] })
    expect(run.done).toBe(true)
    expect(ids(run.changes)).toEqual(['pull_request octocat/hello-world#1347'])
    // The list of repositories is in the cursor, so it is not read again.
    expect(rest.service.requestsTo('GET', '/installation/repositories')).toHaveLength(0)
    expect(rest.service.requestsTo('GET', ISSUES).map(request => request.params['repo'])).toEqual([
      'Spoon-Knife',
    ])
  })

  it('polls from the start time of the last pass, less one minute', async () => {
    const h = await start()
    const backfill = await h.sync('issues')
    const nextPoll = backfill.pages.at(-1)?.nextPoll
    expect(nextPoll).toBe('{"v":1,"since":"2026-12-10T23:59:00.000Z"}')
    h.service.reset()
    h.service.on('GET', ISSUES, [])
    const poll = await h.sync('issues', { cursor: nextPoll })
    expect(poll).toMatchObject({ done: true, changes: [] })
    const requests = h.service.requestsTo('GET', ISSUES)
    expect(requests).toHaveLength(2)
    expect(requests[0]?.query.get('since')).toBe('2026-12-10T23:59:00.000Z')
    // No issue changed, so no pull request list is read: one request for each repository.
    expect(h.service.requestsTo('GET', PULLS)).toHaveLength(0)
  })

  it('reads each page of a long list', async () => {
    const [example] = body<Record<string, unknown>[]>('api/issues.list')
    const { pull_request: _pull, ...plain } = example!
    const many = copies(plain, 150, index => ({ number: index + 1 }))
    const h = await start({
      routes: service =>
        service.on('GET', ISSUES, request =>
          request.params['repo'] === 'Hello-World' ? paged(many)(request) : [],
        ),
    })
    const run = await h.sync('issues')
    expect(run.records).toHaveLength(150)
    expect(
      h.service
        .requestsTo('GET', ISSUES)
        .map(request => `${request.params['repo']} ${request.query.get('page')}`),
    ).toEqual(['Hello-World 1', 'Hello-World 2', 'Spoon-Knife 1'])
  })

  it('stops the list of pull requests at the first one that is older than the start', async () => {
    const [simple] = body<Record<string, unknown>[]>('api/pulls.list')
    const pulls = copies(simple!, 100, index => ({
      number: 500 - index,
      updated_at: index < 3 ? '2026-12-01T00:00:00Z' : '2020-01-01T00:00:00Z',
    }))
    const h = await start({
      settings: {},
      routes: service => service.on('GET', PULLS, paged(pulls)),
    })
    // The issue list shows a pull request, so the pulls are read.
    const run = await h.sync('issues')
    expect(ids(run.changes).filter(id => id.startsWith('pull_request'))).toEqual([
      'pull_request octocat/hello-world#500',
      'pull_request octocat/hello-world#499',
      'pull_request octocat/hello-world#498',
    ])
    expect(h.service.requestsTo('GET', PULLS)).toHaveLength(1)
  })

  it('skips a repository that is gone (404)', async () => {
    const h = await start({
      routes: service =>
        service.on('GET', ISSUES, request =>
          request.params['repo'] === 'Hello-World'
            ? reply({ message: 'Not Found' }, { status: 404 })
            : [],
        ),
    })
    const run = await h.sync('issues')
    expect(run).toMatchObject({ done: true, changes: [] })
    expect(h.service.requestsTo('GET', ISSUES)).toHaveLength(2)
  })

  it('reads one issue and one pull request again', async () => {
    const h = await start()
    await h.biscuit.apply(h.connection, [
      { op: 'refetch', ref: { connector: 'github', type: 'issue', id: 'octocat/hello-world#1' } },
      {
        op: 'refetch',
        ref: { connector: 'github', type: 'pull_request', id: 'octocat/hello-world#1347' },
      },
    ])
    expect(
      await h.store.getRecord('tenant-1', {
        connector: 'github',
        type: 'issue',
        id: 'octocat/hello-world#1',
      }),
    ).toBeDefined()
    const pull = await h.store.getRecord('tenant-1', {
      connector: 'github',
      type: 'pull_request',
      id: 'octocat/hello-world#1347',
    })
    // The single pull request has the fields that only the pulls API gives.
    expect(pull?.data).toMatchObject({ merged: false, mergeable: true, head: { ref: 'new-topic' } })
  })
})

describe('sync: rate limits', () => {
  const limited = (headers: Record<string, string>, status = 403) =>
    start({
      routes: service =>
        service.on('GET', ISSUES, () =>
          reply({ message: 'API rate limit exceeded' }, { status, headers }),
        ),
    })

  it('turns the 403 of a used-up primary limit into RATE_LIMITED, with the reset time', async () => {
    const h = await limited({
      'x-ratelimit-limit': '5000',
      'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': '1796950800',
    })
    const error = await h.sync('issues').catch((caught: unknown) => caught)
    expect(isBiscuitError(error, 'RATE_LIMITED')).toBe(true)
    expect(error).toMatchObject({
      status: 403,
      details: { rateLimit: { remaining: 0, resetAt: '2026-12-11T01:00:00.000Z' } },
    })
    // One request: the reset is an hour away, so the client does not wait for it.
    expect(h.service.requestsTo('GET', ISSUES)).toHaveLength(1)
  })

  it('waits for a short Retry-After on a 403 and tries again', async () => {
    const h = await start()
    h.service.fail({
      status: 403,
      times: 2,
      path: ISSUES,
      headers: { 'retry-after': '1' },
      body: { message: 'You have exceeded a secondary rate limit.' },
    })
    const run = await h.sync('issues')
    expect(run.done).toBe(true)
    expect(h.service.requestsTo('GET', ISSUES).length).toBe(4)
  })

  it('turns the 403 of a secondary limit (Retry-After) into RATE_LIMITED', async () => {
    const h = await limited({ 'retry-after': '60', 'x-ratelimit-remaining': '4000' })
    const error = await h.sync('issues').catch((caught: unknown) => caught)
    expect(isBiscuitError(error, 'RATE_LIMITED')).toBe(true)
    expect(error).toMatchObject({
      details: { rateLimit: { remaining: 0, resetAt: '2026-12-11T00:01:00.000Z' } },
    })
  })

  it('keeps a 403 that is no rate limit as it is', async () => {
    const h = await limited({ 'x-ratelimit-remaining': '4000' })
    const error = await h.sync('issues').catch((caught: unknown) => caught)
    expect(isBiscuitError(error, 'UPSTREAM')).toBe(true)
  })

  it('waits for Retry-After on a 429 and tries again', async () => {
    const h = await start()
    h.service.rateLimited({ retryAfter: 0, times: 2, path: ISSUES })
    const run = await h.sync('issues')
    expect(run.done).toBe(true)
    expect(h.service.requestsTo('GET', ISSUES).length).toBe(4)
  })
})

describe('sync: comments, reviews and users', () => {
  it('reads issue comments and review comments with since', async () => {
    const h = await start({ settings: { backfillDays: 30 } })
    await h.sync('comments')
    const [comments] = h.service.requestsTo('GET', '/repos/{owner}/{repo}/issues/comments')
    expect(Object.fromEntries(comments!.query)).toEqual({
      sort: 'updated',
      direction: 'asc',
      since: '2026-11-11T00:00:00.000Z',
      per_page: '100',
      page: '1',
    })
    expect(
      h.service.requestsTo('GET', '/repos/{owner}/{repo}/pulls/comments')[0]?.query.get('since'),
    ).toBe('2026-11-11T00:00:00.000Z')
  })

  it('maps the comments to messages', async () => {
    const h = await start()
    const run = await h.sync('comments')
    expect(ids(run.changes)).toEqual([
      'issue_comment octocat/hello-world#issuecomment-1',
      'pull_request_review_comment octocat/hello-world#discussion_r10',
    ])
    expect(run.pages.at(-1)?.nextPoll).toBe('{"v":1,"since":"2026-12-10T23:59:00.000Z"}')
    h.verify()
  })

  it('reads the reviews of each pull request that changed', async () => {
    const h = await start()
    const run = await h.sync('reviews')
    expect(ids(run.changes)).toEqual([
      'pull_request_review octocat/hello-world#1347-pullrequestreview-80',
    ])
    expect(run.records[0]?.shared).toMatchObject({
      thread: { type: 'pull_request', id: 'octocat/hello-world#1347' },
    })
    expect(h.service.requestsTo('GET', PULLS)[0]?.query.get('per_page')).toBe('20')
    expect(
      h.service
        .requestsTo('GET', '/repos/{owner}/{repo}/pulls/{number}/reviews')
        .map(request => request.params['number']),
    ).toEqual(['1347'])
    // `fetch` reads the number of the pull request from the id.
    await h.biscuit.apply(h.connection, [
      {
        op: 'refetch',
        ref: {
          connector: 'github',
          type: 'pull_request_review',
          id: 'octocat/hello-world#1347-pullrequestreview-80',
        },
      },
    ])
    expect(
      h.service.requestsTo('GET', '/repos/{owner}/{repo}/pulls/{number}/reviews/{id}')[0]?.params,
    ).toMatchObject({ number: '1347', id: '80' })
  })

  it('reads the members of the organization of an install', async () => {
    const h = await start()
    const run = await h.sync('users')
    expect(run.pages.map(page => page.changes.length)).toEqual([100, 1])
    expect(
      h.service
        .requestsTo('GET', '/orgs/{org}/members')
        .map(request => `${request.params['org']} ${request.query.get('page')}`),
    ).toEqual(['github 1', 'github 2'])
    expect(run.records[1]?.shared).toMatchObject({ type: 'person', handle: 'member-1' })
  })

  it('reads the user and the members of each organization of a user connection', async () => {
    const h = await start({ user: true })
    const run = await h.sync('users')
    expect(run.done).toBe(true)
    expect(run.records[0]).toMatchObject({ id: 'octocat', shared: { email: 'octocat@github.com' } })
    expect(run.records).toHaveLength(102)
    expect(run.cursors[0]).toBe('{"v":1,"orgs":["github"],"i":0,"page":1}')
  })

  it('refuses a cursor that is not its own', async () => {
    const h = await start()
    const error = await h.sync('issues', { cursor: 'page=2' }).catch((caught: unknown) => caught)
    expect(isBiscuitError(error, 'INVALID_INPUT')).toBe(true)
  })
})
