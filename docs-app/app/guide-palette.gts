import Component from '@glimmer/component'
import { service } from '@ember/service'
import type RouterService from '@ember/routing/router-service'
import { modifier } from 'ember-modifier'
import type { Doc, Hit, SearchProvider, SearchQuery } from '@scribe-ts/core'
import { local } from '@scribe-ts/local'
import { CommandPalette, PaletteMachine } from '@scribe-ts/palette'

/** One search entry: a page (its h1), or one h2 or h3 section of it. */
export interface GuideEntry extends Doc {
  /** The route of the page, with `#anchor` for a section. */
  id: string
  title: string
  page: string
  text: string
}

// Vite finds the page templates at build time. Each one loads on the first search, not with the guide.
const PAGES = import.meta.glob<string>('./templates/*.gts', { query: '?raw', import: 'default' })

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', lbrace: '{', rbrace: '}' }

/** Template markup to plain text: no tags, no `{{…}}`, and the common entities decoded. */
const plain = (html: string) =>
  html
    .replace(/\{\{[\s\S]*?\}\}/g, '')
    .replace(/<[^>]*>/g, '')
    .replace(/&(\w+);/g, (all, name: string) => ENTITIES[name] ?? all)
    .replace(/\s+/g, ' ')
    .replace(/ ([.,;:])/g, '$1')
    .trim()

/** The anchor of a heading. The guide gives its headings no id, so the palette finds them by text. */
const slug = (heading: string) =>
  heading
    .toLowerCase()
    .replace(/[^\p{L}\p{N} _-]/gu, '')
    .replace(/ /g, '-')

/** Gives each heading its anchor. A page can repeat a heading: MiniSearch needs unique ids, and GitHub adds -1, -2. */
const anchors = () => {
  const seen = new Map<string, number>()
  return (heading: string) => {
    const base = slug(heading)
    const count = seen.get(base) ?? 0
    seen.set(base, count + 1)
    return count ? `${base}-${count}` : base
  }
}

/** The entries of one page template: `route` is its route name (`states`). Code blocks are not searched. */
export function entriesOf(route: string, source: string): GuideEntry[] {
  const markup = source
    .slice(source.indexOf('<template>'))
    // A page has a template for each section, in the order of the page.
    .replace(/<\/template>[^<]*<template>/g, '')
    .replace(/<pre[\s\S]*?<\/pre>/g, '')
  // [before, tag, heading, body, tag, heading, body, …]
  const parts = markup.split(/<(h[1-3])\b[^>]*>([\s\S]*?)<\/\1>/)
  const entries: GuideEntry[] = []
  const anchor = anchors()
  for (let i = 1; i < parts.length; i += 3) {
    const title = plain(parts[i + 1]!)
    const page = entries[0]?.page ?? title
    const id = parts[i] === 'h1' ? route : `${route}#${anchor(title)}`
    entries.push({ id, title, page, text: plain(parts[i + 2]!).slice(0, 300) })
  }
  return entries
}

async function loadGuide(): Promise<SearchProvider> {
  const pages = await Promise.all(
    Object.entries(PAGES).map(async ([file, load]) =>
      entriesOf(file.replace('./templates/', '').replace('.gts', ''), await load()),
    ),
  )
  const schema = { searchable: ['title', 'page', 'text'] }
  return local({ engine: 'minisearch', indexes: { guide: { schema, docs: pages.flat() } } })
}

let guide: Promise<SearchProvider> | undefined

/** The index, made once. A failed page load is not kept, so the next search tries again. */
const guideIndex = () =>
  (guide ??= loadGuide().catch((error: unknown) => {
    guide = undefined
    throw error
  }))

/** The guide index as a search provider. It reads the pages on its first search. */
const guideSearch: SearchProvider = {
  name: 'guide',
  supports: [],
  async search<T extends Doc = Doc>(index: string, query: SearchQuery) {
    return (await guideIndex()).search<T>(index, query)
  },
  async multiSearch(requests) {
    return (await guideIndex()).multiSearch(requests)
  },
}

const label = (hit: Hit) => {
  const { title, page } = hit.document as GuideEntry
  return title === page ? title : `${page} › ${title}`
}

/** Scrolls to the heading of the page whose text gives `anchor`. It waits for the page to render. */
function scrollWhenThere(anchor: string) {
  const scroll = () => {
    const anchorOf = anchors()
    const heading = [...document.querySelectorAll('main :is(h2, h3)')].find(
      (h) => anchorOf(h.textContent?.trim() ?? '') === anchor,
    )
    heading?.scrollIntoView()
    return Boolean(heading)
  }
  if (scroll()) return
  const observer = new MutationObserver(() => scroll() && observer.disconnect())
  observer.observe(document.body, { childList: true, subtree: true })
  setTimeout(() => observer.disconnect(), 10_000)
}

/** The Scribe palette over the guide: ⌘K / Ctrl+K, or the search of the header, opens it. */
export default class GuidePalette extends Component {
  @service declare router: RouterService

  palette = new PaletteMachine({
    commands: [],
    search: { provider: guideSearch, index: 'guide', label, onSelect: (hit) => this.go(hit.id) },
  })

  async go(id: string) {
    const [route, anchor] = id.split('#')
    await this.router.transitionTo(route!)
    if (anchor) scrollWhenThere(anchor)
    else window.scrollTo(0, 0)
  }

  /**
   * The search control of the shared header and footer opens this palette. On ember-workbench.dev
   * the palette of the Workbench takes its place: it searches this guide and the other tools.
   */
  listen = modifier(() => {
    const click = (event: MouseEvent) => {
      const control = (event.target as Element | null)?.closest('[data-workbench-search]')
      const shared = document.querySelector('script[src*="command-palette/boot.js"]')
      if (!control || shared || event.metaKey || event.ctrlKey || event.shiftKey) return
      event.preventDefault()
      this.palette.open()
    }
    document.addEventListener('click', click)
    return () => document.removeEventListener('click', click)
  })

  <template>
    {{! The class tells the palette of the Workbench that this guide has its own search. }}
    <span class="guide-search" hidden {{this.listen}}></span>
    <CommandPalette @palette={{this.palette}} @placeholder="Search the guide…" />
  </template>
}
