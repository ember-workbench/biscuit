# @biscuit-ts/lumberyard

The Biscuit connector for [Lumberyard](https://github.com/ember-workbench/lumberyard), a knowledge base
with comments and notes.

This connector only reads. Lumberyard gives an agent no way to write today. The section
"What the connector cannot do today" lists each limit and its cause.

The facts in this file are from the Lumberyard code at commit `1528a08`. Nobody ran this connector
against a live Lumberyard server. The tests use a fake server.

## Connect

A Lumberyard server is self-hosted, so each connection has its own base URL.

1. In the `server` directory of Lumberyard, run `npm run token -- <name>`. It prints a token and one
   entry for `KB_API_TOKENS`.
2. Add that entry to the `KB_API_TOKENS` variable of the server. Start the server again.
3. Set the connector settings in the host app.
4. Call `connections.createWithToken('lumberyard', { credentials: { accessToken } })`.

The server must know the token. A token that is not in `KB_API_TOKENS` gets `401`, and the
connector answers `NEEDS_REAUTH`.

| Setting   | Use                                                                                 |
| --------- | ----------------------------------------------------------------------------------- |
| `baseUrl` | Required. The origin of the server, with no path: `https://kb.example.com`.         |
| `org`     | Optional. The slug of the team (`KB_TENANT`). The links to the app then include it. |

Set these as connector settings, or pass them as the `settings` of one connection:

```ts
await biscuit.connections.createWithToken('lumberyard', {
  caller,
  credentials: { accessToken },
  settings: { baseUrl: 'https://kb.example.com', org: 'acme' },
})
```

The settings of the connection go over the connector settings. So one runtime can hold
connections to more than one server or team. Do not put a secret in these settings.

The connector checks the token with `GET /api/documents`. Lumberyard has no route that says who a
token is. So the account of the connection is the host of the base URL. The name of the agent stays
unknown to the connector.

The connector sends the token as `Authorization: Bearer <token>`, and only to the origin of
`baseUrl`.

## Actions

All four actions have the risk `read`.

| Action                      | Route                     | Source                         |
| --------------------------- | ------------------------- | ------------------------------ |
| `lumberyard.threads.list`   | `GET /api/threads`        | `contract/openapi.json`        |
| `lumberyard.documents.list` | `GET /api/documents`      | `contract/openapi.json`        |
| `lumberyard.documents.get`  | `GET /api/documents/{id}` | `server/src/app.ts`, hand-made |
| `lumberyard.index.get`      | `GET /api/index`          | `server/src/app.ts`, hand-made |

`lumberyard.threads.list` takes the filters `page` and `state`. `lumberyard.index.get` is public
and lists the projects and the pages.

`pnpm run codegen` writes the two actions of the contract to `src/.generated`. `src/actions.ts`
holds the reviewed text and the two hand-made actions.

## What the connector cannot do today

- **It cannot write.** An agent token only reads. The server reads the token only in `reader()`
  (`server/src/app.ts:566-583`). That function guards the three GET routes above.
- **It cannot comment, resolve a thread, or edit a note.** Each of these is a Dovetail write over
  the WebSocket `/dovetail/ws`. The socket needs a token from `GET /api/token`. That route needs a
  browser session (`server/src/app.ts:413-415`).
- **It cannot read the text of a note.** The text is a Yjs document in the Dovetail room
  `doc:<id>`. The REST API gives the title and the status only.
- **It cannot publish a note.** `POST /api/documents/{id}/publish` needs the session of an editor
  (`server/src/app.ts:684-690`).
- **It cannot change the storage.** The storage routes need the session of an owner
  (`server/src/app.ts:712-716`, `737-748`, `760-761`).
- **It cannot learn who the token is.** `GET /api/me` answers `401` to an agent token
  (`server/src/app.ts:405-407`).
- **It reads one team only.** An agent token works only for the team that the server is configured
  for. The paths `/api/orgs/<slug>/…` accept the token only for that same team. They give the same
  data as `/api/…`, so the connector does not use them.
- **It gets no push.** Lumberyard sends no webhooks. The connector has no `WebhookSpec`.
- **It cannot ask for changes only.** The lists have no `since` filter and no pages.
- **It cannot see a delete of a thread or a note.** Lumberyard cannot delete them.

`src/skipped.ts` has one entry for each route and each write, with the reason. A key that starts
with `dovetail:` names a write that has no HTTP route.

## Mirror

| Type       | Shared type | Scope       | Notes                                                   |
| ---------- | ----------- | ----------- | ------------------------------------------------------- |
| `thread`   | `thread`    | the page id | `resolved` is true only for the state `resolved`.       |
| `comment`  | `message`   | the page id | A deleted comment stays, with `deleted: true`, no text. |
| `document` | `work-item` | the project | Kind `note`. The record has no note text.               |
| `user`     | `person`    | none        | An id that starts with `agent:` is a bot.               |

A note is a work item because it has a real workflow. The status maps as follows: `draft` is
`open`, `in-review` is `in-progress`, `current` is `done`, `superseded` is `cancelled`.

A thread with the state `outdated` is not resolved. Its text is gone from the page, but the
question is open.

**The scope is a label, not a permission of Lumberyard.** Lumberyard gives access by the role of a
member in the team, not by page or by project. The agent token reads everything in the team. The
host app decides what each of its users can see.

## Sync

| Resource    | Reads                | Types                       |
| ----------- | -------------------- | --------------------------- |
| `threads`   | `GET /api/threads`   | `thread`, `comment`, `user` |
| `documents` | `GET /api/documents` | `document`, `user`          |

Each poll reads the full list. One poll of `threads` returns every thread and every comment of the
team. One poll of `documents` returns every note. The cost of a poll grows with the team.

The default interval is 300 seconds. Change it with `createLumberyard({ pollSeconds })`. A change
in Lumberyard shows in the mirror after one interval at most.

## References

The connector finds these links in text:

- `<app>/<org>/p/<page id>?thread=<thread id>` points at a `thread`.
- `<app>/<org>/notes/<note id>` points at a `document`.

The `<org>` part is optional. A page link with no `thread` matches nothing, because a page is not
a record of the mirror.

A reference cannot read the settings of a connection. So give the app URLs to the factory:

```ts
import { createLumberyard } from '@biscuit-ts/lumberyard'

export const lumberyard = createLumberyard({ appUrls: ['https://kb.example.com'] })
```

The default is `https://lumberyard.ember-workbench.dev`. The Lumberyard contract calls that URL
"planned".

## Tests

`pnpm --filter @biscuit-ts/lumberyard test` runs the conformance suite and the package tests. No
test calls a real server. `tests/fake-lumberyard.ts` names the source of each fixture.

The suite checks the answers of the two contract routes against `contract/openapi.json`. The test
changes one schema: `UserLink.data` can be `null`. The server writes `null` for a thread that
nobody resolved, and the contract does not allow it.
