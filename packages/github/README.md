# @biscuit-ts/github

The GitHub connector of Biscuit.

- 1,288 REST actions, generated from the GitHub OpenAPI description. 40 of them are reviewed.
  Seven of them return a secret and are [opt-in](#opt-in-actions).
- Two GraphQL actions: `github.graphql.query` and `github.graphql.mutate`.
- Three ways to connect: the OAuth grant of a person, a GitHub App install, a pasted token.
- A mirror of repositories, issues, pull requests, comments, reviews and users.
- Webhooks, references and rate limits.

```ts
import { createBiscuit } from '@biscuit-ts/core'
import { github } from '@biscuit-ts/github'

const biscuit = createBiscuit({
  connectors: [github],
  store,
  secrets,
  policy,
  settings: { github: { appSlug: 'my-app', backfillDays: 90 } },
})
```

Node 22.12 or later. ESM only. No test of this package calls GitHub.

## Contents

- [The entries of the package](#the-entries-of-the-package)
- [What the host app must register](#what-the-host-app-must-register)
- [Secrets and settings](#secrets-and-settings)
- [Auth](#auth)
- [Actions](#actions)
- [Opt-in actions](#opt-in-actions)
- [GraphQL](#graphql)
- [The mirror](#the-mirror)
- [Sync](#sync)
- [Webhooks](#webhooks)
- [References](#references)
- [Rate limits](#rate-limits)
- [Codegen](#codegen)
- [Limits](#limits)

## The entries of the package

| Import                               | What it has                                                  | Size of the JS |
| ------------------------------------ | ------------------------------------------------------------ | -------------- |
| `@biscuit-ts/github`                 | `github`, `createGithub`, the 1,288 REST actions, the types. | 4.09 MB        |
| `@biscuit-ts/github/base`            | `githubConnector` and each part, with no REST action.        | 50 KB          |
| `@biscuit-ts/github/actions/<group>` | `actions` and `operations` of one group.                     | see below      |

A group is the second part of an action name, in kebab case: `issues`, `pulls`, `repos`,
`pull-request-stacks`. There are 48 groups. Each group holds its own schemas, so it loads no
other group. Examples: `issues` 245 KB, `pulls` 120 KB, `search` 75 KB, `repos` 562 KB.

Build a connector with some groups:

```ts
import { githubConnector } from '@biscuit-ts/github/base'
import { actions as issues } from '@biscuit-ts/github/actions/issues'
import { actions as pulls } from '@biscuit-ts/github/actions/pulls'

export const github = githubConnector({ actions: [...issues, ...pulls] })
```

This connector has 97 REST actions and the two GraphQL actions. Auth, sync, webhooks and
references are the same as in the full connector. They do not need a REST action.

The sizes are for JS that is not minified. The declarations add 2.0 MB: `types.d.ts` has the
input and output type of each action.

```ts
import type { ActionMap } from '@biscuit-ts/github'

type Input = ActionMap['github.issues.create']['input']
```

For a GitHub Enterprise Server, or other OAuth scopes:

```ts
import { createGithub } from '@biscuit-ts/github'

export const github = createGithub({ baseUrl: 'https://github.example.com', scopes: ['repo'] })
```

## What the host app must register

Register a **GitHub App** (recommended). It gives both identities.

| Field of the GitHub App                                | Value                                                      |
| ------------------------------------------------------ | ---------------------------------------------------------- |
| Callback URL                                           | The `redirectUri` that you pass to `connections.start`.    |
| Setup URL                                              | The same callback. GitHub sends `installation_id` there.   |
| Request user authorization (OAuth) during installation | On. The install flow needs the `code` (see [Auth](#auth)). |
| Expire user authorization tokens                       | On (the default). The connector refreshes them.            |
| Webhook URL                                            | The URL that calls `biscuit.webhook('github', request)`.   |
| Webhook secret                                         | The secret `webhookSecret`.                                |
| Webhook content type                                   | `application/json`. A form body is ignored.                |

Repository permissions for the mirror: Metadata (read), Issues (read), Pull requests (read),
Contents (read). Organization permission: Members (read). Give write access for the actions
that your agents run.

Subscribe to these events: `issues`, `issue_comment`, `pull_request`, `pull_request_review`,
`pull_request_review_comment`, `repository`, `member`. GitHub sends `installation` and
`installation_repositories` to each app. `WEBHOOK_EVENTS` has the list.

An **OAuth app** also works for the grant of a person. Its scopes are `repo`, `read:org`,
`read:user` and `user:email` by default. Its tokens do not expire. It has no install.

## Secrets and settings

Secrets, by name (`SecretSource`):

| Secret          | Use                                                                  |
| --------------- | -------------------------------------------------------------------- |
| `clientId`      | The client id of the GitHub App or the OAuth app.                    |
| `clientSecret`  | Its client secret.                                                   |
| `appId`         | The app id (a number), or the client id. It is the `iss` of the JWT. |
| `privateKey`    | The PEM private key of the GitHub App. `\n` as two characters works. |
| `webhookSecret` | The webhook secret.                                                  |

Settings (`createBiscuit({ settings: { github: { … } } })`):

| Setting                  | Default    | Use                                                                  |
| ------------------------ | ---------- | -------------------------------------------------------------------- |
| `appSlug`                | none       | The slug of the GitHub App. The install URL needs it.                |
| `backfillDays`           | 90         | How far back the first sync reads. 0 reads the whole history.        |
| `baseUrl`                | github.com | The address of a GitHub Enterprise Server.                           |
| `allowUnverifiedInstall` | `false`    | Accept an install callback with no `code`. Read [Auth](#auth) first. |

**GitHub Enterprise Server.** Set `baseUrl` to the address of the server, for example
`https://github.example.com`. The API is then `<baseUrl>/api/v3` and GraphQL is
`<baseUrl>/api/graphql`. The setting works for a pasted token and for an app install: the
connection stores it in `meta.baseUrl`. The OAuth URLs of a spec are fixed, so the OAuth grant
and the references need the option: `createGithub({ baseUrl })`.

## Auth

`github.auth` has three specs. `AUTH_INDEX` names them: `{ oauth: 0, install: 1, token: 2 }`.

### The grant of a person (`kind: 'user'`)

```ts
const { url, state } = await biscuit.connections.start('github', { caller, redirectUri })
const connection = await biscuit.connections.complete('github', query, { redirectUri })
```

- The account is the login. `identify` reads it from `GET /user`.
- A GitHub App user token ends after 8 hours. The connector refreshes it with the refresh
  token, and stores the new refresh token that GitHub sends each time.
- GitHub answers 200 with `error` for a bad code or a bad refresh token. The connector reads
  the body: a refused refresh sets the connection to `needs-reauth`.

### A GitHub App install (`kind: 'install'`)

```ts
const { url } = await biscuit.connections.start('github', { caller, redirectUri, kind: 'install' })
// https://github.com/apps/<appSlug>/installations/new?state=…
// GitHub calls back with installation_id, setup_action, code and state.
const connection = await biscuit.connections.complete('github', query, { redirectUri })
```

`complete` does this:

1. It checks that the person can reach the installation. It exchanges `code` for a user token
   and looks for the id in `GET /user/installations`. The user token is not stored.
2. It signs an RS256 JWT with the private key (`node:crypto`). The JWT lasts 9 minutes.
3. It reads the installation, then gets an installation token. That token lasts one hour.

The account of the connection is the installation id. `accountLabel` is the login of the
organization or the user. `meta` has `installationId`, `login` and `targetType`. The runtime
gets a new token less than one minute before the old one ends.

**Why step 1.** `installation_id` in the callback is a plain number. A person can change it to
the id of another organization. Without the check, that person gets a connection to data of
that organization. So a callback with no `code` is refused. `allowUnverifiedInstall: true`
turns the check off: use it only when the host app checks the installation in another way.

`appJwt(appId, privateKey, now?)` is exported for a host app that calls app endpoints itself.

### A pasted token (`kind: 'user'`)

```ts
await biscuit.connections.createWithToken('github', {
  caller,
  credentials: { accessToken: pastedToken },
})
```

A classic or a fine-grained personal access token. The scopes come from the `X-OAuth-Scopes`
header, when GitHub sends it.

## Actions

Each operation of the schema has an action, or an entry in `github.skipped`. The name is
`github.<group>.<verb>` from the `operationId`: `issues/list-for-repo` gives
`github.issues.listForRepo`.

The connector `github` has 1,283 actions: 1,281 REST actions and the two GraphQL actions.

| Risk          | Actions | Rule                                                                                                |
| ------------- | ------- | --------------------------------------------------------------------------------------------------- |
| `read`        | 677     | Each GET. Five POSTs that change nothing. `github.graphql.query`.                                   |
| `write`       | 367     | Each other write. `github.issues.create`. `github.graphql.mutate`.                                  |
| `destructive` | 205     | Each DELETE but eight. Names with delete, remove, destroy, archive, purge. Merge, transfer, cancel. |
| `public`      | 34      | Comments, reviews, reactions, releases, Pages. Each other operation with `triggersNotification`.    |

The rules are in [`codegen/overrides.ts`](codegen/overrides.ts) (`riskOf`). The eight DELETE
operations with the risk `write` only switch a flag back: unstar, unfollow, unblock, unlock,
unpin, unsuspend.

**A new issue is a `write`.** `github.issues.create` has the risk `write`, not `public`. The
schema marks the operation with `triggersNotification`, and the people who watch the
repository get a notification. The owner of the plan made this decision (ANS-3). A policy
that asks a person only for `public` actions lets an agent open an issue.

**Identities.** The schema has no auth data. An operation with
`x-github.enabledForGitHubApps: false` gets `identities: ['user']`: 260 actions. Each other
action runs for both kinds. GitHub can still refuse a call that the token has no permission for.

**Skipped.** Six operations have no action: the ones that return an app token, or that need
Basic auth with the client secret. The export `skipped` gives the reason of each.
`github.skipped` (the field of the connector) also has the opt-in actions that the connector
does not have.

**Reviewed.** 40 REST actions have a title and a description for a model, a checked risk and
`generated: false`. They cover issues, pull requests, comments, reviews, repositories, file
contents, search, users and CI runs. The list is `OVERRIDES` in `codegen/overrides.ts`.

**Pagination.** 249 lists use `page` and `per_page`. 53 use the `Link` header. Use `paginate`
of core.

**Headers.** Each request has `Accept: application/vnd.github+json` and a `User-Agent`. The
connector sends no `X-GitHub-Api-Version`: the schema file does not state its version.

## Opt-in actions

Seven REST actions return a secret. They are not in `github`, not in `createGithub()` and not
in the `actions` of a group module. So no tool and no MCP client finds or runs them.

| Action                                                     | The secret in the result                           |
| ---------------------------------------------------------- | -------------------------------------------------- |
| `github.actions.createRegistrationTokenForOrg`, `…ForRepo` | A token that registers a self-hosted runner.       |
| `github.actions.createRemoveTokenForOrg`, `…ForRepo`       | A token that removes a self-hosted runner.         |
| `github.actions.generateRunnerJitconfigForOrg`, `…ForRepo` | The configuration of a just-in-time runner.        |
| `github.apps.createFromManifest`                           | The client secret, private key and webhook secret. |

The export `optIn` has each name with its reason. Each one has the risk `write`. Add one by
name:

```ts
import { createGithub } from '@biscuit-ts/github'

export const github = createGithub({
  optIn: ['github.actions.createRegistrationTokenForRepo'],
})
```

A name that is not in `optIn` throws `BiscuitError('CONFIG')`. For a connector of some groups,
the `operations` of a group module still has the opt-in ones:

```ts
import { actionsFrom } from '@biscuit-ts/core'
import { actions, operations } from '@biscuit-ts/github/actions/actions'

const name = 'github.actions.createRegistrationTokenForRepo'
const added = actionsFrom(operations.filter(operation => operation.name === name))
export const github = githubConnector({ actions: [...actions, ...added] })
```

After you add one, the result of the action holds the secret. The tools of
`@biscuit-ts/tools` replace the value of a `token` key, unless `redactSecrets` is `false`.
They do not replace `encoded_jit_config`, `pem` or `webhook_secret`. The server API returns
each value as it is. Let the policy of the host app ask a person for these actions.

## GraphQL

```ts
await biscuit.run(
  'github.graphql.query',
  {
    query:
      'query($q: String!) { search(query: $q, type: ISSUE, first: 20) { nodes { ... on PullRequest { number headRefName } } } }',
    variables: { q: 'repo:acme/app is:pr is:open head:stack/' },
  },
  caller,
)
```

- `github.graphql.query` has the risk `read`. It parses the document with the `graphql`
  package. A document with a mutation or a subscription is refused, and no request is sent.
- `github.graphql.mutate` has the risk `write`. The document must have a mutation.
- Both return `data`. GraphQL errors throw `BiscuitError('UPSTREAM')`.

The risk of `mutate` is always `write`. The connector cannot know what a mutation does. Let
the policy of the host app ask a person for this action.

## The mirror

| Native type                   | Shared type | Id                                   | Notes                                    |
| ----------------------------- | ----------- | ------------------------------------ | ---------------------------------------- |
| `repo`                        | repo        | `owner/repo`                         |                                          |
| `issue`                       | work-item   | `owner/repo#123`                     | `kind: 'issue'`                          |
| `pull_request`                | work-item   | `owner/repo#123`                     | `kind: 'pull-request'`                   |
| `issue_comment`               | message     | `owner/repo#issuecomment-1`          | The thread is the issue or pull request. |
| `pull_request_review`         | message     | `owner/repo#12-pullrequestreview-80` | The thread is the pull request.          |
| `pull_request_review_comment` | message     | `owner/repo#discussion_r10`          | The thread is the pull request.          |
| `user`                        | person      | the login                            | No scope.                                |

Each id is in lower case, because GitHub ignores case in these names. `scope` is the full name
of the repository, as GitHub writes it.

Work-item states: an open issue is `open`. An issue closed as `not_planned` or `duplicate` is
`cancelled`. Any other closed issue is `done`. An open pull request is `open` (`stateLabel`
is `open` or `draft`). A merged one is `done`. A closed one that is not merged is `cancelled`.

The mapping functions are pure and exported: `repoRecord`, `issueRecord`, `pullRecord`,
`issueCommentRecord`, `reviewRecord`, `reviewCommentRecord`, `userRecord`.

```ts
import { issueRecord } from '@biscuit-ts/github/base'

const record = issueRecord(issueFromTheApi) // title, text, url, updatedAt, scope, shared
```

## Sync

| Resource   | Types                                          | Poll | How                                                                             |
| ---------- | ---------------------------------------------- | ---- | ------------------------------------------------------------------------------- |
| `repos`    | `repo`                                         | 1 h  | `/installation/repositories`, or `/user/repos` for a user.                      |
| `issues`   | `issue`, `pull_request`                        | 1 h  | `/repos/{o}/{r}/issues?state=all&sort=updated&since=`, then `/pulls`.           |
| `comments` | `issue_comment`, `pull_request_review_comment` | 1 h  | `/issues/comments` and `/pulls/comments`, with `since`.                         |
| `reviews`  | `pull_request_review`                          | 1 h  | `/pulls`, then `/pulls/{n}/reviews` for each pull request that changed.         |
| `users`    | `user`                                         | 24 h | The members of the organization. For a user: the user and the orgs of the user. |

- **Backfill.** The first pass reads changes of the last `backfillDays` days (default 90).
- **Poll.** The next pass reads from the start time of the last pass, less one minute.
- **Resume.** Each `pull` makes one list request. The cursor holds the repository, the phase
  and the page. A pass that stops goes on at the same request.
- **Pull requests.** The issue list also has the pull requests that changed. The resource
  reads `/pulls` for a repository only when that list shows one. `/pulls` has no `since`: the
  resource reads it newest first and stops at the first one that is older.
- **A repository with no issues.** A 404 or a 451 skips that repository. A 410 says that the
  issues are off: the resource then reads only the pull requests.
- `fetch` reads one record again for a `refetch` change, from its id alone.

**Webhooks are the primary path.** They carry each live change at once. Register the webhook
(see [Webhooks](#webhooks)). The polls are the safety net: they find a change when a webhook
delivery was lost. One poll costs one request for each repository and resource, so each
per-repository resource polls one time in an hour by default.

Change the poll time of a resource with the `pollSeconds` option. Use a lower value only when
you cannot register a webhook:

```ts
import { createGithub } from '@biscuit-ts/github'

export const github = createGithub({ pollSeconds: { issues: 300, comments: 300 } })
```

The keys are the resource names. `DEFAULT_POLL_SECONDS` has the defaults. The worker option
`defaultPollSeconds` does not change these: each resource states its own time.

## Webhooks

- `verify`: `X-Hub-Signature-256` is `sha256=` and the HMAC-SHA256 of the raw body, with
  `webhookSecret`. The compare is constant-time. GitHub signs no time, so no request is stale.
- `deliveryId`: `X-GitHub-Delivery`. The runtime drops a second delivery with the same id.
- `account`: `installation.id`. With no installation: the login of the repository owner.

| Event                         | Changes                                                                       |
| ----------------------------- | ----------------------------------------------------------------------------- |
| `issues`                      | Upsert. `deleted`: delete. `transferred`: delete, and upsert the new issue.   |
| `issue_comment`               | Upsert. `deleted`: delete.                                                    |
| `pull_request`                | Upsert.                                                                       |
| `pull_request_review`         | Upsert.                                                                       |
| `pull_request_review_comment` | Upsert. `deleted`: delete.                                                    |
| `repository`                  | Upsert. `deleted`: delete. `renamed`, `transferred`: delete the old id first. |
| `installation`                | `created`: refetch each repository. `deleted`: delete each repository.        |
| `installation_repositories`   | Refetch each added repository. Delete each removed one.                       |
| `member`                      | `added`, `edited`: upsert the user.                                           |

Each other event gives no change.

## References

`github.references` finds these in the text of any record:

- `https://github.com/{owner}/{repo}/issues/{n}` and `…/pull/{n}`.
- The same URL with `#issuecomment-…`, `#discussion_r…` or `#pullrequestreview-…`: the comment.
- The short form `owner/repo#123`. It does not say if 123 is an issue or a pull request. So
  it gives two links, one to each type. Only one target exists in the mirror.

A bare `#123` is not a reference: it names no repository. Commit URLs are skipped: commits are
not in the mirror.

## Rate limits

`githubRateLimit(response)` reads `X-RateLimit-Limit`, `-Remaining` and `-Reset`. On a 403 or
a 429 with `Retry-After`, `remaining` is 0 and `resetAt` is the end of the wait.

GitHub reports a used-up limit with a 403 as well as a 429. `githubClassify` is the
`Connector.classify` of this connector. It names these responses a rate limit:

- A 403 or a 429 with `Retry-After`: a secondary limit.
- A 403 or a 429 with `X-RateLimit-Remaining: 0`: the primary limit. The wait ends at
  `X-RateLimit-Reset`.

The HTTP client of core then treats them as it treats a 429, for each action and each sync
request. It waits and tries again when the wait is 30 seconds or less. For a longer wait it
throws `BiscuitError('RATE_LIMITED')` with `details.rateLimit.resetAt`. In a sync, the cursor
stays, so the worker goes on after the reset.

A 403 with neither header is a refusal (no permission). It stays `UPSTREAM` with status 403.

## Codegen

```sh
pnpm --filter @biscuit-ts/github run codegen        # writes src/.generated
pnpm --filter @biscuit-ts/github run codegen:check  # fails when the files are stale
node codegen/fixtures.ts                            # writes tests/fixtures from the schema examples
```

The schema is `github/api.github.com.json` of github/rest-api-description. It is not in the
repo. `BISCUIT_SCHEMAS` names its folder. A test runs the check when the file is there.

- [`codegen/biscuit.codegen.ts`](codegen/biscuit.codegen.ts): the config of `@biscuit-ts/codegen`.
- [`codegen/overrides.ts`](codegen/overrides.ts): the risk rules, the pagination rule and the
  reviewed actions.
- [`codegen/run.ts`](codegen/run.ts): runs codegen, sets `identities`, applies the overrides and
  writes one folder for each group.

The generated source is 3.9 MB of manifest and 1.8 MB of types. Codegen takes 0.5 s. The JS
build takes 2 s. The declarations take 3.5 s.

## Limits

- Nothing here ran against GitHub. The fixtures are examples of the schema, or hand-made.
- The default set has no action that returns a runner token, a just-in-time runner
  configuration or the secrets of a new GitHub App. See [Opt-in actions](#opt-in-actions).
- Some actions in the default set can still return a sensitive value. The secret scanning
  alerts hold the secret that GitHub found. The runner download lists can hold
  `temp_download_token`. A repository object can hold `temp_clone_token`.
- A webhook finds a connection by the installation id. A user connection gets events only for
  repositories that the user owns, and only from a webhook with no installation.
- An `installation` `deleted` or `suspend` event does not change the status of the connection.
- A repository that leaves the list stays in the mirror until a webhook removes it.
- After a rename, the records of the issues keep the old ids until the next sync.
- A user record has no `scope`. A policy with a scope list for GitHub hides users.
- An `/issues/{n}` URL of a pull request gives a link to an issue that does not exist.
- The `reviews` resource finds a new review only when it changes `updated_at` of the pull
  request.
