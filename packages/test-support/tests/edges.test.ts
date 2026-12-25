// One case for each small branch of the checks: what is wrong, and the message for it.
import { BiscuitError, defineAction, type Connector } from '@biscuit-ts/core'
import { describe, expect, it } from 'vitest'
import {
  changeProblems,
  describeChange,
  FAKE_ACCESS_TOKEN,
  FAKE_REFRESHED_TOKEN,
  fakeService,
  fixture,
  formatProblems,
  graphqlErrors,
  harness,
  holdsSecret,
  parseGraphqlOperation,
  pathMatcher,
  recordProblems,
  relayPages,
  reply,
  runConformance,
  type CheckId,
  type ConformanceOptions,
} from '../src/index.js'
import {
  BASE,
  event,
  ITEMS,
  options,
  routes,
  toRecord,
  WEBHOOK_SECRET,
  widgets,
} from './widgets.js'

type Patch = NonNullable<Parameters<typeof widgets>[0]>
type Parts = Parameters<Patch>[0]

/** The problems of one check, as `subject | message`. */
async function problems(
  id: CheckId,
  patch: Patch = () => undefined,
  over: Partial<ConformanceOptions> = {},
  change: (connector: Connector) => Connector = connector => connector,
): Promise<string[]> {
  const skip = (['references.pattern'] as CheckId[]).filter(other => other !== id)
  const results = await runConformance(change(widgets(patch)), { ...options({ skip }), ...over })
  return (results.find(result => result.id === id)?.problems ?? []).map(
    ({ subject, message }) => `${subject} | ${message}`,
  )
}

const action = (name: string, over: object = {}) =>
  ({
    ...defineAction({
      name: 'widgets.x.y',
      connector: 'widgets',
      title: 'A hand-written action',
      description: 'A hand-written action for the self-test.',
      risk: 'read',
      input: { type: 'object' },
      run: async () => ({}),
    }),
    name,
    ...over,
  }) as Parts['actions'][number]

const auth = (index: number, over: object): Patch => {
  return parts => {
    parts.auth[index] = { ...parts.auth[index], ...over } as never
  }
}
const hooks = (over: object): Patch => {
  return parts => {
    parts.webhooks = { ...parts.webhooks, ...over } as never
  }
}
const sync = (over: (old: Parts['sync'][number]) => object): Patch => {
  return parts => {
    const old = parts.sync[0]!
    parts.sync[0] = { ...old, ...over(old) }
  }
}
const custom = (over: object = {}): Patch => {
  return parts => {
    const complete = async () => ({
      identity: { account: 'acct-1' },
      credentials: { accessToken: 'custom-token' },
    })
    parts.auth.push({ type: 'custom', kind: 'install', secrets: [], complete, ...over } as never)
  }
}

