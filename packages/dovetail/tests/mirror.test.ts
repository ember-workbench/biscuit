// The mirror with a fake runtime and a fake Dovetail: each call is visible.
import type { ChangeListener, Connection, StoredRecord } from '@biscuit-ts/core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  liveMirror,
  type JsonApiResource,
  type LiveMirrorError,
  type LiveMirrorOptions,
} from '../src/index.js'

type BiscuitChange = Parameters<ChangeListener>[0]

const connection = { id: 'c1' } as Connection
const record = (id: string, extra: Partial<StoredRecord> = {}): StoredRecord =>
  ({ connector: 'acme', type: 'issue', id, data: { n: 1 }, ...extra }) as StoredRecord
const ref = (id: string, type = 'issue') => ({ connector: 'acme', type, id })
const room = (scope: string, tenant = 't1') => `biscuit/${tenant}/acme:${scope}`

function setup(options: LiveMirrorOptions = {}, refuse: (id: string) => boolean = () => false) {
  let listener: ((change: BiscuitChange) => void) | undefined
  const calls: string[] = []
  const errors: [unknown, LiveMirrorError][] = []
  const biscuit = {
    onChange(next: (change: BiscuitChange) => void) {
      listener = next
      return () => (listener = undefined)
    },
    connectors: new Map([
      ['acme', { types: [{ name: 'issue', title: 'Issue', shared: 'work-item' }] }],
    ]),
  } as unknown as Parameters<typeof liveMirror>[0]
  const dovetail = {
    publish(to: string, { data }: { data: JsonApiResource[] }) {
      const ids = data.map(item => `${item.type}/${item.id}`)
      if (data.some(item => refuse(item.id))) throw new Error(`refused ${ids.join()}`)
      calls.push(`+${to} ${ids.join()}`)
    },
    remove(to: string, target: { type: string; id: string }) {
      if (refuse(target.id)) throw new Error(`refused ${target.id}`)
      calls.push(`-${to} ${target.type}/${target.id}`)
    },
  }
  const mirror = liveMirror(biscuit, dovetail, {
    debounceMs: 0,
    onError: (error, context) => errors.push([error, context]),
    ...options,
  })
  const change = (more: Partial<BiscuitChange>) =>
    listener?.({ tenant: 't1', connection, records: [], deleted: [], ...more } as BiscuitChange)
  /** The calls since the last `take`. */
  const take = () => calls.splice(0)
  return { mirror, change, take, errors }
}

describe('what a client must not keep', () => {
  it('removes the resource of a record that the mapping now keeps out of the feed', () => {
    const { change, take } = setup({
      resource: item => (item.title === 'secret' ? [] : { type: 'x', id: item.id }),
    })
    change({ records: [record('1')] })
    expect(take()).toEqual([`+${room('all')} x/1`])
    change({ records: [record('1', { title: 'secret' })] })
    expect(take()).toEqual([`-${room('all')} x/1`])
  })
})

describe('a resource that two records make', () => {
  // Each issue also gives its assignee.
  const setupAssignees = (options: LiveMirrorOptions = {}) =>
    setup({
      resource: item => [
        { type: 'x', id: item.id },
        ...(item.title === undefined ? [] : [{ type: 'user', id: item.title }]),
      ],
      ...options,
    })
  const to = room('all')

  it('stays while one of the records of the room makes it', () => {
    const { change, take } = setupAssignees()
    change({ records: [record('1', { title: 'ann' }), record('2', { title: 'ann' })] })
    take()
    change({ records: [record('1', { title: 'bob' })] })
    expect(take()).toEqual([`+${to} x/1,user/bob`])
    change({ records: [record('2')] })
    expect(take()).toEqual([`+${to} x/2`, `-${to} user/ann`])
  })

  it('does not count another room, or a record that is deleted or forgotten', () => {
    const { change, take } = setupAssignees()
    change({ records: [record('1', { title: 'ann' }), record('2', { title: 'ann', scope: 'b' })] })
    take()
    change({ records: [record('1')] })
    expect(take()).toEqual([`+${to} x/1`, `-${to} user/ann`])

    change({ records: [record('1', { title: 'cid' }), record('3', { title: 'cid' })] })
    change({ deleted: [ref('3')] })
    take()
    change({ records: [record('1')] })
    expect(take()).toEqual([`+${to} x/1`, `-${to} user/cid`])

    const small = setupAssignees({ remember: 1 })
    small.change({ records: [record('1', { title: 'ann' }), record('2', { title: 'ann' })] })
    small.take()
    small.change({ records: [record('2')] })
    expect(small.take()).toEqual([`+${to} x/2`, `-${to} user/ann`])
  })
})

