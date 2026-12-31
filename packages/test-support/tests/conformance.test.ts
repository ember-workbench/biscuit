import { randomUUID } from 'node:crypto'
import {
  BiscuitError,
  defineAction,
  restAction,
  type AuthContext,
  type Connector,
  type WebhookRequest,
} from '@biscuit-ts/core'
import { describe, expect, it } from 'vitest'
import { connectorConformance } from '../src/conformance.js'
import {
  FAKE_ACCESS_TOKEN,
  runConformance,
  signWebhook,
  type CheckId,
  type ConformanceOptions,
  type Problem,
} from '../src/index.js'
import { ITEMS, options, toRecord, WEBHOOK_SECRET, widgets, type Item } from './widgets.js'

// The good connector passes the whole suite, as real vitest tests.
connectorConformance(widgets(), options())

async function failures(
  connector: Connector,
  over: Partial<ConformanceOptions> = {},
): Promise<{ ids: CheckId[]; problems: Problem[]; text: string }> {
  const results = await runConformance(connector, options(over))
  const problems = results.flatMap(result => result.problems)
  return {
    ids: results.filter(result => result.problems.length > 0).map(result => result.id),
    problems,
    text: problems
      .map(problem => `${problem.check} | ${problem.subject} | ${problem.message}`)
      .join('\n'),
  }
}

const readAction = (name: string) =>
  defineAction({
    name,
    connector: 'widgets',
    title: 'A hand-written action',
    description: 'A hand-written action for the self-test.',
    risk: 'read',
    input: { type: 'object' },
    run: async () => ({}),
  })

describe('the suite on the good connector', () => {
  it('runs each check and finds nothing', async () => {
    const results = await runConformance(widgets(), options())
    expect(results.filter(result => result.problems.length > 0)).toEqual([])
    expect(results.filter(result => result.skipped !== undefined).map(result => result.id)).toEqual(
      [],
    )
    expect(results).toHaveLength(20)
  })

  it('skips the checks that do not apply', async () => {
    const bare = widgets(parts => {
      parts.webhooks = undefined
      parts.sync = []
      parts.references = []
      parts.auth = parts.auth.filter(spec => spec.type === 'token')
    })
    const results = await runConformance(bare, {
      ...options(),
      schemaOperations: undefined,
      referenceSamples: undefined,
    })
    expect(results.filter(result => result.skipped !== undefined).map(result => result.id)).toEqual(
      [
        'parity',
        'auth.oauth',
        'webhooks.signature',
        'webhooks.delivery',
        'webhooks.changes',
        'sync.pull',
        'sync.resume',
        'sync.fetch',
        'references.pattern',
        'references.samples',
      ],
    )
    expect(results.flatMap(result => result.problems)).toEqual([])
  })
})

