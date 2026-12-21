# Biscuit: plan

Date: 2026-12-11. Status: draft plan, no code yet. Agreed through a 30-question intake.

Biscuit connects an app and its agents to the services a team uses. An agent reads and writes
GitHub, Slack, Linear, Notion, Benchdog, Kiln and Lumberyard through typed tools. A Postgres mirror
keeps a linked, searchable copy of the data. An Ember app gets typed records, live updates and UI.

## Summary

- **What.** A library plus a server runtime. Each service is a connector. Each connector action is
  a typed tool that any agent SDK can call, and the same tools are served as an MCP server.
- **For whom first.** Agents and Marquetry. The first demo is a Marquetry agent that reads GitHub
  and Slack, shows generated UI, and posts a reply or a comment.
- **Why not Composio, Nango, Airbyte or plain MCP servers.** Biscuit gives typed, Ember-native data.
  It runs in the host app's stack with the host app's database. It keeps a mirror with links
  across services. It pairs each type with generated UI for agents.
- **Name.** A biscuit is a small wafer that aligns and joins two boards. Repo: `ember-workbench/biscuit`
  (new, public, MIT). npm scope: `@biscuit-ts/*`. Site: https://ember-workbench.dev/biscuit/.
- **Method.** The family method: pnpm monorepo, v2 addons, strict TypeScript and Glint, `.gts`, a
  harness class for each component, a hand-written Ember guide with tested examples, a marketing site that
  follows `BRAND.md`, Changesets, and tag-triggered OIDC releases. Subagents build it unattended on
  one stacked PR.

## Glossary

| Term | Meaning |
| --- | --- |
| Connector | A package that knows one service: its auth, types, actions, webhooks and sync. |
| Action | One read or write of a service, with a typed input and output. Each action is a tool. |
| Connection | One grant to one service: a person's OAuth grant, or a bot or app install. |
| Mirror | The Postgres copy of the data of each connection. |
| Shared type | A type that maps onto many services: person, message, thread, work item, repo. |
| Link | A stored relation between two mirrored records, in one service or across two. |
| Policy hook | A function of the host app that Biscuit calls before a write, a query or a tenant choice. |

## Problem and context

An agent in an Ember app has no good way to reach the tools of a team. Today the choices are:

- **A connector platform** (Composio, Nango). The tokens and the calls go through another company.
  The results are loose JSON with no Ember types and no UI.
- **Plain MCP servers.** Each call reaches one service. Nothing joins a pull request to its Slack
  thread. Nothing is typed in the app, and there is no UI.
- **A sync product** (Airbyte). It copies tables into a warehouse. It has no writes, no agent tools
  and no app layer.
- **Hand wiring.** Lumberyard, Kiln and Benchdog each wire GitHub by hand today.

The family already has the parts that Biscuit needs: Millwork (typed WarpDrive records from wire
data, and codegen from REST and GraphQL), Dovetail (live sync), Till (secrets), Marquetry
(generative UI), Switchyard (state machines) and Harnessed (API mocking).

## Goals and non-goals

### Goals

1. Agents read and write each service through typed tools, with full write parity.
2. Any agent stack can use the tools: directly as TypeScript tool definitions, or through MCP.
3. A Postgres mirror holds the data, stays current, and links records across services.
4. An Ember app gets plain typed objects, optional WarpDrive records, live updates and UI.
5. Other people can write a connector with a public SDK and a conformance suite.
6. The host app owns the policy: write approval, tenancy and who sees what.

### Non-goals (first version)

- A connector marketplace or registry. A third-party connector is a plain npm package.

Automation rules, a visual workflow builder and a hosted Biscuit service were **not** ruled out in
the intake, and nothing in the intake asks for them. This plan puts them in Future work. See OQ-1.

## Users and scenarios

- **An agent author** imports `@biscuit-ts/github` and `@biscuit-ts/slack`, passes the tools to an
  agent SDK, and the agent answers "which open PRs have an unanswered Slack thread?" from the mirror.
