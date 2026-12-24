// iCalendar text to events.
import type {
  AttendeeResponse,
  AttendeeRole,
  CalendarEvent,
  EventAttendee,
  EventParty,
  EventRecurrence,
} from '@biscuit-ts/core'
import { parseComponents, unescapeText, type Component, type Line } from './lines.js'
import { parseRule, ruleTimes, type Rule } from './rrule.js'
import { DAY, ICalError, dateText, instantText, isZone, toInstant, wallText } from './zone.js'

// ───────────────────────────── values ─────────────────────────────

interface DateValue {
  /** A wall time. For `utc`, an instant. */
  readonly wall: number
  readonly kind: 'date' | 'local' | 'utc'
}

function parseDateValue(raw: string): DateValue {
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/i.exec(raw.trim())
  if (!match) throw new ICalError(`"${raw}" is not a date or a time.`)
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(part => Number(part ?? 0))
  const wall = Date.UTC(year!, month! - 1, day, hour, minute, second)
  return { wall, kind: match[4] === undefined ? 'date' : match[7] ? 'utc' : 'local' }
}

/** A DURATION: the wall days, and the exact milliseconds after them. */
function parseDuration(raw: string): { days: number; ms: number } {
  const match = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(
    raw.trim(),
  )
  if (!match || raw.trim().length < 3) throw new ICalError(`"${raw}" is not a duration.`)
  const [weeks, days, hours, minutes, seconds] = match.slice(2).map(part => Number(part ?? 0))
  const sign = match[1] === '-' ? -1 : 1
  return {
    days: sign * (weeks! * 7 + days!),
    ms: sign * ((hours! * 60 + minutes!) * 60 + seconds!) * 1000,
  }
}

function parseOffset(raw: string): number {
  const match = /^([+-])(\d{2})(\d{2})(\d{2})?$/.exec(raw.trim())
  if (!match) throw new ICalError(`"${raw}" is not a UTC offset.`)
  const seconds = (Number(match[2]) * 60 + Number(match[3])) * 60 + Number(match[4] ?? 0)
  return (match[1] === '-' ? -1 : 1) * seconds * 1000
}

// ───────────────────────────── time zones ─────────────────────────────

interface Zone {
  /** The IANA name. Absent for a VTIMEZONE that fits no zone of the platform. */
  readonly name?: string
  instant(wall: number): number
}

interface Observance {
  readonly start: number
  readonly from: number
  readonly to: number
  readonly rule?: Rule
  readonly dates: readonly number[]
}

const first = (component: Component, name: string): Line | undefined =>
  component.lines.find(line => line.name === name)
const all = (component: Component, name: string): Line[] =>
  component.lines.filter(line => line.name === name)

function need(component: Component, name: string): Line {
  const line = first(component, name)
  if (!line) throw new ICalError(`${component.name} has no ${name}.`)
  return line
}

/**
 * The start for the times of a zone rule near a wall time. Most zone rules are yearly from a
 * start long ago. Such a rule can start one year before the wall time, with the month, the day
 * and the time of its start.
 */
function ruleStart({ freq, interval, count }: Rule, start: number, wall: number): number {
  const from = new Date(start)
  if (freq === 'YEARLY' && interval === 1 && count === undefined)
    from.setUTCFullYear(Math.max(from.getUTCFullYear(), new Date(wall).getUTCFullYear() - 1))
  return from.getTime()
}

/** The changes that the rule of an observance gives, to a wall time. */
function* ruleChanges({ rule, start, from }: Observance, wall: number): Generator<number> {
  if (!rule) return
  // UNTIL of a zone rule is in UTC. The change is at a wall time of the offset before it.
  const until = rule.until === undefined ? Infinity : parseDateValue(rule.until).wall + from
  let left = rule.count ?? Infinity
  for (const time of ruleTimes(rule, ruleStart(rule, start, wall), wall)) {
    if (time > wall || time > until || left-- <= 0) return
    yield time
  }
}

/** The last change of an observance at or before a wall time. */
function lastChange(observance: Observance, wall: number): number | undefined {
  let last: number | undefined
  const take = (time: number): void => {
    if (time <= wall && (last === undefined || time > last)) last = time
  }
  take(observance.start)
  observance.dates.forEach(take)
  for (const time of ruleChanges(observance, wall)) take(time)
  return last
}

