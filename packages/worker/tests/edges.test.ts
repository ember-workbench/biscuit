// The small branches of the worker: the options, the lists of connections, the state that
// another process changed, and the texts of the sync state.
import { BiscuitError, type Connection, type Store, type SyncPage } from '@biscuit-ts/core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWorker, deliveryLease, type Lease, type WorkerOptions } from '../src/index.js'
import { failuresOf, readIssue, safeErrorText } from '../src/sync-state.js'
import { START, createHarness, tick, type Harness } from './harness.js'

const iso = (ms: number): string => new Date(START + ms).toISOString()

/** The log lines of a worker, by message. */
function logs() {
  const lines: [level: string, message: string, fields: unknown][] = []
  const at = (level: string) => (message: string, fields?: unknown) =>
    void lines.push([level, message, fields])
  return {
    lines,
    logger: { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') },
  }
}

/** The store of a harness with some methods replaced. */
function withStore(
  h: Harness,
  methods: Partial<Store>,
): WorkerOptions & { biscuit: Harness['biscuit'] } {
  const store = new Proxy(h.store, {
    get: (target, key) =>
      key in methods ? methods[key as keyof Store] : (target[key as keyof Store] as unknown),
  })
  const biscuit = new Proxy(h.biscuit, {
    get: (target, key) => (key === 'store' ? store : target[key as keyof typeof target]),
  })
  return { biscuit, now: h.now, sleep: h.sleep, tenants: ['t1'] }
}

function workerWith(h: Harness, methods: Partial<Store>, options: WorkerOptions = {}) {
  const { biscuit, ...rest } = withStore(h, methods)
  return createWorker(biscuit, { ...rest, ...options })
}

describe('the list of connections', () => {
  it('takes the tenants from a function, on each pass', async () => {
    const h = createHarness()
    await h.connect('c1')
    await h.connect('c2', { tenant: 't2' })
    const tenants = vi.fn(async () => ['t2'])
    const worker = h.worker({ tenants })
    await worker.runOnce()
    expect(new Set(h.service.pulls.map(pull => pull.connectionId))).toEqual(new Set(['c2']))
    expect((await worker.status('c2')).connectionId).toBe('c2')
    await expect(worker.status('c1')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(tenants).toHaveBeenCalledTimes(3)
  })

  it('reads each page of the list of the store', async () => {
    const h = createHarness()
    const all = [await h.connect('c1'), await h.connect('c2'), await h.connect('c3')]
    const asked: unknown[] = []
    const listSyncableConnections: Store['listSyncableConnections'] = async options => {
      asked.push(options)
      const at = Number(options?.cursor ?? 0)
      return { connections: [all[at]!], ...(at < 2 ? { cursor: String(at + 1) } : {}) }
    }
    const worker = workerWith(h, { listSyncableConnections }, { tenants: undefined })
    await worker.runOnce()
    expect(asked).toStrictEqual([
      { limit: 500 },
      { limit: 500, cursor: '1' },
      { limit: 500, cursor: '2' },
    ])
    expect(new Set(h.service.pulls.map(pull => pull.connectionId))).toEqual(
      new Set(['c1', 'c2', 'c3']),
    )
    expect((await worker.status('c3')).connectionId).toBe('c3')
    await expect(worker.status('c9')).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('gives the status of a connection of the host app, in its tenant or from the list', async () => {
    const h = createHarness()
    const stored = await h.connect('c1', { tenant: 't2', status: 'live' })
    const gone: Connection = { ...stored, id: 'gone', status: 'backfill' }
    const worker = h.worker({ connections: () => [{ ...stored, status: 'backfill' }, gone] })
    // The store has the newer status. A connection that the store lost is as the list has it.
    expect((await worker.status('c1')).status).toBe('live')
    expect((await worker.status('gone')).status).toBe('backfill')
    await expect(worker.status('c9')).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect((await worker.status('c1', { tenant: 't2' })).tenant).toBe('t2')
    await expect(worker.status('c1', { tenant: 't1' })).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('warns one time for a connector that it does not know', async () => {
    const h = createHarness()
    await h.connect('c1', { connector: 'other' })
    await h.connect('c2', { connector: 'other' })
    const { lines, logger } = logs()
    const worker = h.worker({ logger })
    await worker.runOnce()
    expect((await worker.runOnce()).runs).toBe(0)
    expect(lines).toEqual([
      [
        'warn',
        'A connection has a connector that this worker does not know.',
        { connector: 'other' },
      ],
    ])
    expect((await worker.status('c1')).backfill).toEqual({
      resourcesDone: 0,
      resourcesTotal: 0,
      records: 0,
      percent: 100,
      known: true,
      note: 'This connector has nothing to sync.',
    })
  })
})

describe('a state that another process changed', () => {
  const none = async () => undefined

  it('does not run a resource that is not due any more under the lease', async () => {
    const h = createHarness()
    const connection = await h.connect('c1')
    const later = { connectionId: 'c1', phase: 'poll', records: 0, nextRunAt: iso(5000) } as const
    const getSyncState: Store['getSyncState'] = async (_id, resource) => ({ ...later, resource })
    const worker = workerWith(h, { getSyncState }, { connections: () => [connection] })
    expect(await worker.runOnce()).toEqual({
      passes: 1,
      runs: 0,
      pages: 0,
      changes: 0,
      errors: 0,
      rateLimited: 0,
      skipped: 2,
      due: 0,
      budgetExhausted: false,
      nextRunAt: iso(5000),
    })
    expect(h.service.pulls).toEqual([])
  })

  it('goes on when the connection is gone', async () => {
    const h = createHarness()
    const connection = await h.connect('c1', { status: 'live' })
    const worker = workerWith(h, { getConnection: none }, { connections: () => [connection] })
    expect(await worker.runOnce()).toMatchObject({ runs: 0, skipped: 2, errors: 0 })
  })

  it('logs an event that the lifecycle refuses', async () => {
    const h = createHarness()
    await h.connect('c1')
    h.service.onPull = () => {
      throw new BiscuitError('NEEDS_REAUTH', 'No.')
    }
    const { lines, logger } = logs()
    const updateConnection = vi.fn(h.store.updateConnection.bind(h.store))
    let reads = 0
    // The first read is under the lease. Then a person removes the connection.
    const getConnection: Store['getConnection'] = async (tenant, id) => {
      const found = await h.store.getConnection(tenant, id)
      return found && { ...found, status: (reads += 1) > 1 ? 'removed' : 'backfill' }
    }
    const seen: unknown[] = []
    const worker = workerWith(h, { getConnection, updateConnection }, { logger })
    worker.on('status-change', event => seen.push(event))
    await worker.runOnce()
    expect(updateConnection).not.toHaveBeenCalled()
    expect(seen).toEqual([
      {
        connectionId: 'c1',
        tenant: 't1',
        from: 'backfill',
        to: 'removed',
        event: 'expire',
        written: false,
      },
    ])
    expect(lines.filter(([level]) => level === 'error')).toEqual([])
  })

  it('stores a failure when the credentials cannot be read', async () => {
    const h = createHarness()
    await h.connect('c1')
    h.service.onPull = () => {
      throw 'plain text'
    }
    const getCredentials = async () => Promise.reject(new Error('locked'))
    await workerWith(h, { getCredentials }).runOnce()
    expect((await h.store.getSyncState('c1', 'issues'))?.error).toBe('failed 1 time: plain text')
  })
})

describe('rate limits with odd values', () => {
  const failWith = (rateLimit: unknown, header?: { remaining?: number; resetAt?: string }) => {
    const h = createHarness()
    h.service.rateLimit = () => header
    h.service.onPull = async context => {
      if (header) await context.http.request({ url: '/x' })
      throw new BiscuitError('RATE_LIMITED', 'Slow.', { details: { rateLimit } })
    }
    return h
  }
  const nextRun = async (h: Harness) => {
    await h.connect('c1')
    await h.worker().runOnce()
    return (await h.store.getSyncState('c1', 'issues'))?.nextRunAt
  }

  it('uses the limit of the last response, else the fallback of 60 seconds', async () => {
    const header = { remaining: 0, resetAt: iso(9000) }
    expect(await nextRun(failWith(undefined, header))).toBe(iso(9000))
    expect(await nextRun(failWith('soon', header))).toBe(iso(9000))
    expect(await nextRun(failWith({ remaining: 0, resetAt: iso(7000) }, header))).toBe(iso(7000))
    for (const rateLimit of [
      undefined,
      'x',
      { resetAt: 5 },
      { resetAt: 'x' },
      { resetAt: iso(-1) },
    ]) {
      expect(await nextRun(failWith(rateLimit)), JSON.stringify(rateLimit)).toBe(iso(60_000))
    }
  })

  it('does not wait on a good response with no reset time after now', async () => {
    for (const limit of [
      { remaining: 0 },
      { remaining: 0, resetAt: iso(0) },
      { resetAt: iso(9000) },
    ]) {
      const h = createHarness()
      h.service.rateLimit = () => limit
      h.service.onPull = context => context.http.request({ url: '/x' })
      expect(await nextRun(h), JSON.stringify(limit)).toBe(iso(300_000))
    }
  })
})

describe('the cursor of a page', () => {
  it('keeps the last cursor for a last page that has none, and stores no undefined key', async () => {
    const h = createHarness()
    await h.connect('c1')
    const connector = h.biscuit.connectors.get('acme')!
    const pages: SyncPage[] = [
      { changes: [], done: true },
      { changes: [], cursor: 'a', done: false },
      { changes: [], done: true },
    ]
    const pull = vi.fn(async () => pages.shift()!)
    const sync = [{ name: 'one', types: ['issue'], pollSeconds: 0, pull }]
    const connectors = new Map([['acme', { ...connector, sync }]])
    const biscuit = new Proxy(h.biscuit, {
      get: (target, key) =>
        key === 'connectors' ? connectors : target[key as keyof typeof target],
    })
    const worker = createWorker(biscuit, { tenants: ['t1'], now: h.now, sleep: h.sleep })
    await worker.runOnce()
    expect(await h.store.getSyncState('c1', 'one')).toStrictEqual({
      connectionId: 'c1',
      resource: 'one',
      phase: 'poll',
      lastRunAt: iso(0),
      // 1 second is the shortest poll.
      nextRunAt: iso(1000),
      records: 0,
    })
    h.clock.time += 1000
    await worker.runOnce()
    expect(await h.store.getSyncState('c1', 'one')).toMatchObject({ cursor: 'a', phase: 'poll' })
  })
})

describe('the loop', () => {
  /** Runs the loop until it sleeps `count` times, and gives the waits. */
  async function waits(h: Harness, count: number, options: Partial<WorkerOptions>, methods = {}) {
    const slept: number[] = []
    const worker = workerWith(h, methods, {
      ...options,
      sleep: async ms => {
        slept.push(ms)
        h.clock.time += ms
        await tick()
        if (slept.length >= count) void worker.stop()
      },
    })
    const idle: unknown[] = []
    worker.on('idle', event => idle.push(event))
    worker.start()
    while (slept.length < count) await tick()
    await worker.stop()
    return { slept, idle }
  }

  it('waits `idleMs` with nothing to do, and after a pass that failed', async () => {
    const { slept, idle } = await waits(createHarness(), 2, {})
    expect(slept).toEqual([5000, 5000])
    expect(idle).toEqual([{}, {}])
    const { lines, logger } = logs()
    const listConnections = async () => Promise.reject(new Error('down'))
    const failed = await waits(createHarness(), 2, { idleMs: 70, logger }, { listConnections })
    expect(failed.slept).toEqual([70, 70])
    expect(lines[0]).toEqual(['error', 'A pass of the worker failed.', { error: 'down' }])
  })

  it('waits `retryMs` when another worker has each lease', async () => {
    const h = createHarness()
    await h.connect('c1')
    const lease = { acquire: async () => undefined }
    expect(await waits(h, 2, { lease, retryMs: 30 })).toEqual({ slept: [30, 30], idle: [] })
  })

  it('waits until the next poll, but not longer than `idleMs`', async () => {
    const h = createHarness()
    await h.connect('c1', { status: 'live' })
    const state = { connectionId: 'c1', phase: 'poll', records: 0 } as const
    await h.store.setSyncState({ ...state, resource: 'issues', nextRunAt: iso(6000) })
    await h.store.setSyncState({ ...state, resource: 'comments', nextRunAt: iso(9000) })
    const { slept, idle } = await waits(h, 3, {})
    expect(slept).toEqual([5000, 1000, 3000])
    expect(idle).toEqual([{ nextRunAt: iso(6000) }, { nextRunAt: iso(6000) }])
  })
})

describe('the default clock and the default sleep', () => {
  afterEach(() => void vi.useRealTimers())

  it('sleeps with a timer, and stop() ends the sleep', async () => {
    vi.useFakeTimers()
    const h = createHarness()
    const worker = createWorker(h.biscuit, { tenants: [] })
    const idle = vi.fn()
    worker.on('idle', idle)
    worker.start()
    await vi.advanceTimersByTimeAsync(4999)
    expect(idle).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(idle).toHaveBeenCalledTimes(2)
    await worker.stop()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('the events', () => {
  it('logs a listener that throws, and removes a listener', async () => {
    const h = createHarness()
    await h.connect('c1')
    const { lines, logger } = logs()
    const worker = h.worker({ logger })
    const first = vi.fn(() => {
      throw new Error('broken')
    })
    const second = vi.fn()
    const off = worker.on('page', first)
    worker.on('page', second)
    await worker.runOnce()
    expect(second).toHaveBeenCalledTimes(2)
    expect(lines).toContainEqual([
      'warn',
      'A worker listener threw.',
      { event: 'page', error: 'broken' },
    ])
    off()
    h.clock.time += 300_000
    await worker.runOnce()
    expect(first).toHaveBeenCalledTimes(2)
    expect(second).toHaveBeenCalledTimes(4)
  })
})

describe('the estimate of the host app', () => {
  it('gives no percent for an estimate that is no count', async () => {
    for (const estimate of [undefined, 0, -1, Number.NaN, Infinity]) {
      const h = createHarness()
      await h.connect('c1')
      const { backfill } = await h.worker({ estimateTotal: () => estimate }).status('c1')
      expect(backfill, String(estimate)).toMatchObject({ known: false })
      expect(backfill).not.toHaveProperty('percent')
    }
  })

  it('counts a finished resource in full, and calls the hook on the options', async () => {
    const h = createHarness()
    await h.connect('c1')
    const state = { connectionId: 'c1' } as const
    await h.store.setSyncState({ ...state, resource: 'issues', phase: 'poll', records: 30 })
    await h.store.setSyncState({ ...state, resource: 'comments', phase: 'backfill', records: 20 })
    const options = {
      size: 10,
      estimateTotal(this: { size: number }) {
        return this.size
      },
    }
    const { biscuit, ...rest } = withStore(h, {})
    const worker = createWorker(biscuit, Object.assign(options, rest) as WorkerOptions)
    // 20 records are read already, so an estimate of 10 is 20.
    expect((await worker.status('c1')).backfill).toMatchObject({ total: 50, percent: 99 })
    options.size = 70
    expect((await worker.status('c1')).backfill).toMatchObject({ total: 100, percent: 50 })
  })
})

describe('the activity of a resource', () => {
  it('gives the most important word', async () => {
    const h = createHarness()
    const read = async (id: string) => {
      const { resources } = await h.worker().status(id)
      return resources.map(({ activity, failures, error }) => [activity, failures, error])
    }
    const state = { phase: 'poll', records: 0 } as const
    for (const [id, status] of [
      ['c1', 'live'],
      ['c2', 'needs-reauth'],
      ['c3', 'removed'],
    ] as const) {
      await h.connect(id, { status })
      const error = `rate-limited until ${iso(1)}`
      await h.store.setSyncState({ ...state, connectionId: id, resource: 'issues', error })
      await h.store.setSyncState({
        ...state,
        connectionId: id,
        resource: 'comments',
        error: 'failed 2 times: x',
      })
    }
    expect(await read('c1')).toEqual([
      ['rate-limited', 0, undefined],
      ['failing', 2, 'x'],
    ])
    for (const id of ['c2', 'c3'])
      expect((await read(id)).map(([word]) => word)).toEqual(['stopped', 'stopped'])
    h.clock.time += 1
    expect((await read('c1'))[0]).toEqual(['polling', 0, undefined])
  })
})

describe('deliveryLease', () => {
  it('takes the next window near the edge, or gives the first one back', async () => {
    const claims: string[] = []
    let isNextFree = true
    const store = {
      claimDelivery: async (_namespace: string, id: string) => {
        claims.push(`+${id}`)
        return isNextFree || claims.length === 1
      },
      releaseDelivery: async (_namespace: string, id: string) => void claims.push(`-${id}`),
    }
    let time = 200
    const provider = deliveryLease(store, {
      leaseMs: 10_000,
      marginMs: 1000,
      now: () => new Date(time),
    })
    // Finds the end of the window of the key.
    const { expiresAt } = (await provider.acquire('k')) as Lease
    const [first] = claims.splice(0)
    time = expiresAt - 4999
    const lease = (await provider.acquire('k')) as Lease
    expect(lease.expiresAt).toBe(expiresAt + 10_000)
    const both = claims.splice(0)
    expect(both).toHaveLength(2)
    expect(both[0]).toBe(first)
    await lease.release()
    expect(claims.splice(0)).toEqual(both.map(claim => claim.replace('+', '-')))
    isNextFree = false
    expect(await provider.acquire('k')).toBeUndefined()
    expect(claims.splice(0)).toEqual([...both, both[0]!.replace('+', '-')])
    // 5000 ms are enough.
    isNextFree = true
    time = expiresAt - 5000
    expect(((await provider.acquire('k')) as Lease).expiresAt).toBe(expiresAt)
  })
})

describe('the texts of the sync state', () => {
  it('reads the text of another writer as one failure', () => {
    expect(readIssue('odd')).toEqual({ kind: 'failed', failures: 1, message: 'odd' })
    expect(readIssue('rate-limited until soon')).toMatchObject({ kind: 'failed', failures: 1 })
    expect(readIssue('failed 12 times: a\nb')).toEqual({
      kind: 'failed',
      failures: 12,
      message: 'a\nb',
    })
    for (const error of [undefined, '']) expect(readIssue(error)).toEqual({ kind: 'none' })
    expect(failuresOf(undefined)).toBe(0)
    expect(failuresOf({ error: `rate-limited until ${iso(0)}` })).toBe(0)
  })

  it('cuts each secret out, and a text that is too long', () => {
    const credentials = { accessToken: 'secret-1', refreshToken: 'abc', extra: { key: 'secret-2' } }
    expect(safeErrorText(new Error('a secret-1 b secret-2 c abc'), credentials)).toBe(
      'a [redacted] b [redacted] c abc',
    )
    expect(safeErrorText('Authorization: Bearer abcdefgh, token 1234567')).toBe(
      'Authorization: Bearer [redacted], token 1234567',
    )
    expect(safeErrorText(new Error(''))).toBe('Unknown error.')
    expect(safeErrorText({ message: 'x' })).toBe('Unknown error.')
    expect(safeErrorText('x'.repeat(500))).toHaveLength(500)
    expect(safeErrorText('x'.repeat(501))).toBe(`${'x'.repeat(500)}…`)
  })
})
