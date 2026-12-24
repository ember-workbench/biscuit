import { isBoolean, isNumber, isString } from '@sindresorhus/is'
import { BiscuitError, defineAction, type Action, type JsonSchema } from '@biscuit-ts/core'
import { derive, LIST_KINDS } from './derive.js'
import { knownKeys, prLinks } from './kiln/links.js'
import type { ListKind } from './kiln/queries.js'
import { graphqlCall, loadFrame, loadHead, loadLinks, MAX_PAGES_LIMIT, splitRepo } from './load.js'
import { kilnUrl, stackView, withGapLabel } from './mapping.js'

export interface KilnActionOptions {
  /** The address of a GitHub Enterprise Server. Default: github.com. */
  readonly baseUrl?: string
  /** The address of the Kiln PWA, for the `kilnUrl` of each pull request. */
  readonly appUrl?: string
}

const repoProperty = {
  type: 'string',
  pattern: '^[^/\\s]+/[^/\\s]+$',
  description: 'The repository, as owner/name. Example: ember-workbench/ember-lattice.',
}
const numberProperty = {
  type: 'integer',
  minimum: 1,
  description: 'The number of the pull request.',
}
const linksProperty = {
  type: 'boolean',
  description:
    'Also read links.json of each repo. Each pull request then has `links` (its issue and ' +
    'its plan items), and each stack has `planLines`. Default false.',
}

function pullInput(extra: Record<string, unknown> = {}): JsonSchema {
  return {
    type: 'object',
    required: ['repo', 'number'],
    additionalProperties: false,
    properties: { repo: repoProperty, number: numberProperty, ...extra },
  }
}

function pullOf(input: { repo?: unknown; number?: unknown }): { repo: string; number: number } {
  if (!isString(input?.repo)) throw new BiscuitError('INVALID_INPUT', '"repo" must be owner/name.')
  splitRepo(input.repo)
  if (!isNumber(input.number) || !Number.isInteger(input.number) || input.number < 1) {
    throw new BiscuitError('INVALID_INPUT', '"number" must be the number of a pull request.')
  }
  return { repo: input.repo, number: input.number }
}

const NO_WRITES = 'This action only reads. Kiln has no write that a connector can call.'

/** The `appUrl` option, when the caller gives it. */
function appOf({ appUrl }: KilnActionOptions): { appUrl?: string } {
  return appUrl === undefined ? {} : { appUrl }
}

function listInput(): JsonSchema {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      list: {
        type: 'string',
        enum: [...LIST_KINDS],
        description:
          '`created`: the pull requests that you made (default). `review-requests`: the ' +
          'ones that ask for your review.',
      },
      links: linksProperty,
      singles: {
        type: 'boolean',
        description: 'Also give the pull requests that are in no stack. Default true.',
      },
      maxPages: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_PAGES_LIMIT,
        description: 'The pages of 50 pull requests to read. Default 4. `more` tells the rest.',
      },
    },
  }
}

const stacksList = (options: KilnActionOptions) =>
  defineAction<{
    list?: ListKind
    links?: boolean
    singles?: boolean
    maxPages?: number
  }>({
    name: 'kiln.stacks.list',
    connector: 'kiln',
    title: 'List your stacks of pull requests',
    description:
      'Lists the open pull requests of the connected GitHub user as Kiln groups them: a ' +
      'GitHub stack, a chain or a tree of branches, or a single pull request. Each pull ' +
      'request has its review decision, its checks, its merge state, the commits it is ' +
      'behind its base (a restack need) and the words of its four Kiln signals. Each stack ' +
      'has its merge line: the highest pull request that can merge with each one below it. ' +
      `\`list\` picks your own pull requests (\`created\`) or the ones that ask for your review. ${NO_WRITES}`,
    risk: 'read',
    identities: ['user'],
    generated: false,
    operation: 'stacks.list',
    input: listInput(),
    async run(context, input) {
      const list = input?.list ?? 'created'
      const derived = await derive(graphqlCall(context, options.baseUrl), {
        lists: [list],
        withLinks: input?.links === true,
        ...(input?.maxPages === undefined ? {} : { maxPages: input.maxPages }),
        ...appOf(options),
      })
      const loaded = derived.lists[0]!
      const singles = isBoolean(input?.singles) ? input.singles : true
      return {
        login: loaded.login,
        list,
        stacks: derived.stacks.filter(stack => singles || stack.kind !== 'single'),
        notice: loaded.notice,
        unreadable: loaded.unreadable,
        more: loaded.more,
        rateLimit: loaded.rateLimit,
      }
    },
  })