/** The offset of a VTIMEZONE at a wall time: the offset of the last change before it. */
function vtimezoneOffsets(component: Component): (wall: number) => number {
  const observances = component.children
    .filter(child => child.name === 'STANDARD' || child.name === 'DAYLIGHT')
    .map((child): Observance => {
      const rule = first(child, 'RRULE')
      return {
        start: parseDateValue(need(child, 'DTSTART').value).wall,
        from: parseOffset(need(child, 'TZOFFSETFROM').value),
        to: parseOffset(need(child, 'TZOFFSETTO').value),
        ...(rule ? { rule: parseRule(rule.value) } : {}),
        dates: all(child, 'RDATE').flatMap(line =>
          line.value.split(',').map(item => parseDateValue(item).wall),
        ),
      }
    })
    .sort((a, b) => a.start - b.start)
  if (observances.length === 0) throw new ICalError('A VTIMEZONE has no STANDARD and no DAYLIGHT.')

  return wall => {
    let best: { at: number; observance: Observance } | undefined
    for (const observance of observances) {
      const at = lastChange(observance, wall)
      if (at !== undefined && (best === undefined || at > best.at)) best = { at, observance }
    }
    if (!best) return observances[0]!.from
    const { from, to } = best.observance
    // A wall time that the change skips uses the offset before, as `toInstant` does.
    return to > from && wall - best.at < to - from ? from : to
  }
}

/** An IANA zone with the offsets of a VTIMEZONE in each month of one year. */
function matchZone(offsetAt: (wall: number) => number, year: number): string | undefined {
  const samples = Array.from({ length: 12 }, (_, month) => Date.UTC(year, month, 15, 12))
  const wanted = samples.map(offsetAt)
  return Intl.supportedValuesOf('timeZone').find(zone =>
    samples.every((wall, index) => wall - toInstant(zone, wall) === wanted[index]),
  )
}

/** Each VTIMEZONE of a text by its TZID: in a calendar, or alone. */
function zoneDefinitions(components: readonly Component[]): Map<string, Component> {
  const definitions = new Map<string, Component>()
  const add = (component: Component): void => {
    if (component.name === 'VTIMEZONE') definitions.set(need(component, 'TZID').value, component)
  }
  for (const component of components) {
    if (component.name === 'VCALENDAR') component.children.forEach(add)
    else add(component)
  }
  return definitions
}

const platformZone = (name: string): Zone => ({ name, instant: wall => toInstant(name, wall) })

/** The zone of a name that the platform knows. */
function namedZone(tzid: string): Zone | undefined {
  if (isZone(tzid)) return platformZone(tzid)
  // Some writers put a prefix before the name: `/mozilla.org/20050126_1/Europe/Berlin`.
  const tail = /[A-Za-z_]+\/[A-Za-z0-9_+-]+(?:\/[A-Za-z_]+)?$/.exec(tzid)?.[0]
  return tail !== undefined && isZone(tail) ? platformZone(tail) : undefined
}

/** The zone of a name of Windows, such as "Pacific Standard Time", with its rules in the text. */
function definedZone(definition: Component, wall: number): Zone {
  const offsetAt = vtimezoneOffsets(definition)
  const name = matchZone(offsetAt, new Date(wall).getUTCFullYear())
  return name === undefined ? { instant: time => time - offsetAt(time) } : platformZone(name)
}

function zoneReader(components: readonly Component[]): (tzid: string, wall: number) => Zone {
  const definitions = zoneDefinitions(components)
  const read = (tzid: string, wall: number): Zone => {
    const named = namedZone(tzid)
    if (named) return named
    const definition = definitions.get(tzid)
    if (definition) return definedZone(definition, wall)
    throw new ICalError(
      `The time zone "${tzid}" is not known, and the calendar has no VTIMEZONE for it.`,
    )
  }
  const known = new Map<string, Zone>()
  return (tzid, wall) => {
    const zone = known.get(tzid) ?? read(tzid, wall)
    known.set(tzid, zone)
    return zone
  }
}

// ───────────────────────────── events ─────────────────────────────

const RESPONSES: Readonly<Record<string, AttendeeResponse>> = {
  ACCEPTED: 'accepted',
  DECLINED: 'declined',
  TENTATIVE: 'tentative',
}

function party(line: Line): EventParty {
  const email = /^mailto:(.+)$/i.exec(line.value.trim())?.[1]
  const name = line.params.CN
  return {
    ...(name === undefined || name === '' ? {} : { name }),
    ...(email === undefined ? {} : { email }),
  }
}

function attendeeRole({ params }: Line): AttendeeRole | undefined {
  const type = params.CUTYPE?.toUpperCase()
  if (type === 'ROOM' || type === 'RESOURCE') return 'resource'
  const role = params.ROLE?.toUpperCase()
  if (role === undefined) return undefined
  return role === 'OPT-PARTICIPANT' || role === 'NON-PARTICIPANT' ? 'optional' : 'required'
}

function attendee(line: Line): EventAttendee {
  const role = attendeeRole(line)
  return {
    ...party(line),
    // A delegated invitation has no answer of this person.
    response: RESPONSES[line.params.PARTSTAT?.toUpperCase() ?? ''] ?? 'needs-action',
    ...(role === undefined ? {} : { role }),
  }
}

const MEETING_PROPERTIES = ['CONFERENCE', 'X-GOOGLE-CONFERENCE', 'X-MICROSOFT-SKYPETEAMSMEETINGURL']

const meetingUrlOf = (component: Component): string | undefined =>
  MEETING_PROPERTIES.map(name => first(component, name)?.value.trim()).find(
    value => value !== undefined && value !== '',
  )

