// The README shows how a host starts a Kiln sync when the GitHub connector sees a change of a
// pull request. This test runs that code with the real worker.
import { expect, it } from 'vitest'
import type { Biscuit, ChangeListener } from '@biscuit-ts/core'
import { harness } from '@biscuit-ts/test-support'
import { createWorker, type Worker } from '@biscuit-ts/worker'
import { kiln } from '../src/index.js'
import { callsOf, kilnGithub, mixedNodes, type World } from './helpers.js'
import { stack12Nodes } from './kiln-fixtures.js'

/** The listener of the README. */
function resyncKiln(biscuit: Biscuit, worker: Worker): ChangeListener {
  return async ({ tenant, connection, records, deleted }) => {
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
  }
}

it('a change of a GitHub pull request starts the stacks sync before its next poll', async () => {
  const world: World = { created: mixedNodes() }
  const h = await harness(kiln, {
    routes: service => kilnGithub(service, world),
    connection: { kind: 'user', account: 'joegaudet', status: 'live' },
  })
  const worker = createWorker(h.biscuit, { tenants: [h.caller.tenant] })
  await worker.runOnce()
  const stacks = async () =>
    (await h.biscuit.query({ connectors: ['kiln'], type: 'stack' }, h.caller)).records
      .map(record => record.id)
      .sort()
  expect(await stacks()).toEqual([
    'ember-workbench/ember-lattice#stack-12',
    'ember-workbench/harnessed#10',
  ])

  // The chain merged. Nothing is due, so the worker reads nothing.
  world.created = stack12Nodes()
  const before = callsOf(h.service).length
  await worker.runOnce()
  expect(callsOf(h.service)).toHaveLength(before)
  expect(await stacks()).toHaveLength(2)

  // The GitHub connector saw the merge. The host calls the listener.
  const listener = resyncKiln(h.biscuit, worker)
  await listener({
    tenant: h.caller.tenant,
    connection: { ...h.connection, id: 'github-1', connector: 'github' },
    records: [],
    deleted: [{ connector: 'github', type: 'pull_request', id: 'ember-workbench/harnessed#10' }],
  })

  expect(
    callsOf(h.service)
      .slice(before)
      .map(call => call.operation),
  ).toEqual(['KilnList', 'KilnRestack'])
  expect(await stacks()).toEqual(['ember-workbench/ember-lattice#stack-12'])
  h.verify()
})