- **An Ember developer** adds the connect flow to a settings page. A user connects Slack. The sync
  status panel shows the backfill. Messages then arrive as typed records and update live.
- **A Marquetry agent** renders a work item card and a thread card from the catalog, proposes a
  comment, and the host app's policy shows the approval card before the write runs.
- **A connector author** generates a base from an OpenAPI file, hand-writes the important actions,
  records fixtures, and passes the conformance suite.
- **A Rails or Django app** calls the Biscuit server through a thin client to run an action or a
  query.

## Proposed design

### Shape

```
Ember app ── @biscuit-ts/ember ──┐                       ┌── GitHub
agents ──── typed tools / MCP ───┼── web process ────────┼── Slack, Linear, Notion
Rails, Django ── thin clients ───┘   (OAuth, webhooks,   └── Benchdog, Kiln, Lumberyard
                                      API, MCP)
                                        │   ▲
                                 Postgres mirror + token store ◄── worker process
                                        │                          (backfill, polling, links)
                                        └── Dovetail notices ──► open tabs
```

Two processes, host-neutral. The **web process** handles OAuth callbacks, webhooks, the action and
query API, and the MCP endpoint. It can run as functions. The **worker process** is long-lived: it
runs the backfill, the polling and the link pass. The guide gives a recipe for Vercel plus Fly.io.

### Packages

| Package | Job |
| --- | --- |
| `@biscuit-ts/core` | The connector SDK: `defineConnector`, `defineAction`, shared types, policy hooks, risk labels. |
| `@biscuit-ts/codegen` | Reads OpenAPI or GraphQL and writes the base of a connector. Has its own schema readers (see DEV-2). |
| `@biscuit-ts/server` | The web process: OAuth, webhooks, API and adapters for Express, Fastify and Hono. |
| `@biscuit-ts/worker` | The worker process: backfill, polling, webhook queue, link pass. |
| `@biscuit-ts/store` | Postgres: mirror tables, link tables, search, the encrypted token store, migrations. |
| `@biscuit-ts/tools` | Turns actions and queries into tool definitions for agent SDKs. |
| `@biscuit-ts/mcp` | Serves the same tools as an MCP server. |
| `@biscuit-ts/github`, `slack`, `linear`, `notion` | The four service connectors. |
| `@biscuit-ts/benchdog`, `kiln`, `lumberyard` | The three family connectors. |
| `@biscuit-ts/ember` | v2 addon: reactive resources, the connect flow, the sync status panel, the approval card. |
| `@biscuit-ts/millwork` | Optional: Millwork schemas and codecs, so mirrored data becomes WarpDrive records. |
| `@biscuit-ts/marquetry` | Catalog entries: a card for each shared type. |
| `@biscuit-ts/dovetail` | Live updates: publishes mirror records to Dovetail rooms (see DEV-4). |
| `@biscuit-ts/test-support` | Harness classes, recorded fixtures, a fake server for each connector, the conformance suite. |
| `biscuit-rails`, `biscuit-django` | Thin clients that call the Biscuit server. |

### Connectors

A connector is generated, then finished by hand. Codegen writes one action for each operation of
the service schema, so write parity comes from the schema. A hand-written override replaces a
generated action where the important ones need a better name, input or description.

Each connector declares: its auth kinds (user OAuth, bot or app install), its native types, its
map onto the shared types, its actions with a risk label (read, write, destructive, public), its
webhook events, and its sync plan (what to backfill, what to poll).

A Switchyard machine holds the lifecycle of a connection: connecting, backfill, live, degraded,
needs re-auth, removed. The sync status panel reads it.

### Data

- **Types.** Each service keeps its native types. The shared types (person, message, thread, work
  item, repo) map onto them. An agent can ask for either.