describe('the static checks', () => {
  it('actions.names: each bad name', async () => {
    const found = await problems(
      'actions.names',
      parts => {
        parts.actions = [action('Bad'), action('widgets.a.b', { connector: 'q' })]
        parts.types = [
          { name: 'item', title: 'A' },
          { name: 'item', title: 'B' },
        ]
      },
      {},
      connector => ({ ...connector, id: 'Widgets' }),
    )
    expect(found).toEqual([
      'Widgets | the connector id must be lower case letters, digits, "-" or "_"',
      'Bad | the name is not well-formed: use <connector>.<group>.<verb>',
      'widgets.a.b | `connector` is "q", not "Widgets"',
      'widgets.a.b | the name must start with "Widgets."',
      'type item | the type name is used two times',
    ])
  })

  it('actions.meta: each bad text', async () => {
    const found = await problems('actions.meta', parts => {
      parts.actions = [
        action('widgets.a.a', { title: ' ' }),
        action('widgets.a.b', { description: ' A hand-written action ' }),
        action('widgets.a.c', { risk: 'zz' }),
      ]
    })
    expect(found).toEqual([
      'widgets.a.a | the title is missing',
      'widgets.a.b | the description only repeats the title',
      'widgets.a.c | the risk "zz" is not read, write, destructive or public',
    ])
  })

  it.each<[string, object, string[]]>([
    [
      'types',
      { type: 'object', not: { type: ['string', 'zz', 1] } },
      ['/not/type "zz"', '/not/type 1'],
    ],
    ['required', { type: 'object', required: 'a' }, ['/required must be a list of strings']],
    ['required items', { type: 'object', required: [1] }, ['/required must be a list of strings']],
    ['enum', { type: 'object', enum: [] }, ['/enum must be a list that is not empty']],
    ['a ref', { type: 'object', $ref: 'http://x' }, ['/$ref "http://x" points outside']],
    ['maps', { type: 'object', properties: [] }, ['/properties must be an object']],
    ['lists', { type: 'object', anyOf: {} }, ['/anyOf must be a list']],
    ['children', { type: 'object', allOf: [true, 1] }, ['/allOf/1 is not a schema object']],
    [
      'one id two times',
      { type: 'object', allOf: [{ $id: 'a' }, { $id: 'a' }] },
      ['the schema does not compile'],
    ],
    [
      'the first five',
      { type: 'object', oneOf: [1, 2, 3, 4, 5, 6] },
      [0, 1, 2, 3, 4].map(index => `/oneOf/${index} is not a schema object`),
    ],
  ])('actions.input: %s', async (_name, input, messages) => {
    const found = await problems('actions.input', parts => {
      parts.actions = [action('widgets.a.a', { input })]
    })
    expect(found).toHaveLength(messages.length)
    messages.forEach((message, index) => expect(found[index]).toContain(`input schema: ${message}`))
  })

  it('actions.input: refs that resolve, and no input', async () => {
    const input = {
      type: 'object',
      $defs: { 'a/b': { type: 'string' } },
      properties: { a: { $ref: '#' }, b: { $ref: '#/$defs/a~1b' }, c: { $ref: '#/prefixItems/0' } },
      prefixItems: [true],
    }
    const found = await problems('actions.input', parts => {
      parts.actions = [action('widgets.a.a', { input }), action('widgets.a.b', { input: null })]
    })
    expect(found).toEqual(['widgets.a.b | `input` must be a JSON Schema object'])
  })

  it('actions.risk: a read that a schema proves, and an exception', async () => {
    const found = await problems(
      'actions.risk',
      parts => {
        parts.actions = [
          action('widgets.a.delete', { kind: 'rest', method: 'get' }),
          action('widgets.b.delete', { kind: 'graphql', operationType: 'query' }),
          action('widgets.c.delete'),
          action('widgets.d.issue_archive', { kind: 'rest' }),
          action('widgets.e.delete', { risk: 'destructive' }),
        ]
      },
      { readExceptions: ['widgets.c.delete'] },
    )
    expect(found).toHaveLength(1)
    expect(found[0]).toContain('widgets.d.issue_archive | the name says "archive"')
  })

  it.each<[string, Patch, string]>([
    [
      'no name',
      auth(0, { secrets: [''] }),
      'auth[0] (oauth2) | `secrets` must list the secret names',
    ],
    [
      'http',
      auth(0, { tokenUrl: 'http://x' }),
      'auth[0] (oauth2) | `tokenUrl` must be an https URL',
    ],
    ['oauth2 identify', auth(0, { identify: 1 }), 'auth[0] (oauth2) | `identify` is missing'],
    ['token identify', auth(1, { identify: 1 }), 'auth[1] (token) | `identify` is missing'],
    ['complete', custom({ complete: 1 }), 'auth[2] (custom) | `complete` is missing'],
    ['no spec', parts => void (parts.auth = []), 'widgets | the connector has no auth spec'],
  ])('auth.specs: %s', async (_name, patch, message) => {
    const found = await problems('auth.specs', patch)
    expect(found).toHaveLength(1)
    expect(found[0]).toContain(message)
  })
})

describe('the auth checks', () => {
  const start = (url: string) => (connector: Connector) => ({
    ...connector,
    auth: connector.auth.map(spec =>
      spec.type === 'custom' ? { ...spec, startUrl: () => url } : spec,
    ),
  })

  it('auth.oauth: a custom spec, with a start and with none', async () => {
    const over = { customAuth: { 2: { install: '1' } } }
    expect(await problems('auth.oauth', custom(), over)).toHaveLength(1)
    expect(await problems('auth.oauth', custom(), over, start('https://x.test'))).toEqual([])
    expect(await problems('auth.oauth', custom())).toEqual([])
    const empty = async () => ({ identity: { account: 'a' }, credentials: {} })
    const none = await problems(
      'auth.oauth',
      custom({ complete: empty }),
      over,
      start('https://x.t'),
    )
    expect(none).toEqual(['auth[2] (custom) | no access token was stored after the round trip'])
  })

  it('auth.token: an account that is blank', async () => {
    const found = await problems(
      'auth.token',
      auth(1, { identify: async () => ({ account: ' ' }) }),
    )
    expect(found).toEqual(['auth[1] (token) | `identify` returned no account'])
  })
})

