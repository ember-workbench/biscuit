// The engine of each resource: one remote value that follows a tracked input.
//
// - Lazy: nothing loads until something reads the resource.
// - A read runs the input thunk in a cache. When its tracked inputs change, the next read
//   starts a new request and aborts the old one. An old answer never replaces a new one.
// - A read writes no tracked state, so a template can read a resource during a render.
// - Each request is a test waiter: `await settled()` waits for it.
import { tracked } from '@glimmer/tracking'
import { createCache, getValue } from '@glimmer/tracking/primitives/cache'
import { waitForPromise } from '@ember/test-waiters'
import { isError, isPlainObject } from '@sindresorhus/is'
import type { RecordRef } from '@biscuit-ts/core'
import type { BiscuitClient } from '@biscuit-ts/server/client'
import type BiscuitService from './services/biscuit.ts'
import type { LiveUpsert } from './services/biscuit.ts'

/** JSON with sorted keys: two inputs with the same content give the same key. */
export function stableKey(value: unknown): string {
  return (
    JSON.stringify(value, (_key, part: unknown) =>
      isPlainObject(part)
        ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        : part,
    ) ?? 'undefined'
  )
}

export function toError(error: unknown): Error {
  return isError(error) ? error : new Error(String(error))
}

export type Load<I, V> = (client: BiscuitClient, input: I, signal: AbortSignal) => Promise<V>

export interface LiveHooks<I, V> {
  /** The rooms of an input. `undefined` or `[]`: no live updates. */
  rooms(input: I): readonly string[] | undefined
  upsert(remote: Remote<I, V>, change: LiveUpsert): void
  remove(remote: Remote<I, V>, ref: RecordRef): void
}

interface Settled<V> {
  /** The request that gave this answer. */
  readonly key: string | undefined
  /** The input of that request, and the client that it went to. */
  readonly inputKey: string | undefined
  readonly value: V | undefined
  readonly error: Error | undefined
}

interface Current<I> {
  readonly input: I | undefined
  readonly inputKey: string
  readonly key: string
  readonly rooms: readonly string[]
}

export class Remote<I, V> {
  @tracked private settled: Settled<V> = {
    key: undefined,
    inputKey: undefined,
    value: undefined,
    error: undefined,
  }
  @tracked private reloads = 0
  @tracked private extending = false
  private reloadCount = 0
  private requestedKey: string | undefined
  private request: Promise<void> = Promise.resolve()
  private controller: AbortController | undefined
  private roomsKey = ''
  private unsubscribe: (() => void)[] = []
  private revalidating = false
  private destroyed = false
  private readonly cache
  private readonly service: BiscuitService
  private readonly load: Load<I, V>
  private readonly live: LiveHooks<I, V> | undefined

  constructor(
    service: BiscuitService,
    thunk: () => I | undefined,
    load: Load<I, V>,
    live?: LiveHooks<I, V>,
  ) {
    this.service = service
    this.load = load
    this.live = live
    this.cache = createCache((): Current<I> => {
      const input = thunk()
      // With the epoch: a value of the last client is not a value of this one.
      const inputKey = `${service.epoch}:${stableKey(input)}`
      const rooms =
        input === undefined || !this.live || !service.live ? [] : (this.live.rooms(input) ?? [])
      return {
        input,
        inputKey,
        key: `${this.reloads}:${inputKey}`,
        rooms: [...new Set(rooms)].sort(),
      }
    })
  }

  /** The value of the current input. A reload keeps the old value until the new one is here. */
  get value(): V | undefined {
    const current = this.sync()
    return this.settled.inputKey === current.inputKey ? this.settled.value : undefined
  }

  get error(): Error | undefined {
    const current = this.sync()
    return this.settled.key === current.key ? this.settled.error : undefined
  }

  get isLoading(): boolean {
    const current = this.sync()
    return current.input !== undefined && this.settled.key !== current.key
  }

  /** `true` while `extend` runs (the next page). */
  get isExtending(): boolean {
    return this.extending
  }

  /** The input that the resource shows now. */
  get input(): I | undefined {
    return this.sync().input
  }

  /** Loads again. The old value stays until the answer is here. */
  reload = (): Promise<void> => {
    if (this.destroyed) return Promise.resolve()
    this.reloadCount += 1
    this.reloads = this.reloadCount
    this.sync()
    return this.request
  }

