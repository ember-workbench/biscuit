// Semantic search: one vector for each record, in a table of its own, when `embed` is set.
import type { RecordRef } from '@biscuit-ts/core'
import type { Context } from './context.js'
import type { Row } from './db.js'
import { StoreError } from './errors.js'
import { vectorSchema } from './migrations.js'
import { refSet } from './rows.js'
import type { Embed, PostgresStore } from './store.js'
import { json, need } from './values.js'

const EMBED_BATCH = 64
const EMBED_CHARS = 8000
const CONTENT = `left(coalesce(r.title, '') || E'\\n' || coalesce(r.text, ''), ${EMBED_CHARS})`

function vectorText(values: readonly number[]): string {
  if (!Array.isArray(values) || values.length === 0 || !values.every(Number.isFinite))
    throw new StoreError(
      'INVALID',
      '`embed` must return one array of finite numbers for each text.',
    )
  return `[${values.join(',')}]`
}

export interface Embeddings extends Pick<PostgresStore, 'semanticSearch' | 'embedPending'> {
  /** The schema of the vector extension when the store keeps embeddings, else `undefined`. */
  vectorOf(): Promise<string | undefined>
  /** Looks again for the extension and the table at the next call. */
  forget(): void
  /** Embeds records that a write changed. It never throws. */
  embedRefs(tenant: string, connectionId: string, refs: readonly RecordRef[]): Promise<void>
  /** The vector of a search text. `undefined`: `embed` failed. */
  embedSearch(search: string): Promise<string | undefined>
}

export function embeddingsOf(
  { db, s, scoped }: Context,
  embed: Embed | undefined,
  onEmbedError: (error: unknown) => void,
): Embeddings {
  /** The schema of the vector extension when the store keeps embeddings, else `undefined`. */
  let vector: Promise<string | undefined> | undefined
  const vectorOf = (): Promise<string | undefined> => {
    if (!embed) return Promise.resolve(undefined)
    vector ??= (async () => {
      const found = await vectorSchema(db, false)
      if (found === undefined) return undefined
      const table = await db.query<{ t: string | null }>(`select to_regclass($1)::text as t`, [
        `${s}.embeddings`,
      ])
      return table.rows[0]?.t ? found : undefined
    })().catch(() => {
      vector = undefined
      return undefined
    })
    return vector
  }

  /** Embeds rows `{connection_id, connector, type, id, content, hash}` and stores the vectors. */
  const embedRows = async (tenant: string, vs: string, rows: readonly Row[]): Promise<number> => {
    let count = 0
    for (let start = 0; start < rows.length; start += EMBED_BATCH) {
      const batch = rows.slice(start, start + EMBED_BATCH)
      const vectors = await embed!(batch.map(row => row.content as string))
      if (vectors.length !== batch.length)
        throw new StoreError('INVALID', '`embed` must return one vector for each text.')
      const items = batch.map((row, index) => ({
        connection_id: row.connection_id,
        connector: row.connector,
        type: row.type,
        id: row.id,
        hash: row.hash,
        embedding: vectorText(vectors[index]!),
      }))
      // The join drops a record that went away while `embed` ran.
      await scoped(tenant, tx =>
        tx.query(
          `insert into ${s}.embeddings (tenant, connection_id, connector, type, id, hash, embedding)
           select r.tenant, r.connection_id, r.connector, r.type, r.id, x.hash,
                  x.embedding::"${vs}".vector
           from jsonb_to_recordset($2::jsonb)
             as x(connection_id text, connector text, type text, id text, hash text, embedding text)
           join ${s}.records r on r.tenant = $1 and r.connection_id = x.connection_id
             and r.connector = x.connector and r.type = x.type and r.id = x.id
           on conflict (tenant, connection_id, connector, type, id) do update
             set hash = excluded.hash, embedding = excluded.embedding`,
          [tenant, json(items)],
        ),
      )
      count += batch.length
    }
    return count
  }

  const embedRefs = async (
    tenant: string,
    connectionId: string,
    refs: readonly RecordRef[],
  ): Promise<void> => {
    const vs = await vectorOf()
    if (vs === undefined || refs.length === 0) return
    try {
      const { rows } = await scoped(tenant, tx =>
        tx.query(
          `select r.connection_id, r.connector, r.type, r.id, ${CONTENT} as content,
                  md5(${CONTENT}) as hash
           from ${s}.records r
           join ${refSet('$3')}
             on x.connector = r.connector and x.type = r.type and x.id = r.id
           where r.tenant = $1 and r.connection_id = $2 and not r.deleted
             and btrim(${CONTENT}, E' \\n\\t') <> ''`,
          [tenant, connectionId, json(refs)],
        ),
      )
      await embedRows(tenant, vs, rows)
    } catch (error) {
      onEmbedError(error)
    }
  }

  return {
    vectorOf,
    embedRefs,

    forget() {
      vector = undefined
    },

    async embedSearch(search) {
      try {
        return vectorText((await embed!([search]))[0]!)
      } catch (error) {
        // Full-text search still answers.
        onEmbedError(error)
        return undefined
      }
    },

    async semanticSearch() {
      return (await vectorOf()) !== undefined
    },

    async embedPending(tenant, limit = 200) {
      need(tenant)
      const vs = await vectorOf()
      if (vs === undefined) return 0
      const { rows } = await scoped(tenant, tx =>
        tx.query(
          `select r.connection_id, r.connector, r.type, r.id, ${CONTENT} as content,
                  md5(${CONTENT}) as hash
           from ${s}.records r
           left join ${s}.embeddings e on e.tenant = r.tenant
             and e.connection_id = r.connection_id and e.connector = r.connector
             and e.type = r.type and e.id = r.id
           where r.tenant = $1 and not r.deleted and btrim(${CONTENT}, E' \\n\\t') <> ''
             and (e.id is null or e.hash <> md5(${CONTENT}))
           order by r.sort_at desc limit $2`,
          [tenant, Math.min(5000, Math.max(1, Math.trunc(limit)))],
        ),
      )
      return embedRows(tenant, vs, rows)
    },
  }
}
