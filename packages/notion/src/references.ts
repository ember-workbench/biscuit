import type { RecordRef, Reference } from '@biscuit-ts/core'
import { NOTION } from './constants.js'
import { normalizeId } from './ids.js'

// A Notion URL ends with the id of the page: 32 hex characters, or a dashed UUID.
//   https://www.notion.so/acme/Launch-plan-1429989fe8ac4effbc8f57f56486db54
//   https://www.notion.so/1429989fe8ac4effbc8f57f56486db54
//   https://notion.so/1429989f-e8ac-4eff-bc8f-57f56486db54
// A page that is open in a database view has its id in `p`:
//   https://www.notion.so/acme/<database id>?v=<view id>&p=<page id>
// The `p` form is from use of the product. No file here confirms it.
const HOST = String.raw`(?:www\.)?notion\.so`
const URL_PATTERN = new RegExp(String.raw`https?://${HOST}/[^\s<>"'\`)\]}]*`, 'gi')

const ID_AT_END = /([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i

/**
 * The page id in a Notion URL, in the dashed form. `p` wins over the path. Returns `undefined`
 * when the URL holds no id (a login page, a help page).
 */
export function pageIdOfUrl(text: string): string | undefined {
  let url: URL
  try {
    url = new URL(text.replace(/[.,;:!?]+$/, ''))
  } catch {
    return undefined
  }
  return normalizeId(url.searchParams.get('p') ?? '') ?? pageIdOfPath(url.pathname)
}

/** The id at the end of the last part of a path. */
function pageIdOfPath(pathname: string): string | undefined {
  const last =
    pathname
      .split('/')
      .filter(part => part !== '')
      .at(-1) ?? ''
  const match = ID_AT_END.exec(last)
  // `Title-<id>`: the id starts the segment or comes after a dash.
  if (!match || (match.index > 0 && last[match.index - 1] !== '-')) return undefined
  return normalizeId(match[1]!)
}

/**
 * Finds Notion page URLs in a text. A URL does not say if its id is a page or a database: the
 * ref has the type `page`. A database that is open as a full page has such a URL too, and then
 * the link points at no record.
 */
export const references: readonly Reference[] = [
  {
    pattern: URL_PATTERN,
    resolve(match): RecordRef | undefined {
      const id = pageIdOfUrl(match[0])
      return id ? { connector: NOTION, type: 'page', id } : undefined
    },
  },
]
