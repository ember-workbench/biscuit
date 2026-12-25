# @biscuit-ts/dovetail

Live updates of the Biscuit mirror through [Dovetail](https://ember-workbench.dev/dovetail/)
(FR-11). When a mirrored record changes, each open tab that joined its room gets the change.

- `liveMirror`: sends each change of the mirror to the store feed of Dovetail rooms.
- `authorizeRoom`: the `authorize` hook of the Dovetail server, for Biscuit rooms.
- `@biscuit-ts/dovetail/names`: room names and resource types, for the server and the browser.

```ts
import { authorizeRoom, liveMirror } from '@biscuit-ts/dovetail'
import { roomName, resourceType } from '@biscuit-ts/dovetail/names'
```

`@biscuit-ts/core` and `@dovetail-ts/server` (2.0.1 or later) are peer dependencies.

## How it works

Dovetail has no generic notice API. Its primitive is the JSON:API store feed of a room:

- `server.publish(room, document)` upserts the resources of a document for each member.
- `server.remove(room, ref)` deletes one resource for each member.
- A browser client calls `dovetail.subscribe(owner, room)`. A `storeSink(store)` puts the ops
  in the WarpDrive store.

So this package turns each `StoredRecord` into JSON:API resources and publishes them.

## Set it up

### One process

```ts
import { createBiscuit } from '@biscuit-ts/core'
import { createDovetailServer, listen } from '@dovetail-ts/server'
import { authorizeRoom, liveMirror } from '@biscuit-ts/dovetail'

const biscuit = createBiscuit({ connectors, store, secrets, policy })

const dovetail = createDovetailServer({
  authenticate: token => sessions.userOf(token), // the host app
  authorize: authorizeRoom(biscuit, {
    // No `policy` here: the hook asks the policy of the runtime, through `biscuit.visibility`.
    caller: user => ({ tenant: user.orgId, userId: user.id }),
    otherRooms: (user, room, action) => myOtherRooms(user, room, action),
  }),
})
await listen(dovetail, { port: 4100 })

const mirror = liveMirror(biscuit, dovetail)
```

### Web process and worker process

The worker writes the mirror. The web process has the clients. Give both servers one bus. The
worker server does not call `listen()`. Its `publish` goes over the bus to the web process.

```ts
// worker process
import { createDovetailServer } from '@dovetail-ts/server'
import { PostgresServerBus } from '@dovetail-ts/server/postgres'

const bus = await PostgresServerBus.open({ db, listener }) // see the Dovetail source
const dovetail = createDovetailServer({ bus })
liveMirror(biscuit, dovetail)
```

A test of this package proves the relay with two servers on a `MemoryServerBus`. No test here
runs `PostgresServerBus`. The Dovetail docs do not describe a server with no `listen()`.
`PostgresServerBus.open` takes `{ db, listener }`. A NOTIFY with no listener is lost.

### In the browser

```ts
import { roomName } from '@biscuit-ts/dovetail/names'

dovetail.subscribe(this, roomName(orgId, 'github', 'acme/app'))
```

## `liveMirror`

```ts
function liveMirror(
  biscuit: Pick<Biscuit, 'onChange' | 'connectors'>,
  dovetail: { publish(room, document): unknown; remove(room, ref): unknown },
  options?: LiveMirrorOptions,
): LiveMirror

interface LiveMirrorOptions {
  room?: (record: StoredRecord, tenant: string, connection: Connection) => string | string[]
  resource?: (record: StoredRecord) => JsonApiResource | JsonApiResource[]
  debounceMs?: number // default 50; 0 sends at once
  maxBatch?: number // default 200 resources in one publish
  maxBatchBytes?: number // default 256000 JSON characters in one publish
  remember?: number // default 50000 records
  onError?: (error: unknown, context: { phase; room?; tenant?; ref? }) => void
}

interface LiveMirror {
  flush(): Promise<void> // sends what waits, now
  stop(): void // stops the listener and drops what waits
  readonly stats: { published: number; removed: number; errors: number }
}
```

It subscribes with `biscuit.onChange`.

- **Rooms.** The default room of a record is `biscuit/<tenant>/<connector>:<scope>`. A record
  with no scope goes to `biscuit/<tenant>/<connector>:all`. Return more rooms from `room` to
  send a record to more than one.
- **Resources.** The default is the native resource. A record with a shared type also gives
  the shared resource. See [Resources](#resources).
- **Batching.** Changes wait for `debounceMs`, then go out as one `publish` for each room. The
  window is fixed: a long burst still goes out each `debounceMs`. When one record changes two
  times in the window, only the last state goes out.
- **Deletes.** Each resource of a deleted record gets a `remove` in the room of its scope. The
  change event names the scope the record had (`removed`). So a delete finds its room also
  after a restart, and it does not go to a sibling room.
- **A scope change.** A record that moves to another room is removed from its old room.
- **A resource that is gone.** When `resource` does not make a resource of a record any more, the
  resource gets a `remove`. It stays when another record of the room makes it. The mirror knows
  this from its memory (`remember`).
- **Errors.** The listener never throws and never waits for Dovetail. So a failure here cannot
  fail a sync. `onError` gets each failure. When a batch fails, each resource is sent alone, so
  one bad resource does not stop the others.

Limits:

- The mirror also remembers where each record went, in memory (`remember`). It needs the memory
  in two cases: a `room` option of your own (it maps a whole record, and a delete has only the
  scope), and a change event with no `removed` list. In these cases, after a restart, a delete
  goes to the `all` room and to each room of the connector that this process sent to. A client
  in another room keeps the deleted record until it loads again.
- A record that changes its scope while the process is down stays in its old room until a
  client loads again. The mirror learns the old room from its memory only.
- Dovetail refuses a room name, a type or an id longer than 256 characters. `onError` gets it.
- Nothing is kept when Dovetail is down. A client that joins later gets the feed history of
  Dovetail only. Load the first state with a Biscuit query.

## `authorizeRoom`

```ts
function authorizeRoom<U>(
  biscuit: Pick<Biscuit, 'mode' | 'store' | 'connectors'> & Partial<Pick<Biscuit, 'visibility'>>,
  options: {
    caller: (user: U) => Caller | undefined | Promise<Caller | undefined>
    policy?: Pick<Policy, 'filterQuery'>
    otherRooms?: (
      user: U | null,
      room: string,
      action: 'join' | 'write',
    ) => boolean | Promise<boolean>
    onError?: (error: unknown) => void
  },
): (user: U | null, room: string, action: 'join' | 'write') => Promise<boolean>
```

Dovetail calls the hook with the action `join` or `write`. For a Biscuit room:

- `write` is always refused. Only the server publishes to a Biscuit room.
- `join` is refused with no user, with no caller, and for a room name that `roomName` did not
  write.
- `join` is refused when the tenant of the caller is not the tenant of the room.
- Then the policy decides. The hook calls `biscuit.visibility({ connectors: [connector] },
caller)`. That is the decision a query of this caller gets, from the policy of
  `createBiscuit`. With the `policy` option, the hook calls `policy.filterQuery` of that object
  instead. The answer decides:
  - `'refuse'` refuses.
  - `scopes` with no entry for the connector refuses. `'all'` allows each room of the
    connector. A list allows the rooms of these scopes. The `all` room needs `'all'`.
  - `connections` allows the room only when it names each connection of the connector in the
    tenant. A room holds the records of each connection.
- With no policy in the runtime and no `policy` option, a join is refused. In `development`
  mode, a caller of the tenant can join.
- An error of a hook is a refusal.

A room that is not a Biscuit room goes to `otherRooms`. With no `otherRooms`, it is refused.

The tenant must come from the session of the host app. Do not read it from the client.

The default rooms follow `Visibility.scopes`. A policy that filters in another way needs its
own `room` function and its own `authorize` hook.

## Names

`@biscuit-ts/dovetail/names` has no import. A browser bundle can use it. `@biscuit-ts/millwork`
and the Ember addon must use the same functions, so each side has the same names.

```ts
roomName('org-1', 'github', 'acme/app') // 'biscuit/org-1/github:acme%2Fapp'
roomName('org-1', 'github') // 'biscuit/org-1/github:all'
parseRoomName('biscuit/org-1/github:acme%2Fapp') // { tenant, connector, scope }
isBiscuitRoom(room)

resourceType('github', 'pull_request') // 'biscuit-github-pull-request'
sharedResourceType('work-item') // 'biscuit-work-item'
SHARED_RESOURCE_TYPES // the six shared types
SHARED_OPTIONAL_FIELDS['person'] // ['handle', 'email', 'avatarUrl', 'bot']
SHARED_REQUIRED_FIELDS['person'] // ['name']
resourceId(record) // the id in the service
sharedResourceId(record) // 'github:pull_request:42'
parseSharedResourceId('github:pull_request:42') // { connector, type, id }
attributeName('id') // 'nativeId'
dasherize('pullRequest') // 'pull-request'
```

Each part of a room name is URL-encoded, so `/` and `:` only separate the parts.
`parseRoomName` returns `undefined` for each other spelling: one room has one name.

## Resources

```ts
nativeResource(record) // { type, id, attributes }
sharedResource(record) // the same for the shared record, or undefined
defaultResources(record) // [native] or [native, shared]
```

The native resource of a GitHub pull request:

```json
{
  "type": "biscuit-github-pull-request",
  "id": "42",
  "attributes": {
    "nativeId": 42,
    "number": 7,
    "state": "open",
    "url": "https://github.com/acme/app/pull/7",
    "title": "Fix the build",
    "updatedAt": "2026-12-11T10:00:00.000Z"
  }
}
```

- The attributes are the native data. Then `url`, `title` and `updatedAt` of the record replace
  a native field of the same name.
- JSON:API has no attribute with the name `id` or `type`. A native `id` becomes `nativeId`. A
  native `type` becomes `nativeType`.
- Native data that is not an object goes in the attribute `value`.

The shared resource has the type `biscuit-<shared type>` and the id
`<connector>:<native type>:<id>`. Its attributes are the fields of the shared record, plus
`url`, `title`, `updatedAt`, `connector`, `nativeType` and `nativeId`. A ref (`author`, `repo`)
is an attribute with `connector`, `type` and `id`. It is not a JSON:API relationship.

An optional field of the shared type that the record does not have is sent as `null`.
`SHARED_OPTIONAL_FIELDS` lists these fields for each shared type. A client that merges a pushed
resource (WarpDrive) then clears a field that the record lost. `url`, `title` and `updatedAt`
of the record are not in the list: an absent one is left out. The native resource has no such
list, so a native field that goes away keeps its old value in a client that merges.

No token is in a resource: a `StoredRecord` has none.
