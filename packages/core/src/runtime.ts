// What each part of the runtime needs: the options, the connectors and the actions.
import { isPlainObject, isString } from '@sindresorhus/is'
import type { ActionFilter, BiscuitOptions } from './biscuit.js'
import { defineConnector } from './define.js'
import { BiscuitError } from './errors.js'
import type {
  Action,
  ActionMeta,
  AuthContext,
  Caller,
  Connector,
  Json,
  Policy,
  Store,
} from './types.js'

type Settings = Readonly<Record<string, Json>>

export interface Runtime {
  readonly options: BiscuitOptions
  readonly store: Store
  readonly policy: Policy | undefined
  readonly now: () => Date
  readonly fetch: typeof fetch
  readonly connectors: ReadonlyMap<string, Connector>
  /** Throws `NOT_FOUND` for an unknown connector. */
  connectorOf(id: string): Connector
  /** Throws `NOT_FOUND` for an unknown action. */
  action(name: string): Action
  /** The action with no `run`. */
  metaOf(item: Action): ActionMeta
  actions(filter?: ActionFilter): ActionMeta[]
  settingsOf(connectorId: string): Settings
  authContext(connector: Connector, redirectUri?: string, own?: Settings): AuthContext
}

/** The tenant of a caller. Fail closed: a call with no tenant is refused. */
export function tenantOf(caller: Caller | undefined): string {
  const tenant = caller?.tenant
  if (!isString(tenant) || tenant.trim() === '') {
    throw new BiscuitError('REFUSED', 'The caller has no tenant.')
  }
  return tenant
}

/** Checks each connector and lists its actions by name. */
function catalogOf(raws: readonly Connector[]): {
  connectors: Map<string, Connector>
  actionIndex: Map<string, Action>
} {
  const connectors = new Map<string, Connector>()
  const actionIndex = new Map<string, Action>()
  for (const raw of raws) {
    const connector = defineConnector(raw)
    if (connectors.has(connector.id)) {
      throw new BiscuitError('CONFIG', `Duplicate connector "${connector.id}".`)
    }
    connectors.set(connector.id, connector)
    for (const action of connector.actions) actionIndex.set(action.name, action)
  }
  return { connectors, actionIndex }
}

/** `true` when the action fits the filter. Each word of the search must be in its texts. */
function fits(item: Action, { connector, risk }: ActionFilter, terms: readonly string[]): boolean {
  if (connector !== undefined && item.connector !== connector) return false
  if (risk !== undefined && item.risk !== risk) return false
  const text = `${item.name} ${item.title} ${item.description}`.toLowerCase()
  return terms.every(term => text.includes(term))
}

/** The per-connection settings of a connect call: a plain JSON object, and not a large one. */
export function connectionSettings(value: unknown): Readonly<Record<string, Json>> | undefined {
  if (value === undefined) return undefined
  let text: string | undefined
  try {
    text = isPlainObject(value) ? JSON.stringify(value) : undefined
  } catch {
    text = undefined
  }
  if (text === undefined) {
    throw new BiscuitError('INVALID_INPUT', 'settings must be a plain JSON object.')
  }
  if (text.length > 2000) {
    throw new BiscuitError('INVALID_INPUT', 'settings is longer than 2000 characters of JSON.')
  }
  return JSON.parse(text) as Record<string, Json>
}

export function runtimeOf(options: BiscuitOptions): Runtime {
  const { store, policy } = options
  const { connectors, actionIndex } = catalogOf(options.connectors)
  const doFetch: typeof fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
  const metaCache = new WeakMap<Action, ActionMeta>()

  function metaOf(item: Action): ActionMeta {
    let meta = metaCache.get(item)
    if (!meta) {
      const { run: _run, ...rest } = item
      meta = Object.freeze(rest)
      metaCache.set(item, meta)
    }
    return meta
  }

  const settingsOf = (connectorId: string): Settings => options.settings?.[connectorId] ?? {}

  return {
    options,
    store,
    policy,
    now: options.now ?? (() => new Date()),
    fetch: doFetch,
    connectors,
    metaOf,
    settingsOf,

    connectorOf(id) {
      const connector = connectors.get(id)
      if (!connector) throw new BiscuitError('NOT_FOUND', `Connector "${id}" was not found.`)
      return connector
    },

    action(name) {
      const found = actionIndex.get(name)
      if (!found) throw new BiscuitError('NOT_FOUND', `Action "${name}" was not found.`)
      return found
    },

    actions(filter = {}) {
      const terms = (filter.search ?? '').toLowerCase().split(/\s+/).filter(Boolean)
      return [...actionIndex.values()].filter(item => fits(item, filter, terms)).map(metaOf)
    },

    authContext(connector, redirectUri = '', own) {
      return {
        async secret(name) {
          const value = await options.secrets(connector.id, name)
          if (!isString(value) || value === '') {
            throw new BiscuitError(
              'CONFIG',
              `The secret "${name}" of connector "${connector.id}" is missing.`,
            )
          }
          return value
        },
        fetch: doFetch,
        redirectUri,
        settings: own ? { ...settingsOf(connector.id), ...own } : settingsOf(connector.id),
      }
    },
  }
}
