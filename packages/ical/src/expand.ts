// Events to occurrences in a time range (FR-A1 of the calendar plan).
import type { CalendarEvent, EventRecurrence } from '@biscuit-ts/core'
import { parseRule, ruleTimes } from './rrule.js'
import {
  DAY,
  ICalError,
  dateText,
  formOf,
  instantText,
  isZone,
  numberOf,
  toInstant,
  toWall,
  wallText,
  zonedText,
  type TimeForm,
} from './zone.js'

export interface ExpandRange {
  /** The start of the range: an RFC 3339 time with `Z` or an offset. */
  readonly start: string
  /** The end of the range. It is exclusive. */
  readonly end: string
  /**
   * The IANA zone of the caller. Default `UTC`. Each occurrence is given in it. An all-day
   * event and a floating time are the day and the wall time of this zone.
   */
  readonly timeZone?: string
}

export interface Occurrence {
  /** The event of the occurrence: the main event of a series, or the changed instance. */
  readonly event: CalendarEvent
  /**
   * The start in the zone of the caller, with the offset: `2026-03-09T09:00:00-07:00`. A date
   * for an all-day event.
   */
  readonly start: string
  /** The end, in the form of `start`. It is exclusive. */
  readonly end: string
  /** The start of the occurrence in the rule of its series, in the form of `event.start`. */
  readonly occurrenceId: string
}

/** The range of a call as instants, and the zone of the caller. */
interface View {
  readonly zone: string
  readonly from: number
  readonly to: number
}

function viewOf(range: ExpandRange): View {
  const zone = range.timeZone ?? 'UTC'
  if (!isZone(zone)) throw new ICalError(`The platform does not know the time zone "${zone}".`)
  if (formOf(range.start) !== 'time' || formOf(range.end) !== 'time')
    throw new ICalError('The start and the end of a range must be times with `Z` or an offset.')
  return { zone, from: numberOf(range.start), to: numberOf(range.end) }
}

/** An all-day event and a floating time have no zone: they are read in the zone of the caller. */
const zoneOf = (event: CalendarEvent, callerZone: string): string =>
  formOf(event.start) === 'time' ? (event.timeZone ?? 'UTC') : callerZone

/** The wall time of a time text of an event. A text of each form fits. */
const wallOf = (zone: string, text: string): number =>
  formOf(text) === 'time' ? toWall(zone, numberOf(text)) : numberOf(text)

type ChangedInstance = CalendarEvent & { uid: string; occurrenceId: string }

const isChange = (event: CalendarEvent): event is ChangedInstance =>
  event.uid !== undefined && event.occurrenceId !== undefined

const changeKey = (uid: string, instant: number): string => `${instant} ${uid}`

/** The key of each occurrence that a changed instance replaces. */
function changedKeys(events: readonly CalendarEvent[], callerZone: string): Set<string> {
  const changed = new Set<string>()
  for (const event of events) {
    if (!isChange(event)) continue
    const zone = zoneOf(event, callerZone)
    changed.add(changeKey(event.uid, toInstant(zone, wallOf(zone, event.occurrenceId))))
  }
  return changed
}

/** An event with its start and its length as numbers. */
interface Timed {
  readonly event: CalendarEvent
  readonly zone: string
  readonly wall: number
  readonly length: number
}

function timedOf(event: CalendarEvent, callerZone: string): Timed {
  const zone = zoneOf(event, callerZone)
  const wall = wallOf(zone, event.start)
  const length =
    formOf(event.start) === 'time'
      ? numberOf(event.end) - numberOf(event.start)
      : wallOf(zone, event.end) - wall
  return { event, zone, wall, length }
}

/** An event of length zero is in the range when it is at its start, not at its end. */
const overlaps = (start: number, end: number, view: View): boolean =>
  start < view.to && (end > view.from || (end === start && start >= view.from))

/** The start of an occurrence in the form of `event.start`. */
function idOf(form: TimeForm, start: number, wall: number): string {
  if (form === 'date') return dateText(wall)
  return form === 'time' ? instantText(start) : wallText(wall)
}

interface Found {
  readonly at: number
  readonly occurrence: Occurrence
}

/** The occurrence at `timed.wall`, or nothing when it is not in the range. */
function occurrenceAt(timed: Timed, view: View, id?: string): Found[] {
  const { event, zone, wall, length } = timed
  const form = formOf(event.start)
  const start = toInstant(zone, wall)
  // A time with a zone has an exact length. The two other forms keep their wall length.
  const end = form === 'time' ? start + length : toInstant(zone, wall + length)
  if (!overlaps(start, end, view)) return []
  const text = (instant: number, wallTime: number): string =>
    form === 'date' ? dateText(wallTime) : zonedText(view.zone, instant)
  const occurrence = {
    event,
    start: text(start, wall),
    end: text(end, wall + length),
    occurrenceId: id ?? idOf(form, start, wall),
  }
  return [{ at: start, occurrence }]
}

