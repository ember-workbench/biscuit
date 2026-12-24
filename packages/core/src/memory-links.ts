// The links of the memory store.
import { copy, need } from './memory-util.js'
import type { Link, RecordRef, Store } from './types.js'
import { refKey, sameRef, toRef } from './util.js'

function linkKey(link: Link): string {
  return JSON.stringify([refKey(link.from), refKey(link.to), link.relation, link.source])
}

interface LinkStore extends Pick<Store, 'putLinks' | 'clearLinks' | 'links'> {
  /** Removes the links of refs that no connection of the tenant holds any more. */
  unlink(tenant: string, gone: readonly RecordRef[]): void
}

export function linkStore(isHeld: (tenant: string, ref: RecordRef) => boolean): LinkStore {
  const links = new Map<string, Map<string, Link>>()
  const tenantLinks = (tenant: string): Map<string, Link> => {
    let map = links.get(tenant)
    if (!map) {
      map = new Map()
      links.set(tenant, map)
    }
    return map
  }
  const unlink = (tenant: string, gone: readonly RecordRef[]): void => {
    const map = links.get(tenant)
    if (!map) return
    for (const ref of gone) {
      if (isHeld(tenant, ref)) continue
      for (const [key, link] of map) {
        if (sameRef(link.from, ref) || sameRef(link.to, ref)) map.delete(key)
      }
    }
  }

  return {
    unlink,
    async putLinks(tenant, added) {
      const map = tenantLinks(need(tenant))
      for (const link of added) {
        const clean: Link = {
          from: toRef(link.from),
          to: toRef(link.to),
          relation: link.relation,
          source: link.source,
        }
        map.set(linkKey(clean), clean)
      }
    },
    async clearLinks(tenant, from, source) {
      const map = links.get(need(tenant))
      if (!map) return
      for (const [key, link] of map) {
        if (sameRef(link.from, from) && (source === undefined || link.source === source)) {
          map.delete(key)
        }
      }
    },
    async links(tenant, ref) {
      const map = links.get(need(tenant))
      if (!map) return []
      return [...map.values()]
        .filter(link => sameRef(link.from, ref) || sameRef(link.to, ref))
        .map(copy)
    },
  }
}