describe('the HTTP checks', () => {
  const authorize =
    (fn: NonNullable<Connector['authorize']>) =>
    (connector: Connector): Connector => ({ ...connector, authorize: fn })

  it('http.origin: no credentials, and credentials in the URL', async () => {
    const none = await problems(
      'http.origin',
      undefined,
      { actionSamples: {} },
      authorize(() => undefined),
    )
    expect(none).toEqual([
      'widgets HTTP client | `authorize` put no credentials on a request to the base URL',
    ])
    const inUrl = authorize(({ url }, { accessToken = '' }) =>
      url.searchParams.set('key', accessToken),
    )
    const found = await problems('http.origin', undefined, { actionSamples: {} }, inUrl)
    expect(found).toEqual([
      'widgets HTTP client | `authorize` put a credential in the URL. Use a header',
    ])
  })

  it('http.origin: a sample that fails, and a request with no route', async () => {
    const found = await problems('http.origin', undefined, {
      actionSamples: { 'widgets.items.get': { id: '77' }, 'widgets.graph.item': { id: '1' } },
      routes: service => service.on('GET', '/items/{id}', reply({}, { status: 404 })),
    })
    expect(found[0]).toContain('widgets.items.get | the sample input failed')
    expect(found.at(-1)).toBe(
      'widgets HTTP client | the fake service has no route for GraphQL Item (/graphql). Add it in `options.routes`',
    )
  })

  it('http.refresh: a refresh that does not give the new token', async () => {
    const service = (path: string) => (given: Parameters<typeof routes>[0]) => {
      routes(given)
      given.on('POST', path, { access_token: 'an-old-token' })
    }
    const found = await problems('http.refresh', undefined, {
      routes: service('https://widgets.test/oauth/token'),
    })
    expect(found).toEqual([
      'widgets HTTP client | the request after the refresh did not use the new token',
    ])
  })

  it('http.refresh: a custom spec with a refresh', async () => {
    const refresh = async () => ({ accessToken: FAKE_REFRESHED_TOKEN })
    const only: Patch = parts => {
      custom({ refresh })(parts)
      parts.auth = parts.auth.slice(1)
    }
    expect(await problems('http.refresh', only)).toEqual([])
  })
})

describe('the webhook checks', () => {
  const fixture1 = 'webhook fixture "item.updated"'

  it.each<[string, CheckId, object, string]>([
    [
      'a good signature is refused',
      'webhooks.signature',
      { verify: async () => Promise.reject(new Error('no')) },
      `${fixture1} | a good signature was refused: Error: no`,
    ],
    [
      'an id that is empty',
      'webhooks.delivery',
      { deliveryId: () => '' },
      `${fixture1} | \`deliveryId\` must return a string that is not empty, or \`undefined\``,
    ],
    [
      'an id that throws',
      'webhooks.delivery',
      {
        deliveryId: () => {
          throw new Error('no')
        },
      },
      `${fixture1} | \`deliveryId\` threw: Error: no`,
    ],
    [
      'an account that is empty',
      'webhooks.changes',
      { account: () => '' },
      `${fixture1} | \`account\` must return a string that is not empty, or \`undefined\``,
    ],
    [
      'changes that are no list',
      'webhooks.changes',
      { changes: async () => ({}) },
      `${fixture1} | \`changes\` must return a list`,
    ],
    [
      'too few changes',
      'webhooks.changes',
      { changes: async () => [] },
      `${fixture1} | \`changes\` gave 0 changes, expected 1 or more`,
    ],
    [
      'changes that throw',
      'webhooks.changes',
      { changes: async () => Promise.reject(new Error('no')) },
      `${fixture1} | the event failed: Error: no`,
    ],
    [
      'a change with a secret',
      'webhooks.changes',
      {
        changes: async () => [
          { op: 'upsert', record: { ...toRecord(ITEMS[0]!), title: WEBHOOK_SECRET } },
        ],
      },
      `${fixture1} | a change holds a token`,
    ],
  ])('%s', async (_name, id, over, message) => {
    expect((await problems(id, hooks(over)))[0]).toBe(message)
  })

  it('no account and a challenge are good', async () => {
    const challenge = { response: { status: 200, body: 'ok' } }
    expect(await problems('webhooks.changes', hooks({ verify: async () => challenge }))).toEqual([])
  })

  it('no deliveryId is good', async () => {
    expect(await problems('webhooks.delivery', hooks({ deliveryId: undefined }))).toEqual([])
  })

  it('an error of verify that holds the secret', async () => {
    const good = widgets().webhooks!
    const verify: typeof good.verify = async (request, context) => {
      try {
        return await good.verify(request, context)
      } catch {
        throw new BiscuitError('WEBHOOK_SIGNATURE', `Expected ${WEBHOOK_SECRET}`)
      }
    }
    const found = await problems('webhooks.signature', hooks({ verify }))
    expect(found[0]).toBe(`${fixture1} | the error for a tampered body holds a secret`)
  })

  it('no options for the webhooks', async () => {
    const over = { webhookFixtures: [] }
    for (const id of ['webhooks.signature', 'webhooks.delivery', 'webhooks.changes'] as const) {
      const found = await problems(id, undefined, over)
      expect(found).toHaveLength(1)
      expect(found[0]).toContain('widgets webhooks | the connector has `webhooks`: pass')
    }
  })

  it('an own scheme with no signature header', async () => {
    const webhook = {
      scheme: ({ secret }: { secret: string }) => ({ 'X-Key': secret }),
      secret: WEBHOOK_SECRET,
    }
    const verify = async (request: { headers: Record<string, string> }) => {
      if (request.headers['x-key'] !== WEBHOOK_SECRET) {
        throw new BiscuitError('WEBHOOK_SIGNATURE', 'no')
      }
    }
    const found = await problems('webhooks.signature', hooks({ verify }), { webhook })
    expect(found).toContain(
      `${fixture1} | pass \`webhook.signatureHeader\`, so the suite can remove the header`,
    )
  })

  it('Slack: an id that changes with the signature', async () => {
    const verify = async () => undefined
    const deliveryId = (request: { headers: Record<string, string> }) =>
      request.headers['x-slack-signature']
    const webhook = { scheme: 'slack', secret: WEBHOOK_SECRET } as const
    const found = await problems('webhooks.delivery', hooks({ verify, deliveryId }), { webhook })
    expect(found[0]).toBe(
      `${fixture1} | \`deliveryId\` changes when the service sends the event again`,
    )
  })

  it('Linear: the send time in the body, as an object and as a text', async () => {
    const body = { ...event('updated', ITEMS[0]!, 'd').body, webhookTimestamp: 5 }
    const seen: number[] = []
    const verify = async (request: { rawBody: string }) => {
      seen.push((JSON.parse(request.rawBody) as typeof body).webhookTimestamp)
    }
    await problems('webhooks.signature', hooks({ verify }), {
      webhook: { scheme: 'linear', secret: WEBHOOK_SECRET },
      webhookFixtures: [{ name: 'a', body: JSON.stringify(body) }],
    })
    const now = Date.now()
    expect(now - seen[0]!).toBeLessThan(60_000)
    // The stale request is one hour old.
    expect(seen.some(time => now - time > 3_500_000)).toBe(true)
  })
})