- **Mirror.** One `records` table: the native record as `jsonb`, plus a `shared` projection (see
  DEV-1). Webhooks keep it
  current where the service has them. Polling is the fallback. A backfill runs when a connection
  starts.
- **Links.** The link pass finds the URLs and IDs of other records in the text of a record and
  stores a link. The app declares the rules for people, for example "match by email".
- **Query.** Typed tools for get, list and filter on each type, and one search tool across all
  services, with full-text and semantic search. No SQL tool.
- **In Ember.** Plain typed objects from reactive resources in `@biscuit-ts/ember`. WarpDrive
  records through `@biscuit-ts/millwork` for an app that wants the store.
- **Live.** The worker publishes each changed record to a Dovetail room. Open tabs update their
  records (see DEV-4).

### Policy belongs to the host app

Biscuit ships hooks, and no rule beyond them:

- `approveWrite(action, input, context)`: run, ask a person, or refuse. The risk label of the
  action is an input. The approval card is the UI for "ask a person".
- `tenantOf(request)`: the tenant ID of each call. Biscuit stores it on each row and filters by it.
- `filterQuery(query, context)`: who sees what in the mirror.

A connection is a person's OAuth grant or a bot or app install. The host app picks which
connection a call uses.

### Secrets

App secrets (client IDs, client secrets, signing keys) are Till references. Per-user OAuth tokens
live in the encrypted token store of `@biscuit-ts/store`. The key of that store is a Till
reference. No token reaches the browser or an agent.

## Requirements

**FR-1 Each action is a typed tool.** Given the GitHub connector, when an agent SDK gets
`tools(github)`, then each action has a name, a description, a JSON Schema input and a typed output.

**FR-2 The same tools over MCP.** Given a running web process, when an MCP client lists tools,
then it sees the same actions and queries as FR-1.

**FR-3 Full write parity.** Each write operation in the published schema of a service has an
action. CI compares the action list with the schema and fails on a gap.

**FR-4 The host app decides each write.** Given a policy that answers "ask" for a `public` action,
when an agent calls "post message", then the call waits, the approval card shows the input, and
the write runs only after approval. With no policy set, a write is refused.

**FR-5 Two kinds of identity.** A connection is a user grant or an install. A call names the
connection, and the service shows the action as that person or that bot.

**FR-6 Connect flow.** A user connects, reconnects and removes a service from Ember components.
An expired grant moves the connection to "needs re-auth" and the panel shows it.

**FR-7 The mirror fills and stays current.** A new connection backfills. A webhook event changes
the mirror. Polling catches what a webhook missed.

**FR-8 Links.** Given a Slack message with the URL of a GitHub pull request, when the link pass
runs, then the mirror has a link between the two records. Given the rule "match people by email",
then the Slack user and the GitHub user with one email are one shared person.

**FR-9 Query and search.** Typed get, list and filter tools for each native and shared type. One
search tool returns records of any service, ranked.

**FR-10 Typed data in Ember.** Reactive resources return plain typed objects. With
`@biscuit-ts/millwork`, the same data is WarpDrive records.

**FR-11 Live updates.** When a mirrored record changes, each open tab that shows it updates
through Dovetail.

**FR-12 UI.** The connect flow, the Marquetry catalog entries, the approval card and the sync
status panel. Each has a harness class and passes the axe audit.

**FR-13 Seven connectors.** GitHub, Slack, Linear, Notion, Benchdog, Kiln, Lumberyard.

**FR-14 Public connector SDK.** A third party writes a connector with `@biscuit-ts/core`, and the
conformance suite of `@biscuit-ts/test-support` passes on its recorded fixtures. The seven
connectors use the same SDK and the same suite.

**FR-15 Rails and Django clients.** A Rails or Django app runs an action or a query through the
Biscuit server.

**FR-16 Tenant and visibility hooks.** Each row has the tenant ID from `tenantOf`. Each query
passes through `filterQuery`.

