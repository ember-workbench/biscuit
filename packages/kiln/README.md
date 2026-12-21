# @biscuit-ts/kiln

**Kiln has no data API today.** So this connector reads GitHub through the model of Kiln:
stacks of pull requests, and `links.json`. **It has no writes.**

[Kiln](https://github.com/ember-workbench/kiln) is a review app for stacks of GitHub pull requests.
The desktop app and the PWA call `api.github.com` directly, with the token of a GitHub user.
The only server of Kiln is an auth worker with three routes. It stores nothing. Kiln has no API
token of its own and it sends no event. A "Kiln Tracker" server and an MCP endpoint are in the
plans of Kiln. They are not built.

This connector gives an agent the same view that Kiln gives a person:

- Five read actions: your stacks, one stack, one pull request, `links.json`, the plan items of
  a pull request.
- A mirror of two types: `stack` and `link` (a plan item of `links.json`).
- Two sync resources that poll GitHub. No webhooks.
- A reference for the links to a pull request page of Kiln.

```ts
import { createBiscuit } from '@biscuit-ts/core'
import { github } from '@biscuit-ts/github'
import { kiln } from '@biscuit-ts/kiln'

const biscuit = createBiscuit({ connectors: [github, kiln], store, secrets, policy })

const { output } = await biscuit.run('kiln.stacks.list', { links: true }, caller)
```

Node 22.12 or later. ESM only. No test of this package calls GitHub.

## Contents

- [How it fits with the GitHub connector](#how-it-fits-with-the-github-connector)
- [What the host app must register](#what-the-host-app-must-register)
- [Secrets and settings](#secrets-and-settings)
- [Auth](#auth)
- [Actions](#actions)
- [What has no action](#what-has-no-action)
- [The mirror](#the-mirror)
- [Sync](#sync)
- [Start a sync from a GitHub change](#start-a-sync-from-a-github-change)
- [References](#references)
- [What comes from Kiln](#what-comes-from-kiln)
- [Limits](#limits)

## How it fits with the GitHub connector

`kiln` is a connector of its own. Its connections hold GitHub credentials.

- The base URL is the GitHub API. The rate limit reader is the one of `@biscuit-ts/github`.
- The auth specs are the ones of `@biscuit-ts/github`, by import. The account is the GitHub login.
- The connector imports `@biscuit-ts/github/base` only. It does not load the 1,288 REST actions.

**The cost.** A tenant that uses both connectors holds two connections to GitHub: one of
`github` and one of `kiln`. The person connects two times, or the host app pastes one token
into both.

**Why.** The contract ties an action to a connection of its own connector. The runtime picks a
connection with `connection.connector === action.connector`. `SyncContext` and the HTTP client
also belong to one connection. So a Kiln action cannot run on the `github` connection of the
tenant. See [Limits](#limits) for what the contract needs for that.

You do not need the GitHub connector to run the Kiln actions. You need it for the links from a
stack to its pull requests: see [The mirror](#the-mirror).

## What the host app must register

Nothing new at Kiln: Kiln has no developer program. Register an app **at GitHub**, as for the
GitHub connector. You can use the same GitHub App for both connectors.

| Field of the GitHub App | Value                                                   |
| ----------------------- | ------------------------------------------------------- |
| Callback URL            | The `redirectUri` that you pass to `connections.start`. |
| Webhook                 | None for this connector.                                |

Repository permissions: Metadata (read), Pull requests (read), Contents (read), Checks (read),
Commit statuses (read). `Contents` is for `links.json` and for the compare of two branches.

An OAuth app also works. Its default scopes are `repo`, `read:org`, `read:user`, `user:email`.

## Secrets and settings

Secrets, by name. The runtime reads them for the connector id `kiln`, not `github`:

| Secret         | Use                                               |
| -------------- | ------------------------------------------------- |
| `clientId`     | The client id of the GitHub App or the OAuth app. |
| `clientSecret` | Its client secret.                                |

Use the same values as for `github`, when one app serves both:

```ts
const secrets: SecretSource = (connector, name) =>
  till.read(`biscuit/${connector === 'kiln' ? 'github' : connector}/${name}`)
```

Settings (`createBiscuit({ settings: { kiln: { … } } })`):

| Setting         | Default       | Use                                                                     |
| --------------- | ------------- | ----------------------------------------------------------------------- |
| `lists`         | `['created']` | The lists that the mirror reads: `created`, `review-requests`.          |
| `mirrorSingles` | `false`       | Also mirror a pull request that is in no stack, as a stack of one.      |
| `repos`         | `[]`          | More repositories whose `links.json` the mirror reads, as `owner/name`. |
| `maxPages`      | `4`           | The pages of 50 pull requests that a sync reads of each list.           |
| `baseUrl`       | github.com    | The address of a GitHub Enterprise Server, for a pasted token.          |

Options of `createKiln`:

```ts
import { createKiln } from '@biscuit-ts/kiln'

export const kiln = createKiln({
  baseUrl: 'https://github.example.com', // a GitHub Enterprise Server
  appUrl: 'https://kiln.example.com/', // your own build of the Kiln PWA
  scopes: ['repo'], // for an OAuth app
})
```

## Auth

`kiln.auth` has two specs. `KILN_AUTH_INDEX` names them: `{ oauth: 0, token: 1 }`.

| Spec  | Kind   | What                                                                       |
| ----- | ------ | -------------------------------------------------------------------------- |
| OAuth | `user` | The grant of a person. A GitHub App user token is refreshed after 8 hours. |
| Token | `user` | A pasted personal access token, classic or fine-grained.                   |

There is no install spec. The lists of Kiln search with `author:@me` and `review-requested:@me`.
An installation of a GitHub App is not a person, so those searches give nothing for it.

```ts
await biscuit.connections.createWithToken('kiln', {
  caller,
  credentials: { accessToken: pastedToken },
})
```

## Actions

Each action has the risk `read`. Each one sends GraphQL queries to GitHub.

| Action                      | Input                                      | Queries                             |
| --------------------------- | ------------------------------------------ | ----------------------------------- |
| `kiln.stacks.list`          | `list?`, `links?`, `singles?`, `maxPages?` | List, restack, links (with `links`) |
| `kiln.stacks.get`           | `repo`, `number`, `links?`                 | List, restack, links (with `links`) |
| `kiln.pullRequests.get`     | `repo`, `number`                           | PR, restack                         |
| `kiln.links.get`            | `repo`                                     | Links                               |
| `kiln.links.forPullRequest` | `repo`, `number`                           | A small PR query, links             |

### `kiln.stacks.list`

The open pull requests of the connected user, in the groups of Kiln:

- `stack`: a GitHub stack. The pull requests are at their positions.
- `chain`: each pull request is on the head branch of the one below.
- `tree`: two pull requests are on the head branch of the same one.
- `single`: one pull request.

`list` is `created` (default) or `review-requests`. The output is
`{ login, list, stacks, notice, unreadable, more, rateLimit }`. Each stack has:

```ts
{
  id: 'ember-workbench/ember-lattice#stack-12',
  kind: 'stack', label: 'Stack #12', repo: 'ember-workbench/ember-lattice', base: 'main', size: 4,
  mergeLine: 224, // the highest pull request that can merge with each one below it
  rollup: { pullRequests: 4, green: 1, allGreen: false, drafts: 1, needsRestack: 1, … },
  pullRequests: [ // top first
    {
      ref: { connector: 'github', type: 'pull_request', id: 'ember-workbench/ember-lattice#231' },
      number: 231, title: '…', url: 'https://github.com/…/pull/231', kilnUrl: '…',
      head: 'virtual/pinning', base: 'virtual/measure', isDraft: true,
      reviewDecision: 'REVIEW_REQUIRED', checks: 'PENDING',
      mergeable: 'MERGEABLE', mergeStateStatus: 'DRAFT',
      behindBy: 0, // the commits that the head is behind its base; null: not known
      signals: { review: 'required', checks: 'running', restack: 'ok', state: 'draft' },
      words: ['Review required', 'Checks run', 'Up to date', 'Draft'],
      green: false, depth: 3, parent: 229,
    },
  ],
}
```

- `behindBy` above 0 means that the pull request needs a restack.
- `green` is the rule of Kiln: not a draft, approved or no review rule, checks pass or no
  checks, `behindBy` is 0, no conflict, and GitHub can merge it.
- With `links: true`, each pull request has `links` and each stack has `planLines`.
- `notice` tells when GitHub sent no stack data. The groups then come from the branches.
- `unreadable` counts the pull requests that the connector cannot read. They are left out.
- `more` is `true` when the search has more pages than `maxPages`.

### `kiln.stacks.get`

The stack of one open pull request. It looks in `created`, then in `review-requests`. A pull
request of neither list gives `NOT_FOUND`. Use `kiln.pullRequests.get` for it: `rail` has the
entries of its GitHub stack.

### `kiln.pullRequests.get`

One pull request, from the PR query of Kiln: the header and the four signals, `rail` and
`positionText` ("2 of 4 in stack #12"), the last 100 commits, the latest review of each
reviewer, the checks of the head commit, 100 review threads with 20 comments each, and 100
changed files with line counts. It gives no patch and no HTML. Use `github.pulls.listFiles` for
the diff.

### `kiln.links.get`

The parsed `links.json` (version 1) of the knowledge base of a repository. The connector reads
it from the default branch, in `docs` or in the folder of `.skillsaw/config.json`.

- `state: 'ok'`: `folder`, `tracker`, `issues`, `items`, `pages`, `published`, `pagesUrl`.
- `state: 'none'`: the repository has no `links.json`.
- `state: 'error'`: `message` says why. A file of another version is an error.

An item or a page with a link that is not `https` is left out. The others stay.

### `kiln.links.forPullRequest`

The issue and the plan items of one pull request. Kiln finds the issue with the rules of
Linear: an issue ID in the branch name, else in the title, else after a word such as "Fixes" in
the description. Only an ID with a key of the `links.json` counts.

The output is `{ pullRequest, links }`. `links` has `issue`, `items`, `adrs`, `project` and
`gap`. `gap` is `no-issue`, `not-in-plan`, `no-knowledge-base` or `null`.

## What has no action

`kiln.skipped` lists each capability of Kiln that has no action, with the reason. Kiln has no
API schema, so `CAPABILITIES` is the operation list of the parity check. A person made that
list from the source and the plans of Kiln.

**Writes: none.** Kiln itself does not have them yet.

| Planned write                                     | Where Kiln shows that it is not built               |
| ------------------------------------------------- | --------------------------------------------------- |
| Restack                                           | `packages/host/src/desktop-host.ts:100` rejects it. |
| Merge, collapse a stack                           | Plan WI-6. `OperationsPort` has no method for them. |
| Comment, re-request review, re-run, update branch | Plan WI-6 (FR-20, FR-21).                           |
| The seven MCP tools of the desktop app            | Plan WI-7 (FR-27). Kiln has no MCP code.            |
| The Kiln server and its four MCP issue tools      | The tracker plan. Kiln has no `server` package.     |

"Plan" is `docs/prd/2026-12-04-kiln-plan` of Kiln. The tracker plan is
`docs/prd/2026-12-06-kiln-tracker`. For a comment, a review request, a re-run or an update of a
branch, use the action of the GitHub connector that the reason names.

The three routes of the auth worker have no action. They exchange a code for the GitHub App of
Kiln, and they accept only the origins of Kiln.

## The mirror

| Native type | Shared type | Id                                            | Scope        |
| ----------- | ----------- | --------------------------------------------- | ------------ |
| `stack`     | none        | `owner/repo#stack-12`, or `owner/repo#226`    | `owner/repo` |
| `link`      | none        | `owner/repo:prd/2026-12-01-lattice-plan#WI-8` | `owner/repo` |

- The id of a GitHub stack has the number of the stack. It stays while pull requests merge.
- The id of a chain or a tree has the number of the bottom pull request. It changes when that
  pull request merges: the old record is deleted and a new one comes.
- The repository in an id is in lower case, as in the GitHub connector. `scope` is the name as
  GitHub writes it. `Visibility.scopes` is by connector, so name the repositories for `kiln` too.

**Why no shared type.**

- A stack is not a `thread`: it holds no conversation. It is not a `work-item`: its pull
  requests are the work items, in the GitHub connector. A second work item would count the same
  work two times.
- A plan item has a title and no state. `WorkItem.state` is required, and the connector does
  not invent one.

**A stack record.** `data` is the stack of `kiln.stacks.list`, without `links`. `title` is
"Stack #12 of ember-workbench/ember-lattice (#231, #229, #226, #224)". It has no `url`: Kiln has no
page for a stack.

**A link record.** `data` is the item of `links.json` (`title`, `issue`, `reqs`, `decisions`,
`adrs`, `depends`), its PRD, its issue IDs, and the open pull requests of the lists that name
it. `url` opens the item in its PRD, when the knowledge base is published.

**Links to the GitHub connector.** Each pull request in `data` has a `ref`. It is the exact ref
of the GitHub connector: `{ connector: 'github', type: 'pull_request', id: 'owner/repo#226' }`.
`text` holds the URL of each pull request. So the link pass, with the references of the GitHub
connector, writes a `mentions` link from the stack to each pull request. A plan item gets links
to its pull requests in the same way, and to its Linear issue with the Linear connector.

```ts
const stacks = await biscuit.query(
  { connectors: ['kiln'], type: 'stack', linkedTo: pullRequestRef },
  caller,
)
```

This needs the GitHub connector in the same runtime. `biscuit.links` shows a link only when the
mirror also has the pull request.

## Sync

| Resource | Types   | Poll   | Queries of one pass                                  |
| -------- | ------- | ------ | ---------------------------------------------------- |
| `stacks` | `stack` | 5 min  | The list query and the restack query, for each list. |
| `links`  | `link`  | 15 min | The list query for each list, then the links query.  |

Kiln itself polls. It reads the list each 60 seconds while its window shows, and `links.json`
of a repository again after 15 minutes. A server has no window, so the lists are read each 5
minutes. Nobody measured the GraphQL rate limit cost of a pass against GitHub.

- **One page.** Each pass derives each record again and returns one page with `done: true`.
  There is no backfill bound: the lists hold only open pull requests.
- **Deletes.** The cursor of the next poll holds the ids of the last pass. A record that is
  gone gets a `delete` change.
- **A list that is not whole** deletes nothing. This is the case with `more`, or with a pull
  request that the connector cannot read.
- **A `links.json` that fails to read** keeps the items of its repository.
- `fetch` reads one record again for a `refetch` change. It runs a whole pass to find it.

There are no webhooks. Kiln sends no event, and the GitHub webhooks go to the GitHub connector.

## Start a sync from a GitHub change

A host can start the `stacks` sync when the GitHub connector sees a change of a pull request.
Then a merge shows in the stacks at once, and not after 5 minutes.

```ts
biscuit.onChange(async ({ tenant, connection, records, deleted }) => {
  if (connection.connector !== 'github') return
  const pulls = [...records, ...deleted].some(record => record.type === 'pull_request')
  if (!pulls) return
  const connections = await biscuit.store.listConnections(tenant, { connector: 'kiln' })
  for (const { id } of connections) {
    const state = await biscuit.store.getSyncState(id, 'stacks')
    // Only a resource that waits for its next poll. A backfill runs already.
    if (state?.phase !== 'poll') continue
    await biscuit.store.setSyncState({ ...state, nextRunAt: new Date().toISOString() })
  }
  await worker.runOnce({ connectionIds: connections.map(item => item.id) })
})
```

`worker` is the worker of `@biscuit-ts/worker`. `tests/resync.test.ts` runs this code. A busy
repository sends many events: add a debounce in production.

## References

`kiln.references` finds the links to a pull request page of Kiln in any text:

```
https://ember-workbench.dev/kiln/app/#/pr/{owner}/{repo}/{number}/{tab}
```

The route is in `app/app/route-map.ts` of Kiln. The tabs are `conversation`, `commits`, `checks`
and `files`. The target is the pull request of the **GitHub** connector, because the page shows
a GitHub pull request and this connector mirrors none.

`createKiln({ appUrl })` sets the address of another build. Kiln has no page for a stack, so a
stack has no link. The desktop app loads from `kiln://app`. Kiln registers no handler that
opens such a link from outside the app, so that form is not a reference.

## What comes from Kiln

Kiln is MIT (Copyright (c) 2026 Joe Gaudet). Its packages `@kiln/stacks`, `@kiln/github`,
`@kiln/pr` and the others are `private` and version `0.0.0`. `npm view` gives a 404 for each of
them (checked on 2026-12-11). So this connector cannot depend on them. It holds a port of the
smallest part, in `src/kiln/`, from the commit `2c7522b` of Kiln. Each file names its sources.

| File of this package  | From Kiln                                                                      | Change                          |
| --------------------- | ------------------------------------------------------------------------------ | ------------------------------- |
| `src/kiln/queries.ts` | `packages/github/src/queries/{list,restack,links,pr}.ts`                       | None. The queries are the same. |
| `src/kiln/model.ts`   | `packages/stacks/src/{model,from-github}.ts`, `packages/github/src/answers.ts` | Plain checks, string unions.    |
| `src/kiln/groups.ts`  | `packages/stacks/src/{groups,signals,enums}.ts`                                | String unions.                  |
| `src/kiln/links.ts`   | `packages/stacks/src/{links,load-links}.ts`                                    | Plain checks. One fix, below.   |
| `src/kiln/frame.ts`   | `packages/pr/src/model.ts`                                                     | A part: see [Limits](#limits).  |
| `src/load.ts`         | `packages/stacks/src/{load,load-links}.ts`                                     | More than one page.             |

Kiln uses `@real-enums/core` for its enums and `@millwork-ts/core` for its value classes. The
port uses neither.

**The tests of the port are the tests of Kiln.** `tests/groups.test.ts`, `tests/links.test.ts`
and `tests/queries.test.ts` hold the cases of the test suite of Kiln, with the path of each
source file. `tests/kiln-fixtures.ts` holds the fixtures of Kiln. `tests/kiln-source.test.ts`
compares the ported queries with a clone of Kiln, character for character, when `KILN_SOURCE`
(default `/home/user/ref/kiln`) has one. With no clone, those tests are skipped.

**One fix.** `findIssue` of Kiln reads a wrong match group when no issue key is known: "Closes
#12" gives the id `owner/repo#undefined`. The port reads the right groups.

**Not in Kiln:** `rollup` of a stack, `updatedAt`, the pages after the first, the small query
of `kiln.links.forPullRequest`, and all of the mirror.

## Limits

- **Nothing here ran against GitHub.** The fixtures are the ones of the test suite of Kiln, or
  hand-made. Kiln built its fixtures from its queries. Nobody recorded them.
- **No GitHub GraphQL schema is in this repo.** The queries are the ones that Kiln checks
  against `@octokit/graphql-schema` 16.0.0. This package does not check them again.
- **The stack fields.** The list query asks for `stack` and `stackEntry` of a pull request.
  When GitHub answers with no stack data, the groups come from the branches. When GitHub
  refuses the fields, the query fails: Kiln has the same limit.
- **Two connections to GitHub.** See [How it fits](#how-it-fits-with-the-github-connector). The
  contract has no way for a connector to use a connection of another connector.
- **Links are `mentions`.** A connector cannot declare a link. The stack names its pull requests
  in `text`, and the link pass finds them. So the relation is `mentions`, not "member of".
- **The reference points at another connector.** The contract says that `references` find
  records "of this connector". The Kiln reference gives a `github` ref. The runtime accepts it.
- **`kiln.stacks.get`** reads the lists again to find one stack: up to 20 pages of each list.
- **`kiln.links.forPullRequest`** knows the issue keys of one repository. Kiln knows the keys of
  each repository of the list.
- **The PR frame is a part.** It has no timeline, no "since your last review", no check
  annotations and no diff rows.
- **The cursor** holds the ids of each record of a connection. It grows with the number of plan
  items.
- **A plan item leaves the mirror** when its repository leaves the lists. Name the repository in
  the setting `repos` to keep it.
- **An OAuth grant of Kiln** needs `clientId` and `clientSecret` under the connector id `kiln`.
