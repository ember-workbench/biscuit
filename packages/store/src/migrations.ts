// The migrations of the store, in code. Never change one that is released: add a new one.
// `biscuit_migrations` records each name. `migrate` runs under an advisory lock, in one
// transaction, so two processes that start together do not collide.
import type { Db } from './db.js'
import { StoreError } from './errors.js'

/** A safe SQL name: lower case, no quotes needed. */
export function sqlName(name: string, what: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name))
    throw new StoreError(
      'INVALID',
      `${what} must be a lower-case SQL name of 63 characters or less.`,
    )
  return name
}

/** The tables that hold rows of a tenant. Row level security covers each of them. */
export const TENANT_TABLES = [
  'connections',
  'credentials',
  'records',
  'links',
  'sync_state',
  'approvals',
] as const

export interface MigrationContext {
  /** The schema, already checked and quoted. */
  readonly s: string
  /** The text search configuration, already checked. */
  readonly language: string
}

export interface Migration {
  readonly name: string
  sql(context: MigrationContext): string
}

// Key columns use the "C" collation: a keyset cursor then sorts the same way on each server.
const connectionsTable = ({ s }: MigrationContext): string => `
create table ${s}.connections (
  id text collate "C" primary key,
  tenant text collate "C" not null check (tenant <> ''),
  connector text collate "C" not null,
  kind text not null check (kind in ('user', 'install')),
  user_id text,
  account text not null,
  account_label text,
  status text not null,
  scopes text[] not null default '{}',
  meta jsonb not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant, id)
);
create index connections_tenant on ${s}.connections (tenant, connector, created_at);
create index connections_user on ${s}.connections (tenant, user_id) where user_id is not null;
create index connections_account on ${s}.connections (connector, account);
`

const credentialsTable = ({ s }: MigrationContext): string => `
create table ${s}.credentials (
  connection_id text collate "C" primary key,
  tenant text collate "C" not null check (tenant <> ''),
  sealed bytea not null,
  key_id text not null,
  updated_at timestamptz not null default now(),
  foreign key (tenant, connection_id) references ${s}.connections (tenant, id) on delete cascade
);
create index credentials_key on ${s}.credentials (key_id);
`

const recordsTable = ({ s, language }: MigrationContext): string => `
create table ${s}.records (
  tenant text collate "C" not null check (tenant <> ''),
  connection_id text collate "C" not null,
  connector text collate "C" not null,
  type text collate "C" not null,
  id text collate "C" not null,
  data jsonb not null,
  shared jsonb,
  shared_type text,
  url text,
  title text,
  text text,
  scope text,
  updated_at timestamptz,
  synced_at timestamptz not null default now(),
  deleted boolean not null default false,
  sort_at timestamptz not null generated always as (coalesce(updated_at, synced_at)) stored,
  search tsvector generated always as (
    setweight(to_tsvector('${language}', left(coalesce(title, ''), 2000)), 'A') ||
    setweight(to_tsvector('${language}', left(coalesce(text, ''), 200000)), 'B')
  ) stored,
  primary key (tenant, connection_id, connector, type, id),
  foreign key (tenant, connection_id) references ${s}.connections (tenant, id) on delete cascade
);
create index records_ref on ${s}.records (tenant, connector, type, id);
create index records_type on ${s}.records (tenant, connector, type, sort_at desc) where not deleted;
create index records_updated on ${s}.records (tenant, sort_at desc) where not deleted;
create index records_shared on ${s}.records (tenant, shared_type, sort_at desc)
  where not deleted and shared_type is not null;
create index records_scope on ${s}.records (tenant, connector, scope) where not deleted;
create index records_search on ${s}.records using gin (search);
create index records_data on ${s}.records using gin (data jsonb_path_ops);
create index records_shared_data on ${s}.records using gin (shared jsonb_path_ops);
`