**NFR-1** No token is in a log, an API response, a tool result or the browser.
**NFR-2** A webhook event shows in the mirror in 10 seconds (proposed).
**NFR-3** The worker obeys the rate limit of each service, and the status panel shows a wait.
**NFR-4** A query that has no tenant ID is refused with an error.
**NFR-5** The web process runs as functions with no long-lived state.

## Security and permissions

- A webhook is accepted only with a valid signature of its service.
- The token store encrypts each token at rest. Tokens are refreshed in the server only.
- With no `approveWrite` policy, writes are refused. With no `filterQuery`, queries are refused in
  production mode. The defaults fail closed, because the host app owns the policy.
- Text from a service is data. A tool result marks it as untrusted content, so an agent does not
  take an instruction from a Slack message or an issue body.
- The mirror holds data of many people. The guide states this plainly and shows a `filterQuery`
  that follows the permissions of the service.

## Work items

Phase 0 is spikes. Each later phase ends with green CI on the stacked PR.

**Phase 0: spikes**
- WI-1 Repo from the Switchyard template: workspace, CI, pages, release, site skeleton.
- WI-2 Spike: the schema source of each service (OpenAPI or GraphQL), and how complete it is.
- WI-3 Spike: Millwork codegen intermediate form as the input of connector codegen.
- WI-4 Spike: the Dovetail notice API, and the APIs of Benchdog, Kiln and Lumberyard.

**Phase 1: core and the first connector**
- WI-5 `@biscuit-ts/core`: connector SDK, actions, risk labels, shared types, policy hooks.
- WI-6 `@biscuit-ts/codegen`.
- WI-7 `@biscuit-ts/store`: token store, connection tables, migrations.
- WI-8 `@biscuit-ts/server`: OAuth, webhooks with signature checks, action API, adapters.
- WI-9 `@biscuit-ts/github`: generated base, overrides, fixtures.
- WI-10 `@biscuit-ts/tools` and `@biscuit-ts/mcp`.
- WI-11 `@biscuit-ts/test-support`: fake server, fixtures, conformance suite.

**Phase 2: mirror**
- WI-12 Mirror tables and shared views. WI-13 `@biscuit-ts/worker`: backfill, polling, queue.
- WI-14 Connection lifecycle as a Switchyard machine. WI-15 Link pass and people rules.
- WI-16 Query tools and search.

**Phase 3: more connectors**
- WI-17 Slack. WI-18 Linear. WI-19 Notion. WI-20 Benchdog. WI-21 Kiln. WI-22 Lumberyard.

**Phase 4: Ember**
- WI-23 `@biscuit-ts/ember`: resources and the connect flow. WI-24 Sync status panel.
- WI-25 Approval card. WI-26 `@biscuit-ts/millwork`. WI-27 `@biscuit-ts/dovetail`.
- WI-28 `@biscuit-ts/marquetry`: catalog entries.

**Phase 5: other stacks, demo and release**
- WI-29 `biscuit-rails` and `biscuit-django`.
- WI-30 The flagship demo: a Marquetry agent across GitHub and Slack, with a fallback in the page.
- WI-31 Guide (hand-written Ember app, tested examples; see DEV-3), connector SDK docs, hosting recipes.
- WI-32 Marketing site per `BRAND.md`, gem, footer kit, an entry in `workbench-sites.js` and
  `family.json`.
- WI-33 0.x preview release with Changesets and OIDC.

## Future work

- FW-1 Automation rules: "when X in one service, do Y in another".
- FW-2 A visual workflow builder, on Spline.
- FW-3 A hosted Biscuit service.
- FW-4 Read-only SQL for agents, as an option of the host app.
- FW-5 Lumberyard, Kiln and Benchdog replace their own GitHub wiring with Biscuit.
- FW-6 A shipped `filterQuery` that mirrors the permissions of each service.

## Alternatives considered

