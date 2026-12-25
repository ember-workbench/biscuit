// Events to iCalendar text.
import type { CalendarEvent, EventAttendee, EventParty } from '@biscuit-ts/core'
import { escapeParam, escapeText, fold } from './lines.js'
import { ICalError, formOf, isZone, numberOf, toWall } from './zone.js'

export interface WriteOptions {
  /** The PRODID of the calendar. Default `-//Biscuit//ical//EN`. */
  readonly prodId?: string
  /** The DTSTAMP of each event. Default: now. */
  readonly stamp?: Date
}

/** A value that is not TEXT has no escape for a line end, so a line end is dropped. */
const oneLine = (value: string): string => value.replace(/[\r\n]+/g, '')

const compact = (iso: string): string => iso.replace(/[-:]/g, '').replace(/\.\d+/, '')

const RESPONSES = {
  'needs-action': 'NEEDS-ACTION',
  accepted: 'ACCEPTED',
  declined: 'DECLINED',
  tentative: 'TENTATIVE',
} as const

const ROLES = {
  required: 'ROLE=REQ-PARTICIPANT',
  optional: 'ROLE=OPT-PARTICIPANT',
  resource: 'CUTYPE=RESOURCE',
} as const

function partyLine(name: string, party: EventParty, params: readonly string[] = []): string {
  const all = [...(party.name === undefined ? [] : [`CN=${escapeParam(party.name)}`]), ...params]
  // A person with no address gets the address that Exchange writes for this case.
  const address = party.email === undefined ? 'invalid:nomail' : `mailto:${oneLine(party.email)}`
  return [name, ...all].join(';') + `:${address}`
}

const attendeeLine = (attendee: EventAttendee): string =>
  partyLine('ATTENDEE', attendee, [
    `PARTSTAT=${RESPONSES[attendee.response]}`,
    ...(attendee.role === undefined ? [] : [ROLES[attendee.role]]),
  ])

/** The parameters and the value of one time, as `;TZID=…:20260309T090000`. */
type TimeValue = (text: string) => [params: string, value: string]

/** The zone that the local times are in. A time with no zone name, or in UTC, is written with `Z`. */
const localZone = ({ timeZone }: CalendarEvent): string | undefined =>
  timeZone !== undefined && timeZone !== 'UTC' && isZone(timeZone) ? timeZone : undefined

const timeValue =
  (zone: string | undefined): TimeValue =>
  text => {
    const form = formOf(text)
    const number = numberOf(text)
    const iso = new Date(form === 'time' && zone ? toWall(zone, number) : number).toISOString()
    if (form === 'date') return [';VALUE=DATE', compact(iso.slice(0, 10))]
    const local = compact(iso.slice(0, 19))
    if (form === 'floating') return ['', local]
    return zone ? [`;TZID=${zone}`, local] : ['', `${local}Z`]
  }

/** The start, the end and the occurrence id. */
function timesOf(event: CalendarEvent, value: TimeValue): string[] {
  const line = (name: string, text: string): string => `${name}${value(text).join(':')}`
  return [
    line('DTSTART', event.start),
    line('DTEND', event.end),
    ...(event.occurrenceId === undefined ? [] : [line('RECURRENCE-ID', event.occurrenceId)]),
  ]
}

/** One line for each set of parameters: a line has one VALUE and one TZID for all its values. */
function timeLines(name: string, list: readonly string[] = [], value: TimeValue): string[] {
  const byParams = new Map<string, string[]>()
  for (const [params, item] of list.map(value))
    byParams.set(params, [...(byParams.get(params) ?? []), item])
  return [...byParams].map(([params, items]) => `${name}${params}:${items.join(',')}`)
}

const textLine = (name: string, content: string | undefined): string[] =>
  content === undefined ? [] : [`${name}:${escapeText(content)}`]

const plainLine = (name: string, content: string | undefined): string[] =>
  content === undefined ? [] : [`${name}:${oneLine(content)}`]

const recurrenceLines = (event: CalendarEvent, value: TimeValue): string[] => [
  ...plainLine('RRULE', event.recurrence?.rule),
  ...timeLines('RDATE', event.recurrence?.dates, value),
  ...timeLines('EXDATE', event.recurrence?.exceptions, value),
]

function eventLines(event: CalendarEvent, stamp: string): string[] {
  if (event.uid === undefined || event.uid === '')
    throw new ICalError('An event needs a `uid` to be in an iCalendar text.')
  const value = timeValue(localZone(event))
  return [
    'BEGIN:VEVENT',
    `UID:${escapeText(event.uid)}`,
    `DTSTAMP:${stamp}`,
    ...timesOf(event, value),
    ...textLine('SUMMARY', event.title),
    ...textLine('DESCRIPTION', event.description),
    ...textLine('LOCATION', event.location),
    `STATUS:${event.status.toUpperCase()}`,
    `TRANSP:${event.transparency === 'free' ? 'TRANSPARENT' : 'OPAQUE'}`,
    ...recurrenceLines(event, value),
    ...(event.organizer ? [partyLine('ORGANIZER', event.organizer)] : []),
    ...(event.attendees ?? []).map(attendeeLine),
    ...plainLine('CONFERENCE;VALUE=URI', event.meetingUrl),
    'END:VEVENT',
  ]
}

/**
 * Writes events as one iCalendar text (RFC 5545), with CRLF line ends and folded lines.
 * Each event needs a `uid`. A changed instance of a series is its own event, with the `uid`
 * of the series and an `occurrenceId`.
 *
 * `calendar`, `series` and the `person` of each party are refs of the mirror. iCalendar has no
 * place for them, so they are not in the text.
 */
export function writeICalendar(
  events: readonly CalendarEvent[],
  options: WriteOptions = {},
): string {
  const stamp = `${compact((options.stamp ?? new Date()).toISOString().slice(0, 19))}Z`
  // shortcut: no VTIMEZONE is written for a TZID, upgrade when a reader that needs it shows.
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    `PRODID:${escapeText(options.prodId ?? '-//Biscuit//ical//EN')}`,
    ...events.flatMap(event => eventLines(event, stamp)),
    'END:VCALENDAR',
  ]
  return lines.map(line => `${fold(line)}\r\n`).join('')
}