const linksTable = ({ s }: MigrationContext): string => `
create table ${s}.links (
  tenant text collate "C" not null check (tenant <> ''),
  from_connector text collate "C" not null,
  from_type text collate "C" not null,
  from_id text collate "C" not null,
  to_connector text collate "C" not null,
  to_type text collate "C" not null,
  to_id text collate "C" not null,
  relation text collate "C" not null,
  source text collate "C" not null,
  created_at timestamptz not null default now(),
  primary key (tenant, from_connector, from_type, from_id, to_connector, to_type, to_id, relation, source)
);
create index links_to on ${s}.links (tenant, to_connector, to_type, to_id);
`

const syncStateTable = ({ s }: MigrationContext): string => `
create table ${s}.sync_state (
  tenant text collate "C" not null check (tenant <> ''),
  connection_id text collate "C" not null,
  resource text collate "C" not null,
  cursor text,
  phase text not null check (phase in ('backfill', 'poll')),
  last_run_at timestamptz,
  next_run_at timestamptz,
  error text,
  records bigint not null default 0,
  primary key (connection_id, resource),
  foreign key (tenant, connection_id) references ${s}.connections (tenant, id) on delete cascade
);
create index sync_state_due on ${s}.sync_state (next_run_at);
`

const deliveriesTable = ({ s }: MigrationContext): string => `
create table ${s}.deliveries (
  connector text collate "C" not null,
  delivery_id text collate "C" not null,
  seen_at timestamptz not null default now(),
  primary key (connector, delivery_id)
);
create index deliveries_seen on ${s}.deliveries (seen_at);
`

const approvalsTable = ({ s }: MigrationContext): string => `
create table ${s}.approvals (
  tenant text collate "C" not null check (tenant <> ''),
  id text collate "C" not null,
  action text not null,
  input jsonb,
  connection_id text not null,
  caller jsonb not null,
  risk text not null,
  reason text,
  state text not null check (state in ('pending', 'approved', 'rejected', 'expired', 'failed')),
  created_at timestamptz not null,
  decided_at timestamptz,
  decided_by text,
  result jsonb,
  error text,
  primary key (tenant, id)
);
create index approvals_state on ${s}.approvals (tenant, state, created_at desc);
`

export const MIGRATIONS: readonly Migration[] = [
  {
    name: '001_init',
    sql: context =>
      [
        connectionsTable,
        credentialsTable,
        recordsTable,
        linksTable,
        syncStateTable,
        deliveriesTable,
        approvalsTable,
      ]
        .map(table => table(context))
        .join(''),
  },
  {
    // One row for each lease key. Not a tenant table: a key names a job, like a delivery id.
    name: '002_leases',
    sql: ({ s }) => `
create table ${s}.leases (
  key text collate "C" primary key,
  token text not null,
  expires_at timestamptz not null
);
create index leases_expiry on ${s}.leases (expires_at);
`,
  },
]

/** The key of the advisory lock of `migrate`. */
const MIGRATE_LOCK = 3_141_114_207

const applied = async (tx: Db, s: string): Promise<Set<string>> =>
  new Set(
    (await tx.query<{ name: string }>(`select name from ${s}.biscuit_migrations`)).rows.map(
      row => row.name,
    ),
  )

const record = (tx: Db, s: string, name: string) =>
  tx.query(`insert into ${s}.biscuit_migrations (name) values ($1) on conflict (name) do nothing`, [
    name,
  ])

/**
 * Row level security for each tenant table. A statement sees a row only when
 * `biscuit.tenant` is the tenant of the row. `biscuit.system = 'on'` lets a SELECT read each
 * tenant (the store needs it to find the tenant of a connection id); it never allows a write.
 * The statements can run again: each migrate applies them, so a new table gets its policies.
 */