| | Question | Chosen | Rejected |
| --- | --- | --- | --- |
| DEC-1 | The main job | Read and write, for agents first | Sync only; automation bus |
| DEC-2 | Form | Library plus server runtime | Library only; hosted app |
| DEC-3 | Agent surface | Typed tools plus MCP | MCP only; typed only; Marquetry first |
| DEC-4 | Connector source | Generated base plus hand-written overrides | Hand-written; wrap MCP servers; wrap a platform |
| DEC-5 | Write scope | Full write parity | Curated writes; read only |
| DEC-6 | Write approval | The host app decides, through a hook | By risk level; every write; never |
| DEC-7 | Identity | User grant or install, per connection | One of the two only |
| DEC-8 | Secrets | Till for app secrets, a token store for user tokens | Till only; own vault only; host supplies |
| DEC-9 | Data shape | Native plus shared types | Native only; one unified schema |
| DEC-10 | Data in Ember | Plain objects, and optional WarpDrive through Millwork | One of the two only |
| DEC-11 | Storage | Postgres mirror | Live fetch with a cache; live now, mirror later |
| DEC-12 | Freshness | Webhooks plus polling, with a backfill | Polling only; on demand |
| DEC-13 | Links | URLs and IDs in text, plus declared people rules | Automatic matching; query-time joins; later |
| DEC-14 | Query | Typed query tools plus search | Read-only SQL; both |
| DEC-15 | Tenancy and visibility | Hooks of the host app | Row-level security built in; single tenant |
| DEC-16 | Runtimes | Node, with Rails and Django clients | Node only; native in each |
| DEC-17 | Hosting | Host-neutral, a web process and a worker | Vercel plus Fly.io only; one server; serverless only |
| DEC-18 | Live updates | Through Dovetail | Own channel; none |
| DEC-19 | Family apps | A connector for each | They adopt Biscuit (now FW-5) |
| DEC-20 | Connector SDK | Public in the first version | Internal first; none |

## Risks

- **Scope.** Seven connectors, full write parity, a mirror, four UI parts and two more stacks is a
  large first version. The phases let a 0.x preview ship after Phase 1 or 2.
- **Write parity depends on the schemas.** GitHub and Linear publish complete schemas. The state
  of the Slack and Notion schemas is not confirmed; WI-2 checks it. A gap means hand-written
  actions.
- **Full writes with a host-owned policy.** A host app with a weak policy lets an agent delete or
  post in public. The fail-closed default and the risk labels reduce this. They do not remove it.
- **The name.** `biscuit` is taken on npm, so the packages are scoped. `@biscuit-ts/core` and
  `@biscuit-ts/ember` are free (checked 2026-12-11). The scope itself is not confirmed free.
  "Biscuit" is also the name of an authorization token project (biscuitsec.org), which is in the
  same area as tokens and auth. RubyGems and PyPI names are not checked.
- **Unseen dependencies.** The knowledge base has no Dovetail or Kiln documents, so the Dovetail
  notice design and the Kiln connector are assumptions until WI-4.
- **Family APIs.** The three family connectors need stable APIs in Benchdog, Kiln and Lumberyard.
  Lumberyard and Benchdog are still in build.
- **Mirror privacy.** The mirror copies private channels and repos. A missing `filterQuery` in a
  host app shows them to the wrong person.
- **Semantic search** needs an embedding model and a vector index. See OQ-3.

## Open questions

- OQ-1 Automation rules, a workflow builder and a hosted service: Future work, as this plan
  assumes, or in the first version?
- OQ-2 Which agent SDKs get an adapter in `@biscuit-ts/tools` first?
- OQ-3 Semantic search: pgvector with which embedding model? The local model of the knowledge
  base search is one choice.
- OQ-4 How much does the backfill take: all history, or a window (for example 90 days of Slack)?
- OQ-5 Does the Slack connector use one Slack app that the host app registers, and the same for
  the GitHub App? This plan assumes yes: the host app registers its own apps.
