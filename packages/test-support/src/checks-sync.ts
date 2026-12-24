// The checks of the sync resources: a full pull, a pull from a middle cursor, and `fetch`.
import { isArray, isBoolean, isFunction, isString } from '@sindresorhus/is'
import type { MirrorRecord, RecordRef, SyncPage, SyncResource } from '@biscuit-ts/core'
import {
  errorText,
  finish,
  makeHarness,
  recordCheckOptions,
  refKey,
  reportChanges,
  type Add,
  type Env,
} from './checks-env.js'
import type { SyncRun } from './harness.js'
import { holdsSecret, recordProblems } from './validate.js'

/** One sync resource in a check. */
interface Trial {
  readonly env: Env
  readonly resource: SyncResource
  readonly subject: string
  readonly maxPages: number
  readonly add: Add
}

function* trialsOf(env: Env, add: Add): Generator<Trial> {
  for (const resource of env.connector.sync ?? []) {
    const subject = `sync resource "${resource.name}"`
    const maxPages = env.options.sync?.[resource.name]?.maxPages ?? 200
    yield { env, resource, subject, maxPages, add }
  }
}

/** The shape of each page of a pull. */
function checkPages({ subject, add }: Trial, pages: readonly SyncPage[]): void {
  pages.forEach((page, index) => {
    if (!isArray(page.changes)) add(subject, `page ${index + 1}: \`changes\` must be a list`)
    if (!isBoolean(page.done)) add(subject, `page ${index + 1}: \`done\` must be a boolean`)
    if (page.cursor !== undefined && !isString(page.cursor)) {
      add(subject, `page ${index + 1}: \`cursor\` must be a string`)
    }
  })
}

/** The records of a pull. It reports 20 problems at most. */
function checkRecords({ env, resource, subject, add }: Trial, run: SyncRun): void {
  if (run.records.length === 0) {
    add(subject, 'the fixture pages gave no record. Add fixture data in `options.routes`')
  }
  const options = recordCheckOptions(env, resource.types)
  let reported = 0
  reportChanges(env, run.changes, options, message => {
    if (reported++ < 20) add(subject, message)
  })
  if (holdsSecret(run.changes, env.secretValues)) add(subject, 'a record holds a token')
}

export async function checkPull(env: Env, add: Add): Promise<void> {
  for (const trial of trialsOf(env, add)) {
    const { resource, subject, maxPages } = trial
    for (const type of resource.types) {
      if (!env.connector.types.some(native => native.name === type)) {
        add(subject, `the type "${type}" is not in \`connector.types\``)
      }
    }
    const h = await makeHarness(env)
    try {
      const run = await h.sync(resource.name, { maxPages })
      if (!run.done) add(subject, `\`pull\` did not reach \`done: true\` in ${maxPages} pages`)
      checkPages(trial, run.pages)
      checkRecords(trial, run)
    } catch (error) {
      add(subject, `\`pull\` failed: ${errorText(error)}`)
    }
    finish(env, h, subject, add)
  }
}

/** A cursor in the middle of a pull, and the index of the page that gave it. */
interface Middle {
  readonly cursor: string
  readonly index: number
}

/** The middle one of the cursors that lead to a next page. */
function middleOf(pages: readonly SyncPage[]): Middle | undefined {
  const middles = pages
    .map((page, index) => ({ cursor: page.cursor, index }))
    .filter((entry): entry is Middle => entry.index < pages.length - 1 && isString(entry.cursor))
  return middles[Math.floor(middles.length / 2)]
}

/** The keys of the records that some pages name. */
function keysOf(pages: readonly SyncPage[]): Set<string> {
  return new Set(
    pages.flatMap(page =>
      page.changes.map(change => refKey(change.op === 'upsert' ? change.record : change.ref)),
    ),
  )
}

