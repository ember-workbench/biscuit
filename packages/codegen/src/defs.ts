import type { JsonSchema } from '@biscuit-ts/core'
import is from '@sindresorhus/is'
import { isDict } from './util.js'

const PREFIX = '#/$defs/'

/** The items of a list, or the entries of an object. The key of an item is its index. */
function entriesOf(schema: unknown): [string | number, unknown][] {
  if (is.array(schema)) return [...schema.entries()]
  return isDict(schema) ? Object.entries(schema) : []
}

/** The name in `#/$defs/<name>`. */
function defName(ref: unknown): string | undefined {
  return is.string(ref) && ref.startsWith(PREFIX) ? ref.slice(PREFIX.length) : undefined
}

/** The names of the definitions that a schema points at directly. `$defs` itself is not read. */
export function directRefs(schema: unknown, out = new Set<string>(), top = true): Set<string> {
  for (const [key, value] of entriesOf(schema)) {
    if (key === '$defs' && top) continue
    const name = key === '$ref' ? defName(value) : undefined
    if (name !== undefined) out.add(name)
    else if (is.object(value)) directRefs(value, out, false)
  }
  return out
}

export function defsOf(schema: JsonSchema | undefined): Readonly<Record<string, JsonSchema>> {
  const defs = schema?.['$defs']
  return isDict(defs) ? (defs as Record<string, JsonSchema>) : {}
}

export function withoutDefs(schema: JsonSchema): JsonSchema {
  if (!('$defs' in schema)) return schema
  const { $defs: _defs, ...rest } = schema
  return rest
}

export interface SharedDef {
  readonly name: string
  readonly schema: JsonSchema
  readonly json: string
  /** How many schemas have it in their `$defs`. */
  uses: number
}

function used(def: SharedDef | null): SharedDef | undefined {
  if (!def) return undefined
  def.uses++
  return def
}

/**
 * Finds the definitions that the schemas of many actions share. Two definitions are one when
 * they have one name and one content. The readers share the object, so the check is fast.
 */
export class DefRegistry {
  private readonly byObject = new WeakMap<object, SharedDef | null>()
  readonly byName = new Map<string, SharedDef>()

  /** Returns the shared definition, or `undefined` when the name has other content already. */
  register(name: string, schema: JsonSchema): SharedDef | undefined {
    const cached = this.byObject.get(schema)
    if (cached === null || cached?.name === name) return used(cached)
    const def = this.find(name, schema)
    this.byObject.set(schema, def)
    return used(def)
  }

  /** The shared definition of this name. `null`: it has other content. */
  private find(name: string, schema: JsonSchema): SharedDef | null {
    const json = JSON.stringify(schema)
    const known = this.byName.get(name)
    if (known) return known.json === json ? known : null
    const def = { name, schema, json, uses: 0 }
    this.byName.set(name, def)
    return def
  }

  /** Registers each definition of a schema. `false`: one of them clashes, keep the schema whole. */
  registerAll(schema: JsonSchema | undefined): boolean {
    let ok = true
    for (const [name, def] of Object.entries(defsOf(schema))) {
      if (!this.register(name, def)) ok = false
    }
    return ok
  }
}