describe('a resource that is not JSON', () => {
  it('reports it, and sends the other resources', () => {
    const { change, take, errors, mirror } = setup({
      debounceMs: 60_000,
      resource: item => ({
        type: 'x',
        id: item.id,
        attributes: { value: (item.id === '2' ? 1n : 1) as number },
      }),
    })
    change({ records: [record('1'), record('2'), record('3')] })
    return mirror.flush().then(() => {
      expect(take()).toEqual([`+${room('all')} x/1,x/3`])
      expect(errors).toEqual([[expect.any(TypeError), { phase: 'publish', room: room('all') }]])
      expect(mirror.stats).toEqual({ published: 2, removed: 0, errors: 1 })
    })
  })
})

describe('the rooms of a delete', () => {
  const removed = (id: string, scope?: string) => ({ ref: ref(id), scope, connectionId: 'c1' })

  it('uses the scope of the event, and each room that the record went to', () => {
    const { change, take } = setup()
    change({ records: [record('1', { scope: 'old' })] })
    take()
    change({ deleted: [ref('1')], removed: [removed('1', 'new')] })
    expect(take()).toEqual([
      `-${room('new')} biscuit-acme-issue/1`,
      `-${room('old')} biscuit-acme-issue/1`,
    ])
  })

  it('uses each room of the connector and the tenant with no scope and no memory', () => {
    const { change, take } = setup()
    change({ deleted: [ref('9')] })
    expect(take()).toEqual([
      `-${room('all')} biscuit-acme-issue/9`,
      `-${room('all')} biscuit-work-item/acme:issue:9`,
    ])
    change({ records: [record('1', { scope: 'a' })] })
    change({ records: [record('1', { scope: 'b' })], tenant: 't2' })
    take()
    change({ deleted: [ref('9', 'label')] })
    // The type `label` has no shared type.
    expect(take()).toEqual([
      `-${room('all')} biscuit-acme-label/9`,
      `-${room('a')} biscuit-acme-label/9`,
    ])
    const other = { ...ref('9'), connector: 'gone' }
    change({ deleted: [other] })
    expect(take()).toEqual(['-biscuit/t1/gone:all biscuit-gone-issue/9'])
  })

  it('uses its memory with a `room` option, also when the event has a scope', () => {
    const { change, take } = setup({
      room: item => (item.id === '1' ? ['r1', 'r2', 'r1'] : 'r3'),
      resource: item => ({ type: 'x', id: item.id }),
    })
    change({ records: [record('1'), record('2')] })
    expect(take()).toEqual(['+r1 x/1', '+r2 x/1', '+r3 x/2'])
    change({ deleted: [ref('1')], removed: [removed('1', 'a')] })
    expect(take()).toEqual(['-r1 x/1', '-r2 x/1'])
  })

  it('forgets a record after its delete', () => {
    const { change, take } = setup({
      room: () => 'r1',
      resource: item => ({ type: 'x', id: item.id }),
    })
    change({ records: [record('1')] })
    change({ deleted: [ref('1')] })
    take()
    change({ deleted: [ref('1')] })
    expect(take()).toContain('-r1 biscuit-acme-issue/1')
  })

  it('forgets the oldest record first', () => {
    const { change, take } = setup({ remember: 1, room: item => `r${item.id}` })
    change({ records: [record('1'), record('2')] })
    take()
    change({ deleted: [ref('2')] })
    expect(take()).toEqual(['-r2 biscuit-acme-issue/2'])
    change({ deleted: [ref('1')] })
    // No memory: the room of the connector, then each room that the mirror sent to.
    expect(take()).toEqual([
      `-${room('all')} biscuit-acme-issue/1`,
      `-${room('all')} biscuit-work-item/acme:issue:1`,
      '-r1 biscuit-acme-issue/1',
      '-r1 biscuit-work-item/acme:issue:1',
      '-r2 biscuit-acme-issue/1',
      '-r2 biscuit-work-item/acme:issue:1',
    ])
  })
})

