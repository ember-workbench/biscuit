import type { AuthContext, WebhookRequest } from '@biscuit-ts/core'
import { harness } from '@biscuit-ts/test-support'
import { expect, it } from 'vitest'
import { auth, credentialsOfToken, notion, rateLimit, webhooks, workItemOf } from '../src/index.js'
import { connection, dataSource, notionRoutes, task, world } from './fixtures.js'

it('accepts a wait and a token life that no date can hold', () => {
  const headers = new Headers({ 'retry-after': '99999999999999999' })
  expect(rateLimit({ status: 429, headers })).toEqual({ remaining: 0 })
  expect(credentialsOfToken({ access_token: 'a', expires_in: 1e30 })).toEqual({
    accessToken: 'a',
    tokenType: 'bearer',
  })
})

it('reads the whole history when `backfillDays` goes before the first date', async () => {
  const h = await harness(notion, {
    connection,
    settings: { backfillDays: 1e12, syncComments: false },
    routes: service => notionRoutes(service, world()),
  })
  const run = await h.sync('pages', { apply: false })
  expect(run.done).toBe(true)
  expect(run.records.filter(record => record.type === 'page')).toHaveLength(3)
})

it('ignores an event type and a status group that are members of each object', async () => {
  const body = { type: 'constructor', entity: { id: 'a' } }
  const request: WebhookRequest = { headers: {}, query: {}, rawBody: JSON.stringify(body) }
  expect(await webhooks.changes(request, {} as never)).toEqual([])
  const status = dataSource.properties['Status']!
  const groups = [{ id: 'g', name: 'constructor', option_ids: ['opt-doing'] }]
  const properties = { Status: { ...status, status: { groups } } }
  expect(workItemOf(task, { properties })).toBeUndefined()
})

it('reports a token check that gives no JSON', async () => {
  const spec = auth[2] as { identify: (c: AuthContext, k: object) => Promise<unknown> }
  const context = { settings: {}, fetch: async () => new Response('<html>') }
  const checked = spec.identify(context as unknown as AuthContext, { accessToken: 'a' })
  await expect(checked).rejects.toMatchObject({ code: 'UPSTREAM' })
})