- OQ-6 Who creates the `ember-workbench/biscuit` repo and the `@biscuit-ts` npm org? The agent could do
  neither in the planning session.

## Interview record

| # | Question | Answer | Source |
| --- | --- | --- | --- |
| 1 | What should the tool mainly do? | Read and write. | User |
| 2 | Who needs it first? | Agents and Marquetry. | User |
| 3 | Which first demo proves it? | An agent across two services. | User |
| 4 | What form? | Library plus server runtime. | User |
| 5 | What must be arbitrary? | The services, and the agent stack too. | User |
| 6 | How do agents reach the connectors? | Typed tools plus MCP. | User |
| 7 | Where do connectors come from? | Generated plus overrides. | User |
| 8 | Which connectors first? | GitHub, Slack, Linear, Notion; "should talk to benchdog, kiln, and lumberyard". | User |
| 9 | How much can agents write? | Full write parity. | User |
| 10 | When must a person approve a write? | The host app decides. | User |
| 11 | Whose identity? | Both, per connection. | User |
| 12 | Where do secrets live? | Till plus a token store. | User |
| 13 | What data shape? | Native plus shared types. | User |
| 14 | How does data reach Ember? | Both: plain objects and WarpDrive via Millwork. | User |
| 15 | Does the server store data? | Postgres mirror. | User |
| 16 | How does the mirror stay current? | Webhooks plus polling. | User |
| 17 | How do records link? | Declared rules plus URLs. | User |
| 18 | How do agents query? | Typed query tools plus search. | User |
| 19 | Multi-tenant? | The host app decides. | User |
| 20 | Who sees what? | The host app decides. | User |
| 21 | Which runtimes? | Node plus Rails and Django clients. | User |
| 22 | Where does it run? | Host-neutral, two processes. | User |
| 23 | Live updates? | Yes, through Dovetail. | User |
| 24 | Which UI? | Connect flow, Marquetry catalog entries, approval card, sync status panel. | User |
| 25 | How does it talk to the family apps? | Connectors for each. | User |
| 26 | Can others write connectors? | Yes, public SDK in v1. | User |
| 27 | What must it get right? | Typed Ember-native data; self-hosted; mirror with links; generated UI. | User |
| 28 | Name? | Biscuit. | User |
| 29 | What stays out of the first version? | Connector marketplace. | User |
| 30 | Deliverable and build? | PRD, then unattended build. | User |
| – | Is `biscuit` free on npm? | No. `@biscuit-ts/core` and `@biscuit-ts/ember` are. | npm registry, 2026-12-11 |
| – | Are automation rules in the first version? | Assumed no. | Assumption (OQ-1) |
| – | What are the Dovetail and Kiln APIs? | Not known. | No documents in the knowledge base |

## Build record

The build changed these points of the plan. Each entry gives the reason.

- DEV-1 **One `records` table, not a table set for each connector.** GitHub alone has more than a
  thousand operations and many native types. One table with `jsonb` and a `shared` projection
  keeps migrations stable when a connector changes. The query tools hide the layout.
- DEV-2 **Codegen has its own readers.** The published `@millwork-ts/codegen` (1.1.1) loses too
  much of a schema for actions. `@biscuit-ts/codegen` reads OpenAPI and GraphQL itself.
- DEV-3 **The guide is a hand-written Ember app.** The family template (Switchyard) does not use
  Kolay. The guide follows the real template.
- DEV-4 **Dovetail carries records, not notices.** Dovetail 2 has a JSON:API store feed for each
  room and no generic notice. `@biscuit-ts/dovetail` publishes and removes mirror records.
- DEV-5 **Kiln is a read-only view over GitHub.** Kiln has no data API. The connector holds GitHub
  credentials and reads stacks and `links.json`. It has 5 read actions.
- DEV-6 **Lumberyard is read-only for machines.** Its writes go over Dovetail and need a browser
  session. The connector has 4 read actions.