describe('one send', () => {
  const plain: LiveMirrorOptions = { resource: item => ({ type: 'x', id: item.id }) }
  const to = room('all')

  it('keeps the order: what waits goes before a delete', () => {
    const { change, take, mirror } = setup(plain)
    change({ records: [record('1'), record('2')] })
    take()
    change({ records: [record('3')], deleted: [ref('1')] })
    expect(take()).toEqual([`+${to} x/3`, `-${to} x/1`])
    expect(mirror.stats).toEqual({ published: 3, removed: 1, errors: 0 })
  })

  it('splits by the count and by the size of the resources', () => {
    const records = ['1', '2', '3'].map(id => record(id))
    // One resource has 21 characters.
    const sizes: [LiveMirrorOptions, string[]][] = [
      [{ maxBatch: 2 }, ['x/1,x/2', 'x/3']],
      [{ maxBatch: 0 }, ['x/1', 'x/2', 'x/3']],
      [{ maxBatchBytes: 42 }, ['x/1,x/2', 'x/3']],
      [{ maxBatchBytes: 41 }, ['x/1', 'x/2', 'x/3']],
      [{ maxBatchBytes: 1 }, ['x/1', 'x/2', 'x/3']],
    ]
    for (const [options, batches] of sizes) {
      const { change, take } = setup({ ...plain, ...options })
      change({ records })
      expect(take(), JSON.stringify(options)).toEqual(batches.map(batch => `+${to} ${batch}`))
    }
  })

  it('counts the size again for each batch', () => {
    const { change, take } = setup({ ...plain, maxBatchBytes: 42 })
    change({ records: ['1', '2', '3', '4'].map(id => record(id)) })
    expect(take()).toEqual([`+${to} x/1,x/2`, `+${to} x/3,x/4`])
  })

  it('sends each resource alone after a batch that Dovetail refuses', () => {
    const { change, take, errors, mirror } = setup(plain, id => id === '2')
    change({ records: [record('1'), record('2'), record('3')] })
    expect(take()).toEqual([`+${to} x/1`, `+${to} x/3`])
    expect(errors).toEqual([[new Error('refused x/2'), { phase: 'publish', room: to }]])
    change({ records: [record('2')] })
    expect(errors).toHaveLength(2)
    change({ deleted: [ref('2')] })
    expect(errors[2]).toEqual([new Error('refused 2'), { phase: 'remove', room: to }])
    expect(mirror.stats).toEqual({ published: 2, removed: 0, errors: 3 })
  })

  it('reports a record and a ref that it cannot map, and goes on after a broken onError', () => {
    const { change, take, errors } = setup({
      resource: item => {
        if (item.id === '1') throw new Error('no')
        return { type: 'x', id: item.id }
      },
    })
    change({ records: [record('1'), record('2')] })
    expect(errors).toEqual([[new Error('no'), { phase: 'map', tenant: 't1', ref: ref('1') }]])
    expect(take()).toEqual([`+${to} x/2`])
    change({ deleted: [{ ...ref('9'), connector: '' }] })
    expect(errors[1]).toEqual([
      expect.any(Error),
      { phase: 'map', tenant: 't1', ref: { ...ref('9'), connector: '' } },
    ])
    const broken = setup(
      {
        ...plain,
        onError: () => {
          throw new Error('broken')
        },
      },
      id => id === '1',
    )
    broken.change({ records: [record('1')] })
    expect(broken.mirror.stats.errors).toBe(1)
  })
})

describe('the timer', () => {
  afterEach(() => void vi.useRealTimers())

  it('sends one time for each window of 50 ms', () => {
    vi.useFakeTimers()
    const { change, take, mirror } = setup({ debounceMs: undefined })
    change({})
    expect(vi.getTimerCount()).toBe(0)
    change({ records: [record('1')] })
    vi.advanceTimersByTime(30)
    change({ records: [record('2')] })
    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(19)
    expect(take()).toEqual([])
    vi.advanceTimersByTime(1)
    expect(take()).toHaveLength(1)
    change({ records: [record('3')] })
    vi.advanceTimersByTime(50)
    expect(take()).toHaveLength(1)
    change({ records: [record('4')] })
    mirror.stop()
    expect(vi.getTimerCount()).toBe(0)
    void mirror.flush()
    expect(take()).toEqual([])
  })
})