type ZoneOf = (tzid: string, wall: number) => Zone

/** A date or a time as a text in the form of `CalendarEvent.start`, with its value. */
interface Time extends DateValue {
  readonly text: string
  /** The zone of a local time with a TZID. */
  readonly zone?: Zone
}

function readTime(raw: string, line: Line, zoneOf: ZoneOf): Time {
  const value = parseDateValue(raw)
  const { wall, kind } = value
  if (kind === 'date') return { ...value, text: dateText(wall) }
  if (kind === 'utc') return { ...value, text: instantText(wall) }
  const tzid = line.params.TZID
  if (tzid === undefined) return { ...value, text: wallText(wall) }
  const zone = zoneOf(tzid, wall)
  return { ...value, text: instantText(zone.instant(wall)), zone }
}

/** The end of an event with a DURATION, or with no end. */
function endAfter(start: Time, line: Line | undefined): string {
  const isDate = start.kind === 'date'
  const duration = line ? parseDuration(line.value) : { days: isDate ? 1 : 0, ms: 0 }
  // The days of a duration are wall days. The rest is exact time (section 3.3.6).
  const wall = start.wall + duration.days * DAY
  if (isDate) return dateText(wall + duration.ms)
  if (start.kind === 'utc') return instantText(wall + duration.ms)
  if (start.zone) return instantText(start.zone.instant(wall) + duration.ms)
  return wallText(wall + duration.ms)
}

function recurrenceOf(component: Component, zoneOf: ZoneOf): EventRecurrence | undefined {
  const times = (name: string): string[] =>
    all(component, name).flatMap(line =>
      // A PERIOD of RDATE is `start/end` or `start/duration`. The start is the occurrence.
      line.value.split(',').map(item => readTime(item.split('/')[0]!, line, zoneOf).text),
    )
  const rule = first(component, 'RRULE')?.value
  const dates = times('RDATE')
  const exceptions = times('EXDATE')
  const recurrence: EventRecurrence = {
    ...(rule === undefined ? {} : { rule: rule.trim() }),
    ...(dates.length === 0 ? {} : { dates }),
    ...(exceptions.length === 0 ? {} : { exceptions }),
  }
  return Object.keys(recurrence).length === 0 ? undefined : recurrence
}

/** The organizer and the attendees, each only when the event has it. */
function peopleOf(component: Component): Pick<CalendarEvent, 'organizer' | 'attendees'> {
  const organizer = first(component, 'ORGANIZER')
  const attendees = all(component, 'ATTENDEE').map(attendee)
  return {
    organizer: organizer ? party(organizer) : undefined,
    attendees: attendees.length === 0 ? undefined : attendees,
  }
}

/** A property as one word in upper case. */
const wordOf = (component: Component, name: string): string | undefined =>
  first(component, name)?.value.trim().toUpperCase()

function statusOf(component: Component): CalendarEvent['status'] {
  const status = wordOf(component, 'STATUS')
  if (status === 'TENTATIVE') return 'tentative'
  return status === 'CANCELLED' ? 'cancelled' : 'confirmed'
}

function toEvent(component: Component, zoneOf: ZoneOf): CalendarEvent {
  const time = (line: Line): Time => readTime(line.value, line, zoneOf)
  const text = (name: string): string | undefined => {
    const line = first(component, name)
    return line && unescapeText(line.value)
  }
  const start = time(need(component, 'DTSTART'))
  const endLine = first(component, 'DTEND')
  const end = endLine ? time(endLine).text : endAfter(start, first(component, 'DURATION'))
  const recurrence = recurrenceOf(component, zoneOf)
  const people = peopleOf(component)
  const occurrence = first(component, 'RECURRENCE-ID')
  const optional = {
    uid: text('UID'),
    title: text('SUMMARY'),
    description: text('DESCRIPTION'),
    location: text('LOCATION'),
    meetingUrl: meetingUrlOf(component),
    timeZone: start.kind === 'utc' ? 'UTC' : start.zone?.name,
    allDay: start.kind === 'date' || undefined,
    ...people,
    recurrence,
    occurrenceId: occurrence && time(occurrence).text,
  }
  return {
    type: 'event',
    ...Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined)),
    start: start.text,
    end,
    status: statusOf(component),
    transparency: wordOf(component, 'TRANSP') === 'TRANSPARENT' ? 'free' : 'busy',
  }
}

/**
 * Reads each VEVENT of an iCalendar text. A changed instance of a series is its own event,
 * with the `uid` of the series and an `occurrenceId`. Throws `ICalError` for a text that it
 * cannot read.
 */
export function parseICalendar(text: string): CalendarEvent[] {
  const components = parseComponents(text)
  const zoneOf = zoneReader(components)
  return components
    .flatMap(component => (component.name === 'VCALENDAR' ? component.children : [component]))
    .filter(component => component.name === 'VEVENT')
    .map(component => toEvent(component, zoneOf))
}