describe('the sync checks', () => {
  const subject = 'sync resource "items"'

  it.each<[string, CheckId, (old: Parts['sync'][number]) => object, string]>([
    [
      'a type that is not declared',
      'sync.pull',
      () => ({ types: ['item', 'ghost'] }),
      'the type "ghost" is not in `connector.types`',
    ],
    [
      'pages with a bad shape',
      'sync.pull',
      ({ pull }) => ({
        pull: async (context: Parameters<typeof pull>[0]) => ({
          ...(await pull(context, undefined)),
          cursor: 5,
          done: true,
        }),
      }),
      'page 1: `cursor` must be a string',
    ],
    [
      'no record',
      'sync.pull',
      () => ({ pull: async () => ({ changes: [], done: true }) }),
      'the fixture pages gave no record. Add fixture data in `options.routes`',
    ],
    [
      'a record with a token',
      'sync.pull',
      () => ({
        pull: async () => ({
          changes: [{ op: 'upsert', record: { ...toRecord(ITEMS[0]!), title: FAKE_ACCESS_TOKEN } }],
          done: true,
        }),
      }),
      'a record holds a token',
    ],
    [
      'a fetch that returns nothing',
      'sync.fetch',
      () => ({ fetch: async () => undefined }),
      '`fetch` returned nothing for item/1',
    ],
    [
      'a fetched record that is bad',
      'sync.fetch',
      () => ({
        fetch: async () => ({ ...toRecord(ITEMS[0]!), url: 'x', title: FAKE_ACCESS_TOKEN }),
      }),
      'fetch item/1: `url` must be an absolute http or https URL',
    ],
    [
      'no record to fetch',
      'sync.fetch',
      () => ({ pull: async () => ({ changes: [], done: true }) }),
      'no record to read again. Set `sync.<resource>.refetch` to a ref',
    ],
  ])('%s', async (_name, id, over, message) => {
    expect((await problems(id, sync(over)))[0]).toContain(`${subject} | ${message}`)
  })

  it('sync.resume: other records after a restart', async () => {
    const started = new WeakSet<object>()
    const patch = sync(({ pull }) => ({
      pull: async (...[context, cursor]: Parameters<typeof pull>) => {
        if (cursor === undefined) started.add(context)
        if (started.has(context)) return pull(context, cursor)
        return { changes: [{ op: 'delete', ref: { connector: 'widgets', type: 'item', id: 'q' } }] }
      },
    }))
    const over = { sync: { items: { maxPages: 4 } } }
    expect(await problems('sync.resume', patch, over)).toEqual([
      `${subject} | the pull from a middle cursor did not reach \`done: true\``,
      `${subject} | the pull from the cursor of page 2 missed 1 records of the later pages`,
      `${subject} | the pull from a middle cursor gave 1 records that the full pull did not give`,
    ])
  })

  it('a resource with no fetch, a given ref, and a skip', async () => {
    expect(
      await problems(
        'sync.fetch',
        sync(() => ({ fetch: undefined })),
      ),
    ).toEqual([])
    const ref = { connector: 'widgets', type: 'item', id: '77' }
    const found = await problems('sync.fetch', undefined, { sync: { items: { refetch: ref } } })
    expect(found[0]).toBe(`${subject} | \`fetch\` returned nothing for item/77`)
    const over = { sync: { items: { refetch: false as const } } }
    expect(
      await problems(
        'sync.fetch',
        sync(() => ({ fetch: async () => undefined })),
        over,
      ),
    ).toEqual([])
  })

  it('reports 20 problems of the records at most', async () => {
    const bad = Array.from({ length: 30 }, (_, index) => ({
      op: 'upsert',
      record: { ...toRecord(ITEMS[0]!), id: `x${index}`, url: 'no' },
    }))
    const found = await problems(
      'sync.pull',
      sync(() => ({ pull: async () => ({ changes: bad, done: true }) })),
    )
    expect(found).toHaveLength(20)
  })
})