/** `true` for a wall time after UNTIL: a UTC time, or a date or a local time of the series. */
function untilTest(raw: string | undefined, zone: string): (wall: number) => boolean {
  if (raw === undefined) return () => false
  const until = untilOf(raw)
  return wall => (until.utc ? toInstant(zone, wall) : wall) > until.value
}

/** The wall times of a rule to the end of the range, with COUNT and UNTIL. */
function* ruleWalls(ruleText: string, { zone, wall: startWall }: Timed, to: number) {
  const rule = parseRule(ruleText)
  // No occurrence after the range can overlap it. One day covers each zone offset.
  const limit = toWall(zone, to) + DAY
  const isAfterUntil = untilTest(rule.until, zone)
  let left = rule.count ?? Infinity
  let isFirst = true
  for (const wall of ruleTimes(rule, startWall, limit)) {
    // The start of the series is the first of COUNT, also when the rule does not give it.
    if (isFirst && wall !== startWall) left -= 1
    isFirst = false
    if (left <= 0 || wall > limit || isAfterUntil(wall)) return
    left -= 1
    yield wall
  }
}

/** `true` for an occurrence that an EXDATE removes. */
function exceptionTest(
  { event, zone }: Timed,
  exceptions: readonly string[],
): (instant: number, wall: number) => boolean {
  const skipped = new Set<number>()
  const skippedDays = new Set<string>()
  for (const exception of exceptions) {
    // A date on a series of times removes each occurrence that starts on that day.
    if (formOf(exception) === 'date' && formOf(event.start) !== 'date') skippedDays.add(exception)
    else skipped.add(toInstant(zone, wallOf(zone, exception)))
  }
  return (instant, wall) => skipped.has(instant) || skippedDays.has(dateText(wall))
}

/** The occurrences of a series: the rule and the dates, less the exceptions and the changes. */
function expandSeries(
  timed: Timed,
  recurrence: EventRecurrence,
  view: View,
  changed: ReadonlySet<string>,
): Found[] {
  const { event, zone } = timed
  const { rule, dates = [], exceptions = [] } = recurrence
  const walls = new Set([timed.wall, ...dates.map(date => wallOf(zone, date))])
  if (rule !== undefined) for (const wall of ruleWalls(rule, timed, view.to)) walls.add(wall)
  const isSkipped = exceptionTest(timed, exceptions)
  const isChanged = (instant: number): boolean =>
    event.uid !== undefined && changed.has(changeKey(event.uid, instant))
  return [...walls]
    .sort((a, b) => a - b)
    .filter(wall => {
      const instant = toInstant(zone, wall)
      return !isSkipped(instant, wall) && !isChanged(instant)
    })
    .flatMap(wall => occurrenceAt({ ...timed, wall }, view))
}

/**
 * Gives each occurrence that overlaps the range one time, in the order of time.
 *
 * - A series gives its rule (`RRULE`), plus its added dates (`RDATE`), minus its exceptions
 *   (`EXDATE`). The start of the series is always an occurrence.
 * - An event with a `uid` and an `occurrenceId` is a changed instance (`RECURRENCE-ID`). It
 *   replaces the occurrence of the series with that `uid` that starts at `occurrenceId`.
 * - A series repeats in the wall time of `event.timeZone`. When the clocks change, an
 *   occurrence keeps its wall time. A wall time that does not exist moves after the change.
 * - A cancelled event stays in the result, with `status: 'cancelled'`.
 */
export function expandEvents(events: readonly CalendarEvent[], range: ExpandRange): Occurrence[] {
  const view = viewOf(range)
  const changed = changedKeys(events, view.zone)
  const found: Found[] = []
  for (const event of events) {
    const timed = timedOf(event, view.zone)
    const occurrences =
      isChange(event) || !event.recurrence
        ? occurrenceAt(timed, view, event.occurrenceId)
        : expandSeries(timed, event.recurrence, view, changed)
    for (const item of occurrences) found.push(item)
  }
  return found.sort((a, b) => a.at - b.at).map(item => item.occurrence)
}

/** UNTIL of a rule: `19971224T000000Z`, `19971224T090000` or `19971224`. It is inclusive. */
function untilOf(raw: string): { value: number; utc: boolean } {
  const match = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(raw)
  if (!match) throw new ICalError(`"${raw}" is not a value of UNTIL.`)
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(part => Number(part ?? 0))
  const value = Date.UTC(year!, month! - 1, day, hour, minute, second)
  // A date includes each time of that day.
  return match[4] === undefined
    ? { value: value + DAY - 1, utc: false }
    : { value, utc: match[7] === 'Z' }
}
