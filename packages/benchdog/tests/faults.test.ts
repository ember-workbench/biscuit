import { harness } from '@biscuit-ts/test-support'
import { expect, it } from 'vitest'
import { benchdog, rateLimit } from '../src/index.js'
import { BASE_URL, benchdogRoutes, entry, world } from './fake-benchdog.js'

async function setup() {
  const state = world()
  const h = await harness(benchdog, {
    connection: { meta: { baseUrl: BASE_URL } },
    settings: { auditPageSize: 2, backfillDays: 0 },
    routes: service => void benchdogRoutes(service, state),
  })
  return { h, state }
}

it('reads the whole audit history of an environment that appears later', async () => {
  const { h, state } = await setup()
  const backfill = await h.sync('audit')
  state.environments.push({ name: 'canary', protected: false, promotesTo: null })
  state.audit.canary = [1, 2, 3, 4, 5].map(seq => entry('canary', seq))
  const poll = await h.sync('audit', { cursor: backfill.pages.at(-1)?.nextPoll as string })
  expect(poll.done).toBe(true)
  expect(poll.records.map(record => record.id)).toEqual([5, 4, 3, 2, 1].map(seq => `canary/${seq}`))
  expect(JSON.parse(poll.pages.at(-1)?.nextPoll ?? '{}').seqs.canary).toBe(5)
})

it.each(['flags', 'audit'])('%s: backfills an environment named constructor', async name => {
  const { h, state } = await setup()
  state.environments = [{ name: 'constructor', protected: false, promotesTo: null }]
  state.flags = Object.fromEntries([['constructor', { probe: { key: 'probe' } }]])
  state.audit = Object.fromEntries([['constructor', [entry('constructor', 1)]]])
  const run = await h.sync(name)
  expect(run.records).toHaveLength(1)
  expect(JSON.parse(run.pages.at(-1)?.nextPoll ?? '{}').seqs).toEqual({ constructor: 1 })
})

it('reads a Retry-After that no date can hold', () => {
  const headers = new Headers({ 'retry-after': '1e20' })
  expect(rateLimit({ status: 429, headers })).toEqual({ remaining: 0 })
})

it('does not show a token that a header cannot hold', async () => {
  const h = await harness(benchdog, {
    connection: false,
    serviceOptions: { baseUrl: BASE_URL },
    settings: { baseUrl: BASE_URL },
    routes: service => void benchdogRoutes(service),
  })
  const connected = h.biscuit.connections.createWithToken('benchdog', {
    caller: h.caller,
    credentials: { accessToken: 'first-line\nsecond-line' },
  })
  const error = await connected.catch((failure: unknown) => failure as Error)
  expect(error).toMatchObject({ code: 'INVALID_INPUT' })
  expect((error as Error).message).not.toContain('second-line')
})