describe('the reference checks', () => {
  it('references.pattern: a text, and a pattern for the empty string', async () => {
    const found = await problems(
      'references.pattern',
      parts => {
        parts.references = [
          { pattern: 'x', resolve: () => undefined },
          { pattern: /x*/g, resolve: () => undefined },
        ] as never
      },
      { referenceSamples: undefined },
    )
    expect(found).toEqual([
      'references[0] x | `pattern` must be a RegExp',
      'references[1] /x*/g | the pattern matches the empty string',
    ])
  })

  it('references.samples: nothing, another ref, and a resolve that throws', async () => {
    const ref = { connector: 'widgets', type: 'item', id: '1' }
    const referenceSamples = [
      { text: 'nothing here', ref },
      { text: 'WID-2 WID-3', ref },
    ]
    expect(await problems('references.samples', undefined, { referenceSamples })).toEqual([
      'reference sample "nothing here" | expected item/1, got nothing',
      'reference sample "WID-2 WID-3" | expected item/1, got item/2, item/3',
    ])
    const throwing: Patch = parts => {
      const resolve = () => {
        throw new Error('no')
      }
      parts.references = [{ pattern: /WID/g, resolve }]
    }
    expect(await problems('references.samples', throwing, { referenceSamples })).toEqual([
      'reference sample "nothing here" | expected item/1, got nothing',
      'reference sample "WID-2 WID-3" | `resolve` threw: Error: no',
    ])
  })
})

it('formatProblems counts the problems that it does not show', () => {
  const problem = { check: 'define', subject: 'a', message: 'b' } as const
  expect(formatProblems([problem, problem, problem], 2)).toBe('  - a: b\n  - a: b\n  … and 1 more')
  expect(formatProblems([problem])).toBe('  - a: b')
})

