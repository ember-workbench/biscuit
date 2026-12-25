import { sha256Hex } from './state.js'
import { refKey, sameRef, toRef } from './util.js'
import type { Connector, Link, MirrorRecord, PersonRule, RecordRef, Store } from './types.js'

/** The relation from a person to the key that a person rule gave. An index, not a record. */
export const PERSON_KEY_RELATION = 'person-key'
const MAX_MENTIONS = 500

export interface LinkPassOptions {
  readonly store: Pick<Store, 'putLinks' | 'clearLinks' | 'links'>
  /** Each connector whose `references` read the text. */
  readonly connectors: Iterable<Pick<Connector, 'id' | 'references'>>
  readonly personRules?: readonly PersonRule[]
  readonly tenant: string
  /** The records that changed. */
  readonly records: readonly MirrorRecord[]
  /** The records that were deleted. Their links from the link pass are removed. */
  readonly deleted?: readonly RecordRef[]
}

/** Matches people by email, without case. */
export const emailRule: PersonRule = {
  name: 'email',
  key(person) {
    const email = person.email?.trim().toLowerCase()
    return email ? email : undefined
  },
}

/** The index entry that each person with one key links to. The key is hashed. */
export function personKeyRef(rule: string, key: string): RecordRef {
  return { connector: 'biscuit', type: PERSON_KEY_RELATION, id: sha256Hex(`${rule}\n${key}`) }
}

type Reference = NonNullable<Connector['references']>[number]

/** A copy with the `g` flag, so the `lastIndex` of the pattern of the connector stays as it is. */
function globalCopy({ source, flags }: RegExp): RegExp {
  return new RegExp(source, flags.includes('g') ? flags : `${flags}g`)
}

/** The link that a match gives. A record does not mention itself. */
function mentionOf(
  from: RecordRef,
  reference: Reference,
  match: RegExpExecArray,
): Link | undefined {
  const to = reference.resolve(match)
  if (!to || sameRef(to, from)) return undefined
  const source = /^https?:\/\//i.test(match[0]) ? 'url' : 'key'
  return { from, to: toRef(to), relation: 'mentions', source }
}

/** Each match of each pattern in the text. */
function* matchesOf(
  text: string,
  connectors: Iterable<Pick<Connector, 'id' | 'references'>>,
): Generator<{ reference: Reference; match: RegExpExecArray }> {
  for (const connector of connectors) {
    for (const reference of connector.references ?? []) {
      for (const match of text.matchAll(globalCopy(reference.pattern))) yield { reference, match }
    }
  }
}

/** Finds the `mentions` links of one text. */
export function findMentions(
  from: RecordRef,
  text: string,
  connectors: Iterable<Pick<Connector, 'id' | 'references'>>,
): Link[] {
  const links = new Map<string, Link>()
  for (const { reference, match } of matchesOf(text, connectors)) {
    if (links.size >= MAX_MENTIONS) break
    const link = mentionOf(from, reference, match)
    if (!link) continue
    const key = refKey(link.to)
    // A URL is the stronger proof, so it wins over a key to the same record.
    if (!links.has(key) || link.source === 'url') links.set(key, link)
  }
  return [...links.values()]
}

/** One person in the link pass, and the source of the links that one rule gives. */
interface PersonPass {
  readonly store: LinkPassOptions['store']
  readonly tenant: string
  readonly ref: RecordRef
  readonly source: string
}

/** The records that say they are the same person as this one. */
async function peersOf({ store, tenant, ref, source }: PersonPass): Promise<RecordRef[]> {
  return (await store.links(tenant, ref))
    .filter(link => link.source === source)
    .filter(link => link.relation === 'same-person' && sameRef(link.to, ref))
    .map(link => link.from)
    .filter(peer => !sameRef(peer, ref))
}

/** Links the person to its key, and to each other person with that key. Returns their keys. */
async function join(
  { store, tenant, ref, source }: PersonPass,
  keyRef: RecordRef,
): Promise<ReadonlySet<string>> {
  const members = new Map<string, RecordRef>()
  for (const link of await store.links(tenant, keyRef)) {
    if (link.relation !== PERSON_KEY_RELATION || link.source !== source) continue
    if (!sameRef(link.to, keyRef) || sameRef(link.from, ref)) continue
    members.set(refKey(link.from), toRef(link.from))
  }
  const links: Link[] = [{ from: ref, to: keyRef, relation: PERSON_KEY_RELATION, source }]
  for (const member of members.values()) {
    links.push({ from: ref, to: member, relation: 'same-person', source })
    links.push({ from: member, to: ref, relation: 'same-person', source })
  }
  await store.putLinks(tenant, links)
  return new Set(members.keys())
}

/** Removes the link of a person who was the same before. The other links of that person stay. */
async function leave({ store, tenant, ref, source }: PersonPass, peer: RecordRef): Promise<void> {
  const own = (await store.links(tenant, peer)).filter(
    link => link.source === source && sameRef(link.from, peer),
  )
  const keep = own.filter(link => !sameRef(link.to, ref))
  await store.clearLinks(tenant, peer, source)
  if (keep.length > 0) await store.putLinks(tenant, keep)
}

async function linkPerson(
  { store, tenant }: LinkPassOptions,
  ref: RecordRef,
  rule: PersonRule,
  key: string | undefined,
): Promise<void> {
  const pass: PersonPass = { store, tenant, ref, source: `rule:${rule.name}` }
  const oldPeers = await peersOf(pass)
  await store.clearLinks(tenant, ref, pass.source)
  const members =
    key === undefined ? new Set<string>() : await join(pass, personKeyRef(rule.name, key))
  // A person who was the same before, and is not now, still has a link to this record.
  for (const peer of oldPeers) {
    if (!members.has(refKey(peer))) await leave(pass, peer)
  }
}

/** Removes the links that the text of a record gave. */
async function clearMentions({ store, tenant }: LinkPassOptions, ref: RecordRef): Promise<void> {
  await store.clearLinks(tenant, ref, 'url')
  await store.clearLinks(tenant, ref, 'key')
}

/** The key that a rule gives to a record. Only a person has one. */
function personKey(rule: PersonRule, record: MirrorRecord): string | undefined {
  if (record.deleted || record.shared?.type !== 'person') return undefined
  return rule.key(record.shared, record) || undefined
}

/** Links one record that changed. */
async function linkRecord(
  options: LinkPassOptions,
  connectors: LinkPassOptions['connectors'],
  record: MirrorRecord,
): Promise<void> {
  const { store, tenant, personRules } = options
  const ref = toRef(record)
  await clearMentions(options, ref)
  if (!record.deleted && record.text) {
    const mentions = findMentions(ref, record.text, connectors)
    if (mentions.length > 0) await store.putLinks(tenant, mentions)
  }
  for (const rule of personRules ?? [])
    await linkPerson(options, ref, rule, personKey(rule, record))
}

/**
 * The link pass. For each changed record it replaces the `mentions` links that the text gives,
 * and, for a person, the `same-person` links that the person rules give.
 */
export async function linkRecords(options: LinkPassOptions): Promise<void> {
  if (!options.tenant) return
  const connectors = [...options.connectors]
  for (const gone of options.deleted ?? []) {
    const ref = toRef(gone)
    await clearMentions(options, ref)
    for (const rule of options.personRules ?? []) await linkPerson(options, ref, rule, undefined)
  }
  for (const record of options.records) await linkRecord(options, connectors, record)
}
