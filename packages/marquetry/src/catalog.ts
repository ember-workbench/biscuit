// The catalog of Biscuit for Marquetry: what a model can put in generated UI.
//
// Each entry has a description that the model reads and a strict schema for its props. A prop
// that the schema does not list is refused. No entry has an event, and the catalog has no
// action: generated UI can show a Biscuit component, and it can start nothing.
import { defineCatalog } from '@ember-marquetry/core'
import type { ComponentDefinition } from '@ember-marquetry/core'
import { z } from 'zod'

/** The most records that one list entry takes. Each reference makes one request. */
export const MAX_LIST_RECORDS = 50

const id = (what: string) => z.string().min(1).max(500).describe(what)

const refShape = {
  connector: id('The connector id of the record, for example "github" or "slack".'),
  type: id('The native type of the record, for example "issue", "pull_request" or "message".'),
  id: id('The id of the record in the service, as a tool result gives it.'),
}

const refSchema = z.strictObject(refShape)

const refProp = (what: string) =>
  refSchema.optional().describe(`${what} A record reference: { connector, type, id }.`)

/** The two props that each card of a shared type has next to the fields of the type. */
const sourceShape = {
  connector: z
    .string()
    .max(100)
    .optional()
    .describe('The connector id that the record comes from, for example "github".'),
  url: z
    .string()
    .max(2000)
    .optional()
    .describe(
      'The "url" of the record. Only an http or https address becomes a link. Each other address is dropped.',
    ),
}

const text = (what: string) => z.string().describe(`${what} Plain text. Markup shows as text.`)
const time = (what: string) => z.string().max(100).describe(`${what} An ISO 8601 time.`)

const personShape = {
  name: text('The name of the person.'),
  handle: z.string().optional().describe('The handle or the login, for example "@octocat".'),
  email: z.string().optional().describe('The email address.'),
  avatarUrl: z
    .string()
    .optional()
    .describe(
      'Accepted and not shown: a card of generated UI loads no image. BiscuitRecordCard shows the avatar.',
    ),
  bot: z.boolean().optional().describe('True for a bot or an app.'),
}

const messageShape = {
  body: text('The text of the message.'),
  author: refProp('The person who sent it.'),
  thread: refProp('The thread that holds it.'),
  sentAt: time('When it was sent.').optional(),
}

const threadShape = {
  title: text('The title of the thread.').optional(),
  container: z
    .string()
    .optional()
    .describe('The channel, the issue or the page that holds the thread.'),
  author: refProp('The person who started it.'),
  startedAt: time('When it started.').optional(),
  resolved: z.boolean().optional().describe('True when the thread is resolved.'),
}

const workItemShape = {
  title: text('The title of the issue, the pull request, the page or the flag.'),
  body: text('The body.').optional(),
  key: z.string().optional().describe('The key that a person uses: "#123" or "ENG-42".'),
  state: z
    .enum(['open', 'in-progress', 'done', 'cancelled'])
    .describe('The shared state of the work item.'),
  stateLabel: z
    .string()
    .optional()
    .describe('The state name in the service, for example "In review".'),
  kind: z.string().describe('The kind: "issue", "pull-request", "page", "flag" and so on.'),
  author: refProp('The person who made it.'),
  assignees: z
    .array(refSchema)
    .max(100)
    .optional()
    .describe('The people it is assigned to. Each one is a record reference.'),
  repo: refProp('The repo that holds it.'),
  labels: z.array(z.string()).max(100).optional().describe('The label names.'),
  createdAt: time('When it was made.').optional(),
  closedAt: time('When it was closed.').optional(),
}

const repoShape = {
  name: text('The short name of the repo.'),
  fullName: z.string().optional().describe('The full name, for example "acme/app".'),
  description: text('The description of the repo.').optional(),
  private: z.boolean().optional().describe('True for a private repo.'),
  defaultBranch: z.string().optional().describe('The default branch, for example "main".'),
}

const partyShape = {
  person: refProp('The record of the person.'),
  name: text('The name of the person.').optional(),
  email: z.string().max(500).optional().describe('The email address.'),
}

/** A start or an end of an event. The same three forms as `CalendarEvent` of core. */
const eventTime = (what: string) =>
  z
    .string()
    .max(100)
    .describe(
      `${what} A time with a zone ("2026-03-09T16:00:00Z"), a date for an all-day event ("2026-03-09"), or a floating time ("2026-03-09T09:00:00").`,
    )

