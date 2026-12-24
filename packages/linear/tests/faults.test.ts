import { harness } from '@biscuit-ts/test-support'
import { expect, it } from 'vitest'
import { linear, webhookChanges } from '../src/index.js'
import { routes } from './routes.js'

it('gives no change for a webhook type that is a member of each object', () => {
  expect(webhookChanges({ type: 'constructor', action: 'create', data: { id: '1' } })).toEqual([])
})

it('reads the whole history when `backfillDays` goes before the first date', async () => {
  const h = await harness(linear, { routes, settings: { backfillDays: 1e12 } })
  const run = await h.sync('issues', { apply: false })
  expect(run.done).toBe(true)
  expect(h.service.requests[0]?.graphql?.variables).not.toHaveProperty('filter')
})
