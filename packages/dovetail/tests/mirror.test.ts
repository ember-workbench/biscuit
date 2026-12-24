// The mirror with a fake runtime and a fake Dovetail: each call is visible.
import type { ChangeListener, Connection, StoredRecord } from '@biscuit-ts/core'
import { describe, expect, it } from 'vitest'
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

describe('a resource that is not JSON', () => {
  it('reports it, and sends the other resources', () => {
    const { change, take, errors, mirror } = setup({
      debounceMs: 60_000,
      resource: item => ({
        type: 'x',
        id: item.id,
        attributes: item.id === '2' ? { big: 1n as unknown as number } : {},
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
