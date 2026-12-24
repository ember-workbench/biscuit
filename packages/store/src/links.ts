// The links between records.
import type { Context } from './context.js'
import { toLink } from './rows.js'
import type { PostgresStore } from './store.js'
import { BATCH, chunks, json, need } from './values.js'

export type LinkMethods = Pick<PostgresStore, 'putLinks' | 'clearLinks' | 'links'>

export function linkMethods({ s, scoped }: Context): LinkMethods {
  return {
    async putLinks(tenant, links) {
      need(tenant)
      if (links.length === 0) return
      const items = links.map(link => ({
        fc: link.from.connector,
        ft: link.from.type,
        fi: link.from.id,
        tc: link.to.connector,
        tt: link.to.type,
        ti: link.to.id,
        relation: link.relation,
        source: link.source,
      }))
      await scoped(
        tenant,
        async tx => {
          for (const batch of chunks(items))
            await tx.query(
              `insert into ${s}.links (tenant, from_connector, from_type, from_id, to_connector,
                 to_type, to_id, relation, source)
               select $1::text, x.fc, x.ft, x.fi, x.tc, x.tt, x.ti, x.relation, x.source
               from jsonb_to_recordset($2::jsonb) as x(fc text, ft text, fi text, tc text, tt text,
                 ti text, relation text, source text)
               on conflict do nothing`,
              [tenant, json(batch)],
            )
        },
        items.length > BATCH,
      )
    },

    async clearLinks(tenant, from, source) {
      need(tenant)
      await scoped(tenant, tx =>
        tx.query(
          `delete from ${s}.links
           where tenant = $1 and from_connector = $2 and from_type = $3 and from_id = $4
             and ($5::text is null or source = $5)`,
          [tenant, from.connector, from.type, from.id, source ?? null],
        ),
      )
    },

    async links(tenant, ref) {
      need(tenant)
      const { rows } = await scoped(tenant, tx =>
        tx.query(
          `select from_connector, from_type, from_id, to_connector, to_type, to_id, relation, source
           from ${s}.links
           where tenant = $1 and (
             (from_connector = $2 and from_type = $3 and from_id = $4) or
             (to_connector = $2 and to_type = $3 and to_id = $4))
           order by from_connector, from_type, from_id, to_connector, to_type, to_id, relation, source`,
          [tenant, ref.connector, ref.type, ref.id],
        ),
      )
      return rows.map(toLink)
    },
  }
}
