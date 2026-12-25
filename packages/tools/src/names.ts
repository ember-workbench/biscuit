import { BiscuitError } from '@biscuit-ts/core'

/** The pattern that model APIs accept for a tool name. */
export const TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/
export const MAX_TOOL_NAME_LENGTH = 64

const HASH_LENGTHS = [8, 12, 16] as const

/** FNV-1a, 64 bits, as 16 hex characters. Stable in each runtime. No crypto module is needed. */
export function stableHash(text: string): string {
  let hash = 0xcbf29ce484222325n
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= BigInt(byte)
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn
  }
  return hash.toString(16).padStart(16, '0')
}

function sanitize(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_')
}

function withHash(name: string, length: number): string {
  const base = sanitize(name).slice(0, MAX_TOOL_NAME_LENGTH - length - 1)
  return `${base}_${stableHash(name).slice(0, length)}`
}

/**
 * The tool name of one action name, with no view of the other names:
 * `github.issues.create` gives `github_issues_create`. A name over 64 characters is cut and
 * gets a hash of the full name. Use `createToolNames` for a set of names: it also removes clashes.
 */
export function toolName(actionName: string): string {
  const plain = sanitize(actionName)
  return fits(plain) ? plain : withHash(actionName, HASH_LENGTHS[0])
}

export interface ToolNames {
  /** The tool name of an action. Throws `NOT_FOUND` for a name that is not in the set. */
  toolName(actionName: string): string
  /** The action name of a tool name, or `undefined`. */
  actionName(toolName: string): string | undefined
  /** Each pair, in the order of the input. */
  readonly entries: readonly (readonly [actionName: string, toolName: string])[]
}

/** `true` for a text that is not empty and has 64 characters or fewer. */
const fits = (name: string): boolean => name.length > 0 && name.length <= MAX_TOOL_NAME_LENGTH

/**
 * Gives each name its candidate, when no other name has the same one and it is free. Returns
 * the names that got none, in groups of one candidate.
 */
function assignFree(
  names: readonly string[],
  candidateOf: (name: string) => string,
  assigned: Map<string, string>,
  reserved: ReadonlySet<string>,
): string[] {
  const taken = new Set([...assigned.values(), ...reserved])
  const groups = new Map<string, string[]>()
  for (const name of names) {
    const candidate = candidateOf(name)
    groups.set(candidate, [...(groups.get(candidate) ?? []), name])
  }
  const pending: string[] = []
  for (const [candidate, members] of groups) {
    const isFree = fits(candidate) && !taken.has(candidate)
    if (members.length === 1 && isFree) assigned.set(members[0]!, candidate)
    else pending.push(...members)
  }
  return pending
}

/**
 * Maps each action name to a tool name that model APIs accept, and back.
 * The result depends only on the set of names, not on their order:
 * - `.` and each other character outside `[a-zA-Z0-9_-]` becomes `_`.
 * - Names that clash after that step each get a hash suffix. So does a name over 64
 *   characters, and a name that is in `reserved`.
 */
export function createToolNames(
  actionNames: Iterable<string>,
  options: { reserved?: Iterable<string> } = {},
): ToolNames {
  const names = [...new Set(actionNames)]
  const reserved = new Set(options.reserved ?? [])
  const assigned = new Map<string, string>()
  let pending = assignFree(names, sanitize, assigned, reserved)
  // A hashed name can clash with a plain name or with another hashed name. That is very
  // rare: the names that clash try again with a longer hash.
  for (const length of HASH_LENGTHS) {
    pending = assignFree(pending, name => withHash(name, length), assigned, reserved)
  }
  if (pending.length > 0) {
    throw new BiscuitError('CONFIG', `No unique tool name for: ${pending.slice(0, 5).join(', ')}`)
  }

  const reverse = new Map<string, string>()
  for (const [action, tool] of assigned) reverse.set(tool, action)
  return {
    toolName(actionName) {
      const tool = assigned.get(actionName)
      if (tool === undefined) {
        throw new BiscuitError('NOT_FOUND', `No tool name for the action "${actionName}".`)
      }
      return tool
    },
    actionName: tool => reverse.get(tool),
    entries: names.map(name => [name, assigned.get(name)!] as const),
  }
}