const eventShape = {
  title: text('The title of the event.').optional(),
  description: text('The description.').optional(),
  start: eventTime('When it starts.'),
  end: eventTime('When it ends. The end is exclusive.'),
  allDay: z.boolean().optional().describe('True for an all-day event.'),
  timeZone: z
    .string()
    .max(100)
    .optional()
    .describe('The IANA zone of the event, for example "America/Vancouver".'),
  status: z.enum(['confirmed', 'tentative', 'cancelled']).describe('The status of the event.'),
  transparency: z
    .enum(['busy', 'free'])
    .describe('"busy" when the event takes the time of its calendar, "free" when it does not.'),
  location: text('The place.').optional(),
  meetingUrl: z
    .string()
    .max(2000)
    .optional()
    .describe('The address of the call. Only an http or https address becomes a link.'),
  organizer: z.strictObject(partyShape).optional().describe('The person who organizes it.'),
  attendees: z
    .array(
      z.strictObject({
        ...partyShape,
        response: z
          .enum(['needs-action', 'accepted', 'declined', 'tentative'])
          .describe('The answer of the attendee.'),
        role: z
          .enum(['required', 'optional', 'resource'])
          .optional()
          .describe('"resource" for a room or equipment.'),
      }),
    )
    .max(500)
    .optional()
    .describe('The people who are invited, each with a response.'),
  calendar: refProp('The calendar that holds it.'),
  uid: z.string().max(1000).optional().describe('The iCalendar UID of the event.'),
  recurrence: z
    .strictObject({
      rule: z
        .string()
        .max(1000)
        .optional()
        .describe('The RFC 5545 rule, for example "FREQ=WEEKLY;BYDAY=MO".'),
      dates: z.array(z.string().max(100)).max(1000).optional().describe('More start times.'),
      exceptions: z
        .array(z.string().max(100))
        .max(1000)
        .optional()
        .describe('The start times that the series skips.'),
    })
    .optional()
    .describe('How the event repeats. Only the main event of a series has it.'),
  series: refProp('The main event of the series, for one changed instance.'),
  occurrenceId: z
    .string()
    .max(100)
    .optional()
    .describe('The start of this instance in the rule of its series.'),
}

const kind = <T extends string>(value: T) =>
  z.literal(value).describe(`Always "${value}". It is the "type" of the shared record.`)

/** One shared record, as the `shared` key of a `biscuit_query` record holds it. */
const sharedSchema = z
  .discriminatedUnion('type', [
    z.strictObject({ type: kind('person'), ...personShape }),
    z.strictObject({ type: kind('message'), ...messageShape }),
    z.strictObject({ type: kind('thread'), ...threadShape }),
    z.strictObject({ type: kind('work-item'), ...workItemShape }),
    z.strictObject({ type: kind('repo'), ...repoShape }),
    z.strictObject({ type: kind('event'), ...eventShape }),
  ])
  .describe(
    'The "shared" object of a record: a person, a message, a thread, a work item, a repo or an event.',
  )

const inlineSchema = z.strictObject({ shared: sharedSchema, ...sourceShape })

const FROM_RESULT =
  'The props are the fields of the "shared" object of a biscuit_query record, plus "connector" and "url" of that record.'
const PREFER_REF =
  'Prefer BiscuitRecordCard when you have the reference of the record: it shows the current data of the mirror.'

/** The cards of the shared types: each one takes the fields of an inline record. */
const cardDefinitions = () =>
  ({
    BiscuitPersonCard: {
      description: `A person or a bot of a service: name, handle and email. ${FROM_RESULT} ${PREFER_REF}`,
      props: z.strictObject({ type: kind('person').optional(), ...personShape, ...sourceShape }),
    },
    BiscuitMessageCard: {
      description: `One message or comment: the text, the author and the time. ${FROM_RESULT} ${PREFER_REF}`,
      props: z.strictObject({ type: kind('message').optional(), ...messageShape, ...sourceShape }),
    },
    BiscuitThreadCard: {
      description: `One thread or conversation: the title, where it is, and whether it is resolved. ${FROM_RESULT} ${PREFER_REF}`,
      props: z.strictObject({ type: kind('thread').optional(), ...threadShape, ...sourceShape }),
    },
    BiscuitWorkItemCard: {
      description: `One work item: an issue, a pull request, a page or a flag, with its key, state and labels. ${FROM_RESULT} ${PREFER_REF}`,
      props: z.strictObject({
        type: kind('work-item').optional(),
        ...workItemShape,
        ...sourceShape,
      }),
    },
    BiscuitRepoCard: {
      description: `One code repository: the name, the visibility and the default branch. ${FROM_RESULT} ${PREFER_REF}`,
      props: z.strictObject({ type: kind('repo').optional(), ...repoShape, ...sourceShape }),
    },
    BiscuitEventCard: {
      description: `One calendar event: the title, the time, the status, the place, the call and the people. ${FROM_RESULT} ${PREFER_REF}`,
      props: z.strictObject({ type: kind('event').optional(), ...eventShape, ...sourceShape }),
    },
  }) satisfies Record<string, ComponentDefinition>

