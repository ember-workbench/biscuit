// The map for `<Chat @toolComponents>`: tool name → component.
import is from '@sindresorhus/is'
import type { ComponentLike } from '@glint/template'
import {
  BiscuitActionTool,
  BiscuitLinksTool,
  BiscuitRecordTool,
  BiscuitRecordsTool,
  type BiscuitToolSignature,
} from './components/tools.gts'

export type BiscuitToolComponent = ComponentLike<BiscuitToolSignature>

/**
 * A component for each tool of `@biscuit-ts/tools` that has a fixed name. `biscuit_find_actions`
 * and `biscuit_list_connections` are not here: the chat shows them with its default.
 *
 *   <Chat @toolComponents={{biscuitToolComponents}} … />
 */
export const biscuitToolComponents: Readonly<Record<string, BiscuitToolComponent>> = Object.freeze({
  biscuit_query: BiscuitRecordsTool,
  biscuit_search: BiscuitRecordsTool,
  biscuit_get_record: BiscuitRecordTool,
  biscuit_links: BiscuitLinksTool,
  biscuit_run_action: BiscuitActionTool,
})

/** The tool names of Biscuit itself. A tool of one action never has one of these names. */
const META_TOOLS: ReadonlySet<string> = new Set([
  'biscuit_find_actions',
  'biscuit_run_action',
  'biscuit_query',
  'biscuit_search',
  'biscuit_get_record',
  'biscuit_links',
  'biscuit_list_connections',
])

/**
 * The component for one tool name. A fixed name gives its component. Each other name is a
 * tool of one action (`github_issues_create`), and gives `BiscuitActionTool`. `undefined` for
 * the two tools that have no component.
 */
export function biscuitToolComponentFor(toolName: string): BiscuitToolComponent | undefined {
  if (Object.hasOwn(biscuitToolComponents, toolName)) return biscuitToolComponents[toolName]
  return META_TOOLS.has(toolName) ? undefined : BiscuitActionTool
}

const isActionTool = (name: unknown): name is string =>
  is.nonEmptyString(name) && !META_TOOLS.has(name)

/**
 * `<Chat @toolComponents>` takes a fixed map and reads it with `Object.hasOwn`, so a function
 * cannot stand in for it. This builds the map from the tools that the agent has:
 *
 *   const tools = createTools(biscuit, { caller, actions: ['github.issues.*'] })
 *   const toolComponents = biscuitToolComponentsFor(tools) // or a list of names
 *
 * `only` limits the tools of one action that get a component.
 */
export function biscuitToolComponentsFor(
  tools: Iterable<string | { readonly name: string }>,
  options: { only?: (toolName: string) => boolean } = {},
): Readonly<Record<string, BiscuitToolComponent>> {
  const map: Record<string, BiscuitToolComponent> = { ...biscuitToolComponents }
  for (const tool of tools) {
    const name = is.string(tool) ? tool : tool.name
    if (isActionTool(name) && (!options.only || options.only(name))) map[name] = BiscuitActionTool
  }
  return Object.freeze(map)
}