const stacksGet = (options: KilnActionOptions) =>
  defineAction<{ repo: string; number: number; links?: boolean }>({
    name: 'kiln.stacks.get',
    connector: 'kiln',
    title: 'Get the stack of a pull request',
    description:
      'Gives the stack that holds one open pull request, with each pull request of the ' +
      'stack, top first, and the merge line. It looks in your own pull requests, then in ' +
      'the ones that ask for your review. A pull request of neither list gives NOT_FOUND: ' +
      `use kiln.pullRequests.get, whose \`rail\` has the entries of its GitHub stack. ${NO_WRITES}`,
    risk: 'read',
    identities: ['user'],
    generated: false,
    operation: 'stacks.get',
    input: pullInput({ links: linksProperty }),
    async run(context, input) {
      const { repo, number } = pullOf(input)
      const graphql = graphqlCall(context, options.baseUrl)
      for (const list of LIST_KINDS) {
        const derived = await derive(graphql, {
          lists: [list],
          withLinks: false,
          maxPages: MAX_PAGES_LIMIT,
          ...appOf(options),
        })
        const found = derived.stacks.find(
          stack =>
            stack.repo.toLowerCase() === repo.toLowerCase() &&
            stack.pullRequests.some(pr => pr.number === number),
        )
        if (!found) continue
        if (input.links !== true) return { stack: found, list }
        // Read the links only for the stack that was found.
        const group = derived.lists[0]!.groups.find(
          item => item.repo === found.repo && item.key === found.key,
        )!
        const links = await loadLinks(graphql, [found.repo])
        const stack = stackView(group, {
          list,
          ...appOf(options),
          links: { repos: links, keys: knownKeys(links.values()) },
        })
        return { stack, list }
      }
      throw new BiscuitError(
        'NOT_FOUND',
        `No open pull request ${repo}#${number} is in the lists of this account.`,
      )
    },
  })

const pullRequestsGet = (options: KilnActionOptions) =>
  defineAction<{ repo: string; number: number }>({
    name: 'kiln.pullRequests.get',
    connector: 'kiln',
    title: 'Get the Kiln frame of a pull request',
    description:
      'Reads one pull request as the Kiln page shows it: the header with the four signals, ' +
      'its place in a GitHub stack (`rail`, `positionText`), the last 100 commits, the latest ' +
      'review of each reviewer, the checks of the head commit, the review threads with their ' +
      'comments, and the changed files with line counts. It gives no patch: use ' +
      `github.pulls.listFiles for the diff. ${NO_WRITES}`,
    risk: 'read',
    generated: false,
    operation: 'pullRequests.frame',
    input: pullInput(),
    async run(context, input) {
      const { repo, number } = pullOf(input)
      const { frame, rateLimit } = await loadFrame(
        graphqlCall(context, options.baseUrl),
        repo,
        number,
      )
      return {
        ...frame,
        kilnUrl: kilnUrl(frame.pr.repo, frame.pr.number, options.appUrl),
        rateLimit,
      }
    },
  })

const linksGet = (options: KilnActionOptions) =>
  defineAction<{ repo: string }>({
    name: 'kiln.links.get',
    connector: 'kiln',
    title: 'Get links.json of a repository',
    description:
      'Reads links.json (version 1) of the knowledge base of a repository, from its default ' +
      'branch: the tracker, the plan items of each issue ID, the items (title, issue URL, ' +
      'requirements, decisions, ADRs, blockers) and the pages. `state` is `ok`, `none` (the ' +
      `repo has no links.json) or \`error\` with a message. ${NO_WRITES}`,
    risk: 'read',
    generated: false,
    operation: 'links.read',
    input: {
      type: 'object',
      required: ['repo'],
      additionalProperties: false,
      properties: { repo: repoProperty },
    },
    async run(context, input) {
      if (!isString(input?.repo)) {
        throw new BiscuitError('INVALID_INPUT', '"repo" must be owner/name.')
      }
      splitRepo(input.repo)
      const links = await loadLinks(graphqlCall(context, options.baseUrl), [input.repo])
      const repo = links.get(input.repo) ?? { state: 'none' as const }
      if (repo.state !== 'ok') return { repo: input.repo, ...repo }
      const { docs } = repo
      return {
        repo: input.repo,
        state: 'ok',
        folder: docs.folder,
        version: docs.links.version,
        tracker: docs.links.tracker,
        issues: docs.links.issues,
        items: docs.links.items,
        pages: docs.links.pages,
        published: docs.published,
        pagesUrl: docs.pagesUrl,
      }
    },
  })

const linksForPullRequest = (options: KilnActionOptions) =>
  defineAction<{ repo: string; number: number }>({
    name: 'kiln.links.forPullRequest',
    connector: 'kiln',
    title: 'Get the plan items of a pull request',
    description:
      'Finds the issue of a pull request with the rules of Kiln: an issue ID in the branch ' +
      'name, else in the title, else after a word such as "Fixes" in the description. Then ' +
      'it gives the plan items, the ADRs and the project that links.json of the repo has for ' +
      'that issue. `gap` says what is missing: `no-issue`, `not-in-plan` or ' +
      `\`no-knowledge-base\`. ${NO_WRITES}`,
    risk: 'read',
    generated: false,
    operation: 'links.forPullRequest',
    input: pullInput(),
    async run(context, input) {
      const { repo, number } = pullOf(input)
      const graphql = graphqlCall(context, options.baseUrl)
      const head = await loadHead(graphql, repo, number)
      const links = await loadLinks(graphql, [head.repo])
      const state = links.get(head.repo)
      const found = prLinks(head, state, knownKeys(links.values()))
      return {
        pullRequest: {
          repo: head.repo,
          number: head.number,
          title: head.title,
          url: head.url,
          kilnUrl: kilnUrl(head.repo, head.number, options.appUrl),
        },
        // Null when the read of links.json failed. `error` has the reason.
        links: found && withGapLabel(found),
        ...(state?.state === 'error' ? { error: state.message } : {}),
      }
    },
  })

/** The five actions of the connector. Each one has the risk `read`. */
export function kilnActions(options: KilnActionOptions = {}): readonly Action[] {
  const actions = [stacksList, stacksGet, pullRequestsGet, linksGet, linksForPullRequest]
  return actions.map(action => action(options) as Action)
}