describe('recordProblems', () => {
  const connector = {
    id: 'w',
    types: [
      { name: 'task', title: 'Task', shared: 'work-item' as const },
      { name: 'raw', title: 'Raw' },
    ],
  }
  const ref = { connector: 'w', type: 'raw', id: '1' }
  const record = (over: object) => ({ connector: 'w', type: 'raw', id: '1', data: {}, ...over })
  const shared = (value: object) =>
    recordProblems(record({ shared: value }), connector).filter(text => text.startsWith('`shared'))
  const event1 = {
    type: 'event',
    start: '2026-01-02',
    end: '2026-01-03',
    allDay: true,
    status: 'confirmed',
    transparency: 'busy',
  }
  const task = { type: 'work-item', title: 'a', kind: 'b', state: 'open' }

  it.each<[object, string]>([
    [{ connector: 'q' }, '`connector` must be "w", got "q"'],
    [{ id: '' }, '`id` must be a string that is not empty'],
    [{ type: 'zz' }, '`type` "zz" is not in `connector.types`'],
    [{ data: undefined }, '`data` must be plain JSON'],
    [{ data: () => 1 }, '`data` must be plain JSON'],
    [{ data: { a: 1n } }, '`data` must be plain JSON'],
    [{ title: 1 }, '`title` must be a string'],
    [{ url: 'ftp://x' }, '`url` must be an absolute http or https URL'],
    [{ url: 'https://[' }, '`url` must be an absolute http or https URL'],
    [{ updatedAt: 'x' }, '`updatedAt` must be an ISO time, got "x"'],
    [{ deleted: 1 }, '`deleted` must be a boolean'],
    [{ shared: { type: 'person', name: 'a' } }, 'the type "raw" declares no shared type'],
    [
      { type: 'task', text: 'a' },
      'the type "task" declares `shared: \'work-item\'`, but the record has no',
    ],
    [{ type: 'task', shared: task }, '`text` is missing: the type "task" is searchable'],
  ])('%o', (over, message) => {
    const found = recordProblems(record(over), connector)
    expect(found).toHaveLength(1)
    expect(found[0]).toContain(message)
  })

  it('a deleted record needs no text, and a value that is not an object is no record', () => {
    expect(recordProblems(record({ type: 'task', deleted: true }), connector)).toEqual([])
    expect(recordProblems(1, connector)).toEqual(['the record is not an object'])
    expect(recordProblems(record({}), connector, { types: ['task'] })).toEqual([
      '`type` "raw" is not one of task',
    ])
    expect(recordProblems(record({}), connector, { searchableTypes: ['raw'] })).toHaveLength(1)
  })

  it.each<[object, string[]]>([
    [{ type: 'zz' }, ['`shared.type` must be person']],
    [{ type: 'repo' }, ['`shared.name` is missing']],
    [
      { type: 'message', sentAt: 'x', author: 1, thread: ref },
      ['`shared.body`', '`shared.sentAt`', '`shared.author`'],
    ],
    [{ type: 'thread', startedAt: '2026-01-02T03:04:05Z', author: ref }, []],
    [{ ...task, assignees: [ref] }, []],
    [
      { ...task, assignees: [1], state: 'q', repo: {} },
      ['`shared.state`', '`shared.repo`', '`shared.assignees`'],
    ],
    [event1, []],
    [{ ...event1, start: 'x' }, ['`shared.start` must be an ISO time']],
    [{ ...event1, start: '2026-13-41' }, ['`shared.start` must be an ISO time']],
    [
      { ...event1, end: '2026-01-02T03:04:05' },
      ['`shared.start` and `shared.end` must have', '`shared.allDay`'],
    ],
    [
      { ...event1, occurrenceId: 1, status: 1, transparency: 1 },
      ['`shared.occurrenceId`', '`shared.status`', '`shared.transparency`'],
    ],
    [
      { ...event1, calendar: 1, series: ref, organizer: 1 },
      ['`shared.calendar`', '`shared.organizer.person`'],
    ],
    [{ ...event1, attendees: [{ response: 'accepted', role: 'optional', person: ref }] }, []],
    [{ ...event1, attendees: [{ response: 'accepted', role: 'zz' }] }, ['`shared.attendees`']],
    [{ ...event1, attendees: [1] }, ['`shared.attendees`']],
    [{ ...event1, recurrence: 1 }, ['`shared.recurrence` must be an object']],
    [
      { ...event1, recurrence: { rule: 'x', dates: [1], exceptions: ['2026-01-02'] } },
      ['`shared.recurrence.rule`', '`shared.recurrence.dates`'],
    ],
  ])('shared %o', (value, messages) => {
    const found = shared(value)
    expect(found).toHaveLength(messages.length)
    messages.forEach((message, index) => expect(found[index]).toContain(message))
  })

  it('changeProblems and describeChange', () => {
    expect(changeProblems(1, connector)).toEqual(['the change is not an object'])
    expect(changeProblems({ op: 'zz' }, connector)).toEqual([
      '`op` must be upsert, delete or refetch, got "zz"',
    ])
    expect(changeProblems({ op: 'delete', ref: { ...ref, id: '' } }, connector)).toEqual([
      'a delete change needs a `ref` with connector, type and id',
    ])
    expect(
      changeProblems({ op: 'refetch', ref: { connector: 'q', type: 'zz', id: '1' } }, connector),
    ).toEqual(['`ref.connector` must be "w"', '`ref.type` "zz" is not in `connector.types`'])
    expect(describeChange(1)).toBe('change')
    expect(describeChange({ op: 'delete', ref })).toBe('delete raw/1')
  })

  it('holdsSecret: headers, a cause, a cycle, a deep value and an empty secret', () => {
    const cycle: Record<string, unknown> = {}
    cycle.self = cycle
    expect(holdsSecret(new Headers({ a: 'secret' }), ['secret'])).toBe(true)
    expect(holdsSecret(new Error('a', { cause: { b: 'secret' } }), ['secret'])).toBe(true)
    expect(holdsSecret(cycle, ['secret'])).toBe(false)
    expect(holdsSecret('abc', [''])).toBe(false)
    let deep: unknown = 'secret'
    for (let level = 0; level < 9; level += 1) deep = new Error('a', { cause: deep })
    expect(holdsSecret(deep, ['secret'])).toBe(false)
  })
})