export function rlsSql(s: string, tables: readonly string[]): string {
  const mine = `tenant = current_setting('biscuit.tenant', true)`
  return tables
    .map(
      table => `
alter table ${s}.${table} enable row level security;
alter table ${s}.${table} force row level security;
drop policy if exists biscuit_select on ${s}.${table};
drop policy if exists biscuit_insert on ${s}.${table};
drop policy if exists biscuit_update on ${s}.${table};
drop policy if exists biscuit_delete on ${s}.${table};
create policy biscuit_select on ${s}.${table} for select
  using (${mine} or current_setting('biscuit.system', true) = 'on');
create policy biscuit_insert on ${s}.${table} for insert with check (${mine});
create policy biscuit_update on ${s}.${table} for update using (${mine}) with check (${mine});
create policy biscuit_delete on ${s}.${table} for delete using (${mine});`,
    )
    .join('\n')
}

/** The schema of the `vector` extension, or `undefined` when the server does not have it. */
export async function vectorSchema(db: Db, create: boolean): Promise<string | undefined> {
  const find = async () =>
    (
      await db.query<{ nspname: string }>(
        `select n.nspname from pg_extension e join pg_namespace n on n.oid = e.extnamespace
         where e.extname = 'vector'`,
      )
    ).rows[0]?.nspname
  const found = await find()
  if (found !== undefined || !create) return found
  try {
    // Its own transaction: a failure (no extension files, no permission) must not stop migrate.
    await db.transaction(tx => tx.query('create extension if not exists vector'))
  } catch {
    return undefined
  }
  return find()
}

export interface MigrateOptions {
  readonly schema: string
  readonly language: string
  readonly rowLevelSecurity: boolean
  /** The schema of the `vector` extension, when the store keeps embeddings. */
  readonly vector?: string
  readonly embeddingDimensions?: number
}

/** The name of the migration that makes the table of the vectors. It needs the extension. */
const EMBEDDINGS = 'embeddings_001'

/** The table of the vectors. `vector` is the schema of the extension. */
function embeddingsSql(s: string, vector: string, dimensions: number | undefined): string {
  return `
create table ${s}.embeddings (
  tenant text collate "C" not null check (tenant <> ''),
  connection_id text collate "C" not null,
  connector text collate "C" not null,
  type text collate "C" not null,
  id text collate "C" not null,
  hash text not null,
  embedding "${vector}".vector${dimensions === undefined ? '' : `(${dimensions})`} not null,
  primary key (tenant, connection_id, connector, type, id),
  foreign key (tenant, connection_id, connector, type, id)
    references ${s}.records (tenant, connection_id, connector, type, id) on delete cascade
);
${
  dimensions === undefined
    ? ''
    : `create index embeddings_hnsw on ${s}.embeddings
         using hnsw (embedding "${vector}".vector_cosine_ops);`
}`
}

export async function runMigrations(db: Db, options: MigrateOptions): Promise<void> {
  const s = `"${options.schema}"`
  await db.transaction(async tx => {
    await tx.query(`select pg_advisory_xact_lock(${MIGRATE_LOCK})`)
    await tx.query(`create schema if not exists ${s}`)
    await tx.query(
      `create table if not exists ${s}.biscuit_migrations (
         name text primary key,
         applied_at timestamptz not null default now()
       )`,
    )
    const done = await applied(tx, s)
    for (const migration of MIGRATIONS) {
      if (done.has(migration.name)) continue
      await exec(tx, migration.sql({ s, language: options.language }))
      await record(tx, s, migration.name)
    }
    if (options.vector !== undefined && !done.has(EMBEDDINGS)) {
      await exec(tx, embeddingsSql(s, options.vector, options.embeddingDimensions))
      await record(tx, s, EMBEDDINGS)
    }
    if (options.rowLevelSecurity) {
      const embeds = options.vector !== undefined || done.has(EMBEDDINGS)
      await exec(tx, rlsSql(s, [...TENANT_TABLES, ...(embeds ? ['embeddings'] : [])]))
      await record(tx, s, 'row_level_security')
    }
  })
}

/** Runs each statement of a script. A statement ends with `;` at the end of a line. */
async function exec(tx: Db, script: string): Promise<void> {
  for (const statement of script.split(/;\s*$/m)) {
    if (statement.trim() !== '') await tx.query(statement)
  }
}