- DEV-7 **Benchdog has no API keys.** The host app decides how the connector authenticates.
- DEV-8 **Slack and Notion have no complete OpenAPI document.** Their schemas come from the types
  of the official SDKs.
- DEV-9 **Defaults fail closed.** With no policy, Biscuit refuses each write in each mode, and
  refuses each query in production. NFR-4 now says "is refused with an error".
- DEV-10 **Slack ships as two connectors.** `slack` has 208 actions. `slackAdmin` has the 314
  admin and Enterprise Grid actions.
- DEV-11 **Nothing ran against a live service.** The build had no credentials. Each connector
  lists its unverified facts in its README. All tests use fake services.
- DEV-12 **No hosted demo.** The demo is an in-page simulation: fake GitHub and Slack, a scripted
  agent, and the real Biscuit runtime, tools and components.
- DEV-13 **`event` is the sixth shared type** (WI-A1 of the calendar plan). A calendar event fits
  none of the five types. The TypeScript name is `CalendarEvent`, because `Event` is a DOM type.
  A start and an end have three forms: a time with a zone, a date for an all-day event, and a
  floating time. The store needs no migration: the `shared` projection is one `jsonb` column.
  `busyBlock` in core gives only the time of an event, for a page that shows busy or free.

More open questions from the build:

- OQ-7 The gem name `biscuit-rails` is taken on RubyGems. `biscuit-ts-rails` is free.
  `biscuit-django` is free on PyPI.
- OQ-8 The name collides with the Biscuit authorization-token project. Keep it?
- OQ-9 Is "create an issue" a `public` action or a `write` action?
- OQ-10 Some GitHub runner-token actions return secrets. Remove them from the default tool set?
- OQ-11 Per-connection webhook secrets, binary HTTP bodies and a connector that borrows the
  connection of another connector are not in the contract yet.

## Answers from Joe (2026-12-11)

These answers close open questions. Where an answer and an older section differ, the answer wins.

- ANS-1 (OQ-8) The name Biscuit stands.
- ANS-2 (OQ-7) The gem is `biscuit-ts-rails`. The Python package stays `biscuit-django`.
- ANS-3 (OQ-9) "Create an issue" is a `write` action.
- ANS-4 (OQ-10) The GitHub runner-token actions leave the default tool set. A host app adds
  them by name.
- ANS-5 (OQ-1) Automation rules (FW-1) and a hosted form (FW-3) are in the first release. The
  hosted form is a deploy kit: one command that puts the Biscuit server and worker on servers
  that the owner rents and controls. It is not a multi-tenant service. The workflow builder
  stays in Future work.
- ANS-6 Kiln issues. Kiln gets its own data API for issues first, in the Kiln repo. Then the
  Kiln connector reads and creates issues through that API, as `write` actions.
- ANS-7 (OQ-6) The repo `ember-workbench/biscuit` exists. The npm org `biscuit-ts` comes with the
  first release.

New work items from the answers:

- WI-N1 Rename the gem to `biscuit-ts-rails` (ANS-2).
- WI-N2 Set the class of each "create an issue" action to `write` (ANS-3).
- WI-N3 Remove the runner-token actions from the default tool set of GitHub (ANS-4).
- WI-N4 Automation rules: "when X in one service, do Y in another" (ANS-5). It needs a design
  section in this plan before code.
- WI-N5 The deploy kit (ANS-5): containers for the web process, the worker and Postgres, and a
  recipe for a rented server.
- WI-N6 The issues API of Kiln, then issues in the Kiln connector (ANS-6).

## Changelog

- 2026-12-11 · Drafted from the 30-question intake.
- 2026-12-11 · Added the build record (DEV-1 to DEV-12) and OQ-7 to OQ-11.
- 2026-12-11 · Added the answers from Joe (ANS-1 to ANS-7) and WI-N1 to WI-N6.
- 2026-12-11 · Added the `event` shared type (DEV-13), from WI-A1 of the calendar plan.