describe('the fake service', () => {
  const send = async (
    service: ReturnType<typeof fakeService>,
    path: string,
    init?: RequestInit,
  ) => {
    const response = await service.fetch(`${BASE}${path}`, init)
    return { status: response.status, text: await response.text() }
  }

  it('reads each kind of body', async () => {
    const service = fakeService({ baseUrl: BASE })
    service.on('POST', '/x', {})
    const form = new FormData()
    form.set('a', '1')
    const bodies: BodyInit[] = [
      new URLSearchParams({ a: '1' }),
      new Blob(['blob']),
      new TextEncoder().encode('bytes'),
      form,
    ]
    for (const body of bodies) await send(service, '/x', { method: 'POST', body })
    await service.fetch(new Request(`${BASE}/x`, { method: 'POST', body: 'request' }))
    await send(service, '/x', {
      method: 'POST',
      body: '{',
      headers: { 'content-type': 'application/json' },
    })
    expect(service.requests.map(request => request.text)).toEqual([
      'a=1',
      'blob',
      'bytes',
      undefined,
      'request',
      '{',
    ])
    expect(service.requests[3]?.form?.get('a')).toBe('1')
    expect(service.requests[5]?.body).toBe('{')
  })

  it('sends each kind of answer', async () => {
    const service = fakeService({ baseUrl: BASE })
    service
      .on('GET', '/text', reply('plain', { headers: { 'content-type': 'text/plain' } }))
      .on('GET', '/none', reply({ a: 1 }, { status: 204 }))
      .on('GET', '/json', reply('text'))
      .on('GET', '/response', () => new Response('own', { status: 202 }))
      .on('GET', '/fixture', fixture({ b: 1 }))
      .on('GET', '/nothing')
    expect(await send(service, '/text')).toEqual({ status: 200, text: 'plain' })
    expect(await send(service, '/none')).toEqual({ status: 204, text: '' })
    expect(await send(service, '/json')).toEqual({ status: 200, text: '"text"' })
    expect(await send(service, '/response')).toEqual({ status: 202, text: 'own' })
    expect(await send(service, '/fixture')).toEqual({ status: 200, text: '{"b":1}' })
    expect(await send(service, '/nothing')).toEqual({ status: 204, text: '' })
    expect(await send(service, '')).toMatchObject({ status: 404 })
    expect(service.unmatched[0]?.path).toBe('/')
  })

  it('answers GraphQL with a fixture, a reply and errors, the newest route first', async () => {
    const service = fakeService({ baseUrl: BASE })
    const ask = async () =>
      (
        await send(service, '/graphql', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: 'query Me { me { id } }', operationName: 'Me' }),
        })
      ).text
    service.graphql('me', fixture({ id: '1' }))
    expect(await ask()).toBe('{"data":{"me":{"id":"1"}}}')
    service.graphql('Me', () => reply({ own: 1 }))
    expect(await ask()).toBe('{"own":1}')
    service.graphql('me', graphqlErrors('no'))
    expect(await ask()).toBe('{"data":null,"errors":[{"message":"no"}]}')
  })

  it('parseGraphqlOperation: a named operation, defaults with braces, and no field', () => {
    const query = 'query A { a } mutation B($x: X = { y: (1) }) { c: b }'
    expect(parseGraphqlOperation(query, 'B')).toEqual({
      operationType: 'mutation',
      operationName: 'B',
      field: 'b',
      responseKey: 'c',
    })
    expect(parseGraphqlOperation(query, 'C')?.field).toBe('a')
    expect(parseGraphqlOperation('query A')).toBeUndefined()
    expect(parseGraphqlOperation('{ 1 }')).toBeUndefined()
  })

  it('pathMatcher: a pattern, a rest value and a bad code', () => {
    expect(pathMatcher(/^\/a\/(?<id>\d+)/g)('/a/12')).toEqual({ id: '12' })
    expect(pathMatcher(/^\/a/)('/a')).toEqual({})
    expect(pathMatcher(/^\/a/)('/b')).toBeUndefined()
    expect(pathMatcher('/f/{path+}')('/f/a/b')).toEqual({ path: 'a/b' })
    expect(pathMatcher('/f/{path}')('/f/%zz')).toEqual({ path: '%zz' })
  })

  it('relayPages: the size of the call', async () => {
    const call = { variables: { first: 1 } } as never
    const page = relayPages([1, 2])(call, {} as never) as { nodes: number[] }
    expect(page.nodes).toEqual([1])
  })
})