describe('each broken connector fails the right check', () => {
  it('define: a reference pattern with no g flag', async () => {
    const out = await failures(
      widgets(parts => {
        parts.references = [{ pattern: /WID-(\d+)/, resolve: () => undefined }]
      }),
      { referenceSamples: undefined },
    )
    expect(out.ids).toEqual(['define', 'references.pattern'])
    expect(out.text).toContain('`g` flag')
  })

  it('actions.names: a name with no connector prefix, and a duplicate', async () => {
    const out = await failures(
      widgets(parts => {
        parts.actions.push(
          { ...readAction('widgets.items.peek'), name: 'gadgets.items.peek' },
          parts.actions[0] as never,
        )
      }),
    )
    expect(out.ids).toEqual(['define', 'actions.names'])
    expect(out.text).toContain('gadgets.items.peek | the name must start with "widgets."')
    expect(out.text).toContain('widgets.items.list | the name is used two times')
  })

  it('actions.meta: a description that is too short', async () => {
    const out = await failures(
      widgets(parts => {
        parts.actions.push({ ...readAction('widgets.items.peek'), description: 'Peek.' })
      }),
    )
    expect(out.ids).toEqual(['actions.meta'])
    expect(out.problems[0]?.subject).toBe('widgets.items.peek')
  })

  it('actions.input: a $ref that does not resolve, and an input that is not an object', async () => {
    const out = await failures(
      widgets(parts => {
        parts.actions.push(
          {
            ...readAction('widgets.items.peek'),
            input: { type: 'object', properties: { a: { $ref: '#/$defs/missing' } } },
          },
          { ...readAction('widgets.items.poke'), input: { type: 'string' } },
        )
      }),
    )
    expect(out.ids).toEqual(['actions.input'])
    expect(out.text).toContain('widgets.items.peek | input schema: /properties/a/$ref')
    expect(out.text).toContain("widgets.items.poke | `input` must have `type: 'object'`")
  })

  it('actions.risk: a POST that is labelled read', async () => {
    const out = await failures(widgets(), { readExceptions: [] })
    expect(out.ids).toEqual(['actions.risk'])
    expect(out.text).toContain('widgets.items.search | the risk is `read` but the method is POST')
  })

  it('actions.risk: a GraphQL mutation and a delete that are labelled read', async () => {
    const out = await failures(
      widgets(parts => {
        parts.actions.push(
          readAction('widgets.items.removeAll'),
          readAction('widgets.notes.purge'),
          {
            ...readAction('widgets.graph.close'),
            ...{ kind: 'graphql', operationType: 'mutation' },
          },
        )
      }),
    )
    expect(out.ids).toEqual(['actions.risk'])
    expect(out.problems.map(problem => problem.subject)).toEqual([
      'widgets.items.removeAll',
      'widgets.notes.purge',
      'widgets.graph.close',
    ])
  })

  it('parity: a schema operation with no action', async () => {
    const out = await failures(
      widgets(parts => {
        parts.skipped = { exportItems: ' ' }
      }),
      { schemaOperations: ['listItems', 'archiveItem', 'exportItems', 'mergeItems'] },
    )
    expect(out.ids).toEqual(['parity'])
    expect(out.problems.map(problem => problem.subject).sort()).toEqual([
      'archiveItem',
      'exportItems',
      'mergeItems',
    ])
  })

  it('auth.specs: an OAuth spec that does not list its secrets', async () => {
    const out = await failures(
      widgets(parts => {
        parts.auth[0] = { ...parts.auth[0], secrets: [] } as never
      }),
    )
    expect(out.ids).toEqual(['auth.specs'])
    expect(out.text).toContain('auth[0] (oauth2)')
  })

  it('auth.oauth: identify returns no account', async () => {
    const out = await failures(
      widgets(parts => {
        parts.auth[0] = { ...parts.auth[0], identify: async () => ({ account: '' }) } as never
      }),
    )
    expect(out.ids).toEqual(['auth.oauth'])
    expect(out.text).toContain('auth[0] (oauth2) | the round trip failed')
    expect(out.text).toContain('could not read the account')
  })

  it('auth.oauth and auth.token: identify copies the token into meta', async () => {
    const leak = async (_context: unknown, token: Record<string, unknown>) => ({
      account: 'acct-1',
      meta: { token: String(token.access_token ?? token.accessToken) },
    })
    const out = await failures(
      widgets(parts => {
        parts.auth = parts.auth.map(spec => ({ ...spec, identify: leak }) as never)
      }),
    )
    expect(out.ids).toEqual(['auth.oauth', 'auth.token'])
    expect(out.text).toContain('the connection holds a token')
    expect(out.text).not.toContain(FAKE_ACCESS_TOKEN)
  })

  it('http.origin: an action sends the credentials to another origin', async () => {
    const out = await failures(
      widgets(parts => {
        parts.actions.push({
          ...readAction('widgets.files.peek'),
          async run(context) {
            return (
              await context.http.request({ url: 'https://cdn.widgets.test/file', auth: true })
            ).data
          },
        })
      }),
      {
        actionSamples: { 'widgets.files.peek': {} },
        routes: service => {
          options().routes?.(service)
          service.on('GET', 'https://cdn.widgets.test/file', { ok: true })
        },
      },
    )
    expect(out.ids).toEqual(['http.origin', 'http.leak'])
    expect(out.text).toContain('credentials went to another origin: GET https://cdn.widgets.test')
    // The same connector passes when the origin is allowed.
    const allowed = await failures(
      widgets(parts => {
        parts.actions.push({
          ...readAction('widgets.files.peek'),
          async run(context) {
            return (
              await context.http.request({ url: 'https://cdn.widgets.test/file', auth: true })
            ).data
          },
        })
      }),
      {
        actionSamples: { 'widgets.files.peek': {} },
        authOrigins: ['https://cdn.widgets.test'],
        routes: service => {
          options().routes?.(service)
          service.on('GET', 'https://cdn.widgets.test/file', { ok: true })
        },
      },
    )
    expect(allowed.ids).toEqual([])
  })

  it('http.refresh: a refresh that does not work', async () => {
    const out = await failures(
      widgets(parts => {
        parts.auth[0] = {
          ...parts.auth[0],
          refresh: async () => {
            throw new Error('no refresh here')
          },
        } as never
      }),
    )
    expect(out.ids).toEqual(['http.refresh'])
    expect(out.text).toContain('a 401 was not repaired by a refresh')
  })

  it('http.leak: an output and an error that hold the token', async () => {
    const out = await failures(
      widgets(parts => {
        parts.actions.push(
          {
            ...readAction('widgets.debug.headers'),
            async run(context) {
              const response = await context.http.request({ url: '/debug' })
              return response.data
            },
          },
          {
            ...readAction('widgets.debug.raw'),
            async run(context) {
              try {
                return await context.http.request({ url: '/me' })
              } catch (error) {
                // A bad connector: it reads the response headers into its own error.
                throw new BiscuitError('UPSTREAM', `Failed: ${JSON.stringify(error)}`, {
                  details: { echoed: String((error as BiscuitError).details) },
                  cause: new Error(String(context.connection.meta.note)),
                })
              }
            },
          },
        )
      }),
      {
        actionSamples: { 'widgets.debug.headers': {}, 'widgets.debug.raw': {} },
        connection: { meta: { note: `debug ${FAKE_ACCESS_TOKEN}` } },
        routes: service => {
          options().routes?.(service)
          service.on('GET', '/debug', request => ({ sent: request.headers.get('authorization') }))
        },
      },
    )
    expect(out.ids).toEqual(['http.leak'])
    expect(out.text).toContain('widgets.debug.headers | the output holds a token')
    expect(out.text).toContain('widgets.debug.raw | the error holds a token')
    expect(out.text).not.toContain(FAKE_ACCESS_TOKEN)
  })

  it('webhooks.signature: verify accepts everything', async () => {
    const out = await failures(
      widgets(parts => {
        parts.webhooks = { ...(parts.webhooks as object), verify: async () => undefined } as never
      }),
    )
    expect(out.ids).toEqual(['webhooks.signature'])
    expect(out.text).toContain('a tampered body was accepted')
    expect(out.text).toContain('a signature made with another secret was accepted')
    expect(out.text).toContain('a request with no x-hub-signature-256 header was accepted')
  })

  it('webhooks.signature: a missing header gives the wrong error', async () => {
    const out = await failures(
      widgets(parts => {
        const good = parts.webhooks
        parts.webhooks = {
          ...(good as object),
          async verify(request: WebhookRequest, context: AuthContext) {
            // A TypeError when the header is missing.
            ;(request.headers['x-hub-signature-256'] as string).toLowerCase()
            return good?.verify(request, context)
          },
        } as never
      }),
    )
    expect(out.ids).toEqual(['webhooks.signature'])
    expect(out.text).toMatch(
      /no x-hub-signature-256 header must give WEBHOOK_SIGNATURE, got TypeError/,
    )
  })

  it('webhooks.signature: a Slack scheme that does not check the age', async () => {
    const slack = (strict: boolean) =>
      widgets(parts => {
        parts.webhooks = {
          ...(parts.webhooks as object),
          async verify(request: WebhookRequest, context: AuthContext) {
            const secret = await context.secret('webhookSecret')
            const ts = request.headers['x-slack-request-timestamp'] ?? ''
            const wanted = signWebhook('slack', {
              secret,
              body: request.rawBody,
              timestamp: new Date(Number(ts) * 1000),
            }).headers['x-slack-signature']
            const old = Math.abs(Date.now() / 1000 - Number(ts)) > 300
            if (request.headers['x-slack-signature'] !== wanted || (strict && old)) {
              throw new BiscuitError('WEBHOOK_SIGNATURE', 'The signature does not match.')
            }
          },
        } as never
      })
    const webhook = { scheme: 'slack', secret: WEBHOOK_SECRET } as const
    expect((await failures(slack(true), { webhook })).ids).toEqual([])
    const out = await failures(slack(false), { webhook })
    expect(out.ids).toEqual(['webhooks.signature'])
    expect(out.text).toContain('a stale timestamp was accepted')
  })

  it('webhooks.delivery: a delivery id that changes', async () => {
    const out = await failures(
      widgets(parts => {
        parts.webhooks = { ...(parts.webhooks as object), deliveryId: () => randomUUID() } as never
      }),
    )
    expect(out.ids).toEqual(['webhooks.delivery'])
    expect(out.problems[0]?.subject).toBe('webhook fixture "item.updated"')
  })

  it('webhooks.changes: a change of another connector with a bad date', async () => {
    const out = await failures(
      widgets(parts => {
        parts.webhooks = {
          ...(parts.webhooks as object),
          async changes(request: { rawBody: string }) {
            const { item } = JSON.parse(request.rawBody) as { item: Item }
            return [
              { op: 'upsert', record: { ...toRecord(item), updatedAt: '12/01/2026' } },
              { op: 'delete', ref: { connector: 'gadgets', type: 'item', id: '1' } },
            ]
          },
        } as never
      }),
    )
    expect(out.ids).toEqual(['webhooks.changes'])
    expect(out.text).toContain('upsert item/1: `updatedAt` must be an ISO time')
    expect(out.text).toContain('delete item/1: `ref.connector` must be "widgets"')
  })

  const brokenSync = (pull: (cursor: string | undefined, good: never) => unknown) =>
    widgets(parts => {
      const good = parts.sync[0]
      parts.sync = [
        {
          ...(good as object),
          pull: (context: never, cursor: string | undefined) =>
            pull(cursor, good?.pull(context, cursor) as never),
        } as never,
      ]
    })

  it('sync.pull: a pull that never ends', async () => {
    const out = await failures(
      brokenSync(async (_cursor, good) => ({ ...(await (good as Promise<object>)), done: false })),
      { sync: { items: { maxPages: 8 } } },
    )
    expect(out.ids).toContain('sync.pull')
    expect(out.text).toContain(
      'sync resource "items" | `pull` did not reach `done: true` in 8 pages',
    )
  })

  it('sync.pull: records with no shared record, no text and a bad type', async () => {
    const out = await failures(
      brokenSync(async (_cursor, good) => {
        const page = await (good as Promise<{ changes: { record: object }[] }>)
        return {
          ...page,
          changes: page.changes.map((change, index) => ({
            op: 'upsert',
            record:
              index === 0
                ? { ...change.record, shared: undefined, text: '' }
                : { ...change.record, type: 'note' },
          })),
        }
      }),
      { sync: { items: { refetch: false } } },
    )
    expect(out.ids).toEqual(['sync.pull'])
    expect(out.text).toContain(
      "declares `shared: 'work-item'`, but the record has no shared record",
    )
    expect(out.text).toContain('`text` is missing: the type "item" is searchable')
    expect(out.text).toContain('`type` "note" is not one of item')
  })

  it('sync.resume: a pull that ignores its cursor', async () => {
    let calls = 0
    const out = await failures(
      widgets(parts => {
        const good = parts.sync[0]
        parts.sync = [
          {
            ...(good as object),
            name: 'items',
            types: ['item'],
            // It keeps its own position and does not read the cursor.
            async pull() {
              const start = calls * 2
              calls += 1
              const slice = ITEMS.slice(start, start + 2)
              const done = start + 2 >= ITEMS.length
              if (done) calls = 0
              return {
                changes: slice.map(item => ({ op: 'upsert', record: toRecord(item) })),
                ...(done ? {} : { cursor: `cursor-${start + 2}` }),
                done,
              }
            },
          } as never,
        ]
      }),
      { sync: { items: { refetch: false } } },
    )
    expect(out.ids).toEqual(['sync.resume'])
    expect(out.text).toContain('the cursor is ignored')
  })

  it('sync.resume: one page with no `singlePage`', async () => {
    const one = brokenSync(async () => ({
      changes: ITEMS.map(item => ({ op: 'upsert', record: toRecord(item) })),
      done: true,
    }))
    expect((await failures(one)).ids).toEqual(['sync.resume'])
    expect((await failures(one, { sync: { items: { singlePage: true } } })).ids).toEqual([])
  })

  it('sync.fetch: fetch returns another record', async () => {
    const out = await failures(
      widgets(parts => {
        parts.sync = [
          { ...(parts.sync[0] as object), fetch: async () => toRecord(ITEMS[4] as Item) } as never,
        ]
      }),
    )
    expect(out.ids).toEqual(['sync.fetch'])
    expect(out.text).toContain('`fetch` of item/1 returned item/5')
  })

  it('references.pattern: a pattern that backtracks without end', async () => {
    const out = await failures(
      widgets(parts => {
        // Only this pattern: the time box includes the start of the worker, so on a busy
        // machine a good pattern can miss a short one. This pattern misses each one.
        parts.references = []
        parts.references.push({ pattern: /(a+)+$/g, resolve: () => undefined })
      }),
      { referenceTimeoutMs: 400, referenceSamples: [] },
    )
    expect(out.ids).toEqual(['references.pattern'])
    expect(out.problems.map(problem => problem.subject)).toEqual(['references[0] /(a+)+$/g'])
  })

  it('references.samples: a sample that resolves to the wrong ref', async () => {
    const out = await failures(
      widgets(parts => {
        parts.references[0] = {
          pattern: /https:\/\/widgets\.test\/(?:items|users)\/(\d+)/g,
          resolve: match => ({ connector: 'widgets', type: 'note', id: String(match[1]) }),
        }
      }),
    )
    expect(out.ids).toEqual(['references.samples'])
    expect(out.text).toContain('expected item/42, got note/42')
    expect(out.text).toContain('expected no ref, got note/42')
  })

  it('a missing route fails the check that needs it', async () => {
    const none = await failures(widgets(), { routes: () => undefined, actionSamples: {} })
    expect(none.ids).toEqual(expect.arrayContaining(['auth.oauth', 'auth.token', 'sync.pull']))
    expect(none.text).toContain(
      'the fake service has no route for GET https://api.widgets.test/v1/items',
    )
  })

  it('a restAction built from a manifest keeps the fields the suite reads', () => {
    const action = restAction({
      kind: 'rest',
      name: 'widgets.items.poke',
      connector: 'widgets',
      title: 'Poke',
      description: 'Pokes an item.',
      risk: 'read',
      method: 'PATCH',
      path: '/items/{id}',
      params: { id: 'path' },
      input: { type: 'object' },
    })
    expect(action.method).toBe('PATCH')
  })
})