/** The entries with more than one record. */
const listDefinitions = () =>
  ({
    BiscuitRecordList: {
      description:
        'A list of records with an optional title. Use it for the hits of biscuit_search or the records of biscuit_query. ' +
        'Each item is a record reference (the app loads the record from the mirror) or an inline shared record. Prefer references.',
      props: z.strictObject({
        title: text('The heading of the list.').optional(),
        records: z
          .array(
            z
              .union([refSchema, inlineSchema])
              .describe(
                'A record reference { connector, type, id }, or an inline record { shared, connector, url }.',
              ),
          )
          .max(MAX_LIST_RECORDS)
          .describe(`The records, in the order to show them. At most ${MAX_LIST_RECORDS}.`),
      }),
    },
    BiscuitLinkedRecords: {
      description:
        'The records that the mirror links to one record, in groups by connector: for example the Slack threads that mention a GitHub pull request. ' +
        'Use it to show what relates to a record. You pass the reference of the record. The app reads the links and the linked records.',
      props: z.strictObject({
        ...refShape,
        title: text('The heading. Default: "Linked records".').optional(),
      }),
    },
  }) satisfies Record<string, ComponentDefinition>

/** The entries that the app loads by the id of a connection or of an approval. */
const statusDefinitions = () =>
  ({
    BiscuitConnectionStatus: {
      description:
        'The sync status of one connection: the state of the connection and the progress of each sync resource. ' +
        'Use it when the user asks whether a service is connected or up to date. The id comes from biscuit_list_connections.',
      props: z.strictObject({
        connectionId: id('The id of the connection, as biscuit_list_connections gives it.'),
      }),
    },
    BiscuitApproval: {
      description:
        'The approval card of one write that waits for a person. Use it after a tool result with the status "pending_approval": pass its "approvalId". ' +
        'The app loads the write from the server and shows what it does. Only the person can approve or reject it, with a click in the card. ' +
        'You cannot approve it, and no prop changes what the card shows. Do not say that the write ran.',
      props: z.strictObject({
        approvalId: id('The "approvalId" of the tool result with the status "pending_approval".'),
      }),
    },
  }) satisfies Record<string, ComponentDefinition>

/**
 * The definitions of the catalog. Use this to put the entries in a catalog of your own:
 *
 *   defineCatalog({ components: { ...yours, ...biscuitDefinitions() } })
 */
export function biscuitDefinitions() {
  return {
    BiscuitRecordCard: {
      description:
        'One record of a connected service (GitHub, Slack, Linear and others), loaded from the mirror by its reference. ' +
        'Use it to show a record that a biscuit_query, biscuit_search, biscuit_get_record or biscuit_links result names. ' +
        'You pass only the reference. The app reads the content, so the card always shows the real record.',
      props: z.strictObject(refShape),
    },
    ...cardDefinitions(),
    ...listDefinitions(),
    ...statusDefinitions(),
  } satisfies Record<string, ComponentDefinition>
}

export type BiscuitDefinitions = ReturnType<typeof biscuitDefinitions>

/** The name of each entry of `biscuitCatalog`. */
export type BiscuitComponentName = keyof BiscuitDefinitions

/** The output type of the props schema of one entry. */
export type BiscuitProps<Name extends BiscuitComponentName> = z.infer<
  BiscuitDefinitions[Name]['props']
>

/** A record reference, as the entries take it. */
export type BiscuitRefProps = z.infer<typeof refSchema>
/** An inline record of `BiscuitRecordList`. */
export type BiscuitInlineRecord = z.infer<typeof inlineSchema>

/**
 * The Biscuit catalog. Merge it with the catalog of your app:
 *
 *   const catalog = mergeCatalogs(appCatalog, biscuitCatalog)
 *
 * It has no action. A generated interface cannot approve, reject or run anything through it.
 */
export const biscuitCatalog = defineCatalog({ components: biscuitDefinitions() })