/** Compares a pull from a middle cursor with the full pull. */
function checkResumed(
  { subject, add }: Trial,
  full: readonly SyncPage[],
  index: number,
  got: ReadonlySet<string>,
): void {
  const before = keysOf(full.slice(0, index + 1))
  const after = keysOf(full.slice(index + 1))
  const all = keysOf(full)
  const missing = [...after].filter(key => !got.has(key))
  if (missing.length > 0) {
    add(
      subject,
      `the pull from the cursor of page ${index + 1} missed ${missing.length} records of the later pages`,
    )
  }
  const unknown = [...got].filter(key => !all.has(key))
  if (unknown.length > 0) {
    add(
      subject,
      `the pull from a middle cursor gave ${unknown.length} records that the full pull did not give`,
    )
  }
  const onlyBefore = [...before].filter(key => !after.has(key))
  if (onlyBefore.length > 0 && onlyBefore.every(key => got.has(key))) {
    add(
      subject,
      `the pull from the cursor of page ${index + 1} started from the beginning: the cursor is ignored`,
    )
  }
}

async function resume(trial: Trial): Promise<void> {
  const { env, resource, subject, maxPages, add } = trial
  const full = await (await makeHarness(env)).sync(resource.name, { maxPages })
  if (!full.done) return // `sync.pull` reports it.
  const middle = middleOf(full.pages)
  if (!middle) {
    if (!env.options.sync?.[resource.name]?.singlePage) {
      add(
        subject,
        'the fixture has one page, so no middle cursor exists. Add a second page, ' +
          'or set `sync.<resource>.singlePage` when the service has no pages',
      )
    }
    return
  }
  const h = await makeHarness(env)
  const resumed = await h.sync(resource.name, { cursor: middle.cursor, maxPages })
  if (!resumed.done) add(subject, 'the pull from a middle cursor did not reach `done: true`')
  checkResumed(trial, full.pages, middle.index, keysOf(resumed.pages))
  finish(env, h, subject, add)
}

export async function checkResume(env: Env, add: Add): Promise<void> {
  for (const trial of trialsOf(env, add)) {
    try {
      await resume(trial)
    } catch (error) {
      add(trial.subject, `the pull from a middle cursor failed: ${errorText(error)}`)
    }
  }
}

/** The ref of the options, else the first record of a pull that is not deleted. */
async function refToFetch({ env, resource, maxPages }: Trial): Promise<RecordRef | undefined> {
  const given = env.options.sync?.[resource.name]?.refetch
  if (given) return given
  const run = await (await makeHarness(env)).sync(resource.name, { maxPages })
  const record = run.records.find(candidate => !candidate.deleted)
  return record && { connector: record.connector, type: record.type, id: record.id }
}

function checkFetched(
  { env, resource, subject, add }: Trial,
  ref: RecordRef,
  record: MirrorRecord,
): void {
  if (refKey(record) !== refKey(ref)) {
    add(subject, `\`fetch\` of ${ref.type}/${ref.id} returned ${record.type}/${record.id}`)
  }
  const options = recordCheckOptions(env, resource.types)
  for (const message of recordProblems(record, env.connector, options)) {
    add(subject, `fetch ${ref.type}/${ref.id}: ${message}`)
  }
  if (holdsSecret(record, env.secretValues)) add(subject, 'the fetched record holds a token')
}

async function refetch(trial: Trial): Promise<void> {
  const { env, resource, subject, add } = trial
  const ref = await refToFetch(trial)
  if (!ref) {
    add(subject, 'no record to read again. Set `sync.<resource>.refetch` to a ref')
    return
  }
  const h = await makeHarness(env)
  const record = await resource.fetch?.(h.context(), ref)
  if (record) {
    checkFetched(trial, ref, record)
    // The same through the runtime, as a `refetch` change.
    await h.biscuit.apply(h.connection, [{ op: 'refetch', ref }])
    if (!(await h.store.getRecord(h.connection.tenant, ref))) {
      add(subject, `a \`refetch\` change of ${ref.type}/${ref.id} wrote no record`)
    }
  } else {
    add(subject, `\`fetch\` returned nothing for ${ref.type}/${ref.id}`)
  }
  finish(env, h, subject, add)
}

export async function checkFetch(env: Env, add: Add): Promise<void> {
  for (const trial of trialsOf(env, add)) {
    if (!isFunction(trial.resource.fetch)) continue
    if (env.options.sync?.[trial.resource.name]?.refetch === false) continue
    try {
      await refetch(trial)
    } catch (error) {
      add(trial.subject, `\`fetch\` failed: ${errorText(error)}`)
    }
  }
}