  /** Resolves when the request in flight ends. */
  get settledPromise(): Promise<void> {
    this.sync()
    return this.request
  }

  /** Changes the value in place, for example after a live notice. */
  patch(change: (value: V) => V): void {
    const current = this.read()
    const { settled } = this
    if (settled.inputKey !== current.inputKey || settled.value === undefined) return
    this.settled = { ...settled, value: change(settled.value) }
  }

  /** Replaces the value, for example with the answer of a write. */
  set(value: V): void {
    const current = this.read()
    this.settled = { ...this.settled, inputKey: current.inputKey, value }
  }

  /**
   * Runs a follow-up request on the current value (the next page). `run` gives the change to
   * make on the latest value, because a live notice can change the value while the request runs.
   * The result is dropped when the input changed in the meantime.
   */
  async extend(
    run: (client: BiscuitClient, input: I, value: V) => Promise<(latest: V) => V>,
  ): Promise<void> {
    const { input, key } = this.sync()
    const { settled } = this
    if (this.extending || input === undefined || settled.value === undefined) return
    if (settled.key !== key) return
    const before = settled.value
    const signal = this.controller?.signal ?? new AbortController().signal
    /** Writes the answer, when the request that gave the value is still the newest one. */
    const settle = (change: (latest: Settled<V>) => Partial<Settled<V>>): void => {
      if (this.settled.key !== key || this.destroyed) return
      this.settled = { ...this.settled, ...change(this.settled) }
    }
    this.extending = true
    try {
      const change = await waitForPromise(run(this.service.clientFor(signal), input, before))
      settle(({ value }) => ({ value: change(value ?? before), error: undefined }))
    } catch (error) {
      settle(() => ({ error: toError(error) }))
    } finally {
      this.extending = false
    }
  }

  /** Loads again soon. Many calls in one turn make one request. */
  revalidate(): void {
    if (this.revalidating || this.destroyed) return
    this.revalidating = true
    void waitForPromise(
      Promise.resolve().then(() => {
        this.revalidating = false
        return this.reload()
      }),
    )
  }

  destroy(): void {
    this.destroyed = true
    this.controller?.abort()
    this.controller = undefined
    this.unlisten()
  }

  private read(): Current<I> {
    return getValue(this.cache) as Current<I>
  }

  private sync(): Current<I> {
    const current = this.read()
    if (this.destroyed) return current
    this.listen(current)
    if (current.key === this.requestedKey) return current
    this.requestedKey = current.key
    this.controller?.abort()
    this.controller = undefined
    if (current.input === undefined) return current
    this.start(current, current.input)
    return current
  }

  private start(current: Current<I>, input: I): void {
    const controller = new AbortController()
    this.controller = controller
    const isCurrent = (): boolean => this.requestedKey === current.key && !this.destroyed
    const run = async (): Promise<void> => {
      try {
        const value = await this.load(
          this.service.clientFor(controller.signal),
          input,
          controller.signal,
        )
        if (!isCurrent()) return
        this.settled = {
          key: current.key,
          inputKey: current.inputKey,
          value,
          error: undefined,
        }
      } catch (error) {
        if (!isCurrent()) return
        const before = this.settled
        this.settled = {
          key: current.key,
          inputKey: current.inputKey,
          value: before.inputKey === current.inputKey ? before.value : undefined,
          error: toError(error),
        }
      }
    }
    this.request = waitForPromise(run())
  }

  private listen(current: Current<I>): void {
    const roomsKey = `${this.service.epoch}:${current.rooms.join('\n')}`
    if (roomsKey === this.roomsKey) return
    this.roomsKey = roomsKey
    this.unlisten()
    const adapter = this.service.live
    const hooks = this.live
    if (!adapter || !hooks) return
    for (const room of current.rooms) {
      this.unsubscribe.push(
        adapter.subscribe(
          room,
          change => {
            if (!this.destroyed) hooks.upsert(this, change)
          },
          ref => {
            if (!this.destroyed) hooks.remove(this, ref)
          },
        ),
      )
    }
  }

  private unlisten(): void {
    for (const stop of this.unsubscribe.splice(0)) stop()
  }
}
