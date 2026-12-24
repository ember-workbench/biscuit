// The Postgres implementation of the `Store` contract of `@biscuit-ts/core`.
//
// Tenancy: each tenant table has a `tenant` column, and each statement on such a table filters
// by it. A method with no tenant argument (`getCredentials`, the sync state methods) first reads
// the tenant of the connection id, then filters by that tenant. Three statements cross tenants
// on purpose, and each is a read: `findConnections` (a webhook has no tenant yet), the lookup of
// the tenant of a connection id, the row list of `reencryptCredentials`, and
// `listSyncableConnections` (the worker serves each tenant). `deliveries` has no tenant: a
// delivery id belongs to a service, and the webhook has no tenant yet. `leases` has none either:
// a lease key names a job.
import type { Connection, Lease, Store } from '@biscuit-ts/core'
import { approvalMethods } from './approvals.js'
import { connectionMethods, credentialMethods } from './connections.js'
import { contextOf } from './context.js'
import type { EncryptionKeyInput } from './crypto.js'
import { encryptionKeys } from './crypto.js'
import type { Db } from './db.js'
import { deliveryMethods } from './deliveries.js'
import { embeddingsOf } from './embeddings.js'
import { StoreError } from './errors.js'
import { linkMethods } from './links.js'
import { runMigrations, sqlName, vectorSchema } from './migrations.js'
import { mirrorMethods } from './mirror.js'
import { queryMethod, semanticWeights } from './query.js'
import { syncMethods } from './sync-state.js'

/** Turns texts into vectors, one for each text, in the same order. */
export type Embed = (texts: string[]) => Promise<number[][]>

export interface PostgresStoreOptions {
  readonly db: Db
  /** 32 random bytes as base64 or hex, or `{ current, previous }` to rotate. */
  readonly encryptionKey: EncryptionKeyInput
  /** The schema of the tables. Default `biscuit`. */
  readonly schema?: string
  /**
   * `true`: `migrate` adds row level security policies on `biscuit.tenant`, and the store sets
   * it in a transaction for each call. Keep the value the same for the life of the database.
   */
  readonly rowLevelSecurity?: boolean
  /** With the pgvector extension: the store keeps an embedding for each record and uses it in search. */
  readonly embed?: Embed
  /** The length of each vector. With it, `migrate` makes an HNSW index. */
  readonly embeddingDimensions?: number
  /** The text search configuration of the `search` column. Set it before the first `migrate`. Default `english`. */
  readonly language?: string
  readonly semantic?: {
    /** The part of the score that comes from the vector, 0 to 1. Default 0.5. */
    readonly weight?: number
    /** How many nearest records the vector search adds to the text matches. Default 100. */
    readonly candidates?: number
    /** A nearest record needs more than this cosine similarity. Default 0. */
    readonly minSimilarity?: number
  }
  /** Gets each error of `embed`. A failed embedding never fails a write or a query. */
  readonly onEmbedError?: (error: unknown) => void
  /** `claimDelivery` forgets a delivery id after this time. Default 7 days. */
  readonly deliveryTtlMs?: number
}

export interface PostgresStore extends Store {
  /** Makes or updates the tables. Safe to call at each start, from each process. */
  migrate(): Promise<void>
  /** Closes the database, when the adapter owns it. */
  close(): Promise<void>
  releaseDelivery(connector: string, deliveryId: string): Promise<void>
  /**
   * Takes the lease of a key. The expiry uses the clock of the database, so the clocks of the
   * processes do not matter. See `Store.lease` of `@biscuit-ts/core`.
   */
  lease(key: string, ttlMs: number): Promise<Lease | undefined>
  /** The connections of each tenant that are not removed, in pages. Server code only. */
  listSyncableConnections(options?: {
    limit?: number
    cursor?: string
  }): Promise<{ connections: readonly Connection[]; cursor?: string }>
  /** Deletes delivery ids older than `olderThanMs` (default: `deliveryTtlMs`). Returns the count. */
  purgeDeliveries(olderThanMs?: number): Promise<number>
  /** Seals each credentials row again that an earlier key sealed. Returns the count. */
  reencryptCredentials(): Promise<number>
  /** `true` when the store keeps embeddings: `embed` is set, and the database has pgvector and the table. */
  semanticSearch(): Promise<boolean>
  /** Embeds records of a tenant that have no current embedding. Returns the count. */
  embedPending(tenant: string, limit?: number): Promise<number>
}

const DAY_MS = 86_400_000

function checkedDimensions(dimensions: number | undefined): number | undefined {
  if (dimensions !== undefined && (!Number.isInteger(dimensions) || dimensions < 1))
    throw new StoreError('INVALID', '`embeddingDimensions` must be a positive whole number.')
  return dimensions
}

export function postgresStore(options: PostgresStoreOptions): PostgresStore {
  const { db, embed } = options
  const keys = encryptionKeys(options.encryptionKey)
  const schema = sqlName(options.schema ?? 'biscuit', 'The schema')
  const language = sqlName(options.language ?? 'english', 'The language')
  const rowLevelSecurity = options.rowLevelSecurity === true
  const weights = semanticWeights(options.semantic)
  const dimensions = checkedDimensions(options.embeddingDimensions)

  const context = contextOf(db, `"${schema}"`, rowLevelSecurity)
  const embeddings = embeddingsOf(context, embed, options.onEmbedError ?? (() => {}))
  const { semanticSearch, embedPending } = embeddings

  const store: PostgresStore = {
    async migrate() {
      const vs = embed ? await vectorSchema(db, true) : undefined
      await runMigrations(db, {
        schema,
        language,
        rowLevelSecurity,
        ...(vs === undefined ? {} : { vector: vs }),
        ...(dimensions === undefined ? {} : { embeddingDimensions: dimensions }),
      })
      embeddings.forget()
    },

    async close() {
      await db.close?.()
    },

    ...connectionMethods(context, keys),
    ...credentialMethods(context, keys),
    ...mirrorMethods(context, embeddings),
    query: queryMethod(context, embeddings, language, weights),
    ...linkMethods(context),
    ...syncMethods(context),
    ...deliveryMethods(context, options.deliveryTtlMs ?? 7 * DAY_MS, () => store.purgeDeliveries()),
    ...approvalMethods(context),
    semanticSearch,
    embedPending,
  }
  return store
}