describe('the OpenAPI check', () => {
  const json = (schema: unknown) => ({ content: { 'application/json': { schema } } })
  const check = async (doc: object, answer: unknown, init?: RequestInit, path = '/x') => {
    const service = fakeService({ baseUrl: BASE, openapi: { openapi: '3.0.0', ...doc } })
    service.on('*', '/x', answer as object).on('GET', '/y/{id}', answer as object)
    await service.fetch(`${BASE}${path}`, init)
    return service.violations.map(text => text.replace(/^\w+ \S+: /, ''))
  }
  const get = (responses: object, extra: object = {}) => ({
    paths: { '/x': { get: { responses, ...extra } } },
  })

  it.each<[string, unknown, unknown, number]>([
    ['nullable', { type: 'string', nullable: true }, null, 0],
    ['nullable with an enum', { type: 'string', enum: ['a'], nullable: true }, null, 0],
    ['exclusiveMinimum true', { type: 'number', minimum: 1, exclusiveMinimum: true }, 1, 1],
    ['exclusiveMinimum false', { type: 'number', minimum: 1, exclusiveMinimum: false }, 1, 0],
    ['exclusiveMaximum true', { type: 'number', maximum: 1, exclusiveMaximum: true }, 1, 1],
    ['a list of schemas', { allOf: [{ type: 'number' }] }, 'x', 1],
    ['a ref that is gone', { $ref: '#/components/none' }, 1, 1],
    ['a ref to another file', { $ref: 'other.json' }, 1, 1],
    ['five errors', { type: 'array', items: { type: 'string' } }, [1, 2, 3, 4, 5, 6, 7], 5],
  ])('%s', async (_name, schema, body, count) => {
    expect(await check(get({ 200: json(schema) }), reply(body))).toHaveLength(count)
  })

  it('the status: exact, its class, the default and none', async () => {
    const no = reply({}, { status: 404 })
    expect(await check(get({ 200: {} }), no)).toEqual([
      'response: the status 404 is not in the document',
    ])
    expect(await check(get({ '4XX': {} }), no)).toEqual([])
    expect(await check(get({ default: json({ type: 'array' }) }), no)).toHaveLength(1)
  })

  it('a body that is not JSON', async () => {
    const doc = get({ 200: json({ type: 'object' }) })
    const text = reply('a', { headers: { 'content-type': 'text/plain' } })
    expect(await check(doc, text)).toEqual(['response: the status 200 must have a JSON body'])
    const broken = reply('{', { headers: { 'content-type': 'application/json' } })
    expect(await check(doc, broken)).toEqual(['response: the body is not JSON'])
  })

  it('the parameters of the path, by a ref', async () => {
    const doc = {
      components: { parameters: { list: [{ in: 'query', name: 'q', required: true }] } },
      paths: {
        '/x': {
          parameters: [{ $ref: '#/components/parameters/list/0' }],
          get: { responses: { 200: {} } },
        },
      },
    }
    expect(await check(doc, {})).toEqual(['request: the required query parameter "q" is missing'])
    expect(await check(doc, {}, undefined, '/x?q=1')).toEqual([])
  })

  it('Swagger 2: the body parameter and the schema of the response', async () => {
    const doc = {
      swagger: '2.0',
      paths: {
        '/x': {
          post: {
            parameters: [
              { in: 'body', schema: { type: 'object', required: ['a'] } },
              { in: 'query', name: 'q', required: true },
            ],
            responses: { 200: { schema: { type: 'object' } } },
          },
        },
      },
    }
    const init = { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }
    const found = await check(doc, {}, init)
    expect(found).toHaveLength(1)
    expect(found[0]).toContain('request body at (root)')
  })

  it('refuses a document with no paths', () => {
    expect(() => fakeService({ baseUrl: BASE, openapi: {} })).toThrow('has no "paths"')
  })
})

describe('the harness', () => {
  it('needs a base URL when the connector reads it from the connection', async () => {
    const connector = { ...widgets(), baseUrl: () => BASE }
    await expect(harness(connector, { connection: false })).rejects.toThrow('reads its base URL')
    expect((await harness(connector)).service.baseUrl).toBe(BASE)
  })

  it('uses the clock, the settings and the mode of the test', async () => {
    const now = () => new Date('2026-01-02T03:04:05Z')
    const h = await harness(widgets(), { now, settings: { a: 1 }, mode: 'development', routes })
    expect(h.connection.createdAt).toBe('2026-01-02T03:04:05.000Z')
    expect(h.context().settings).toEqual({ a: 1 })
    expect(h.biscuit.mode).toBe('development')
  })

  it('does not wait before a retry in a context', async () => {
    const h = await harness(widgets(), { routes })
    h.service.serverError({ headers: { 'retry-after': '5' } })
    expect((await h.context().http.request({ url: '/me' })).status).toBe(200)
  })

  it('names a sync resource that is not there', async () => {
    const h = await harness(widgets(), { routes })
    await expect(h.sync('zz')).rejects.toThrow('has no sync resource "zz"')
  })
})
