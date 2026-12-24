// A recurrence rule of RFC 5545 (section 3.3.10), expanded in wall time.
import { DAY, ICalError } from './zone.js'

const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA']
const FREQUENCIES = ['YEARLY', 'MONTHLY', 'WEEKLY', 'DAILY'] as const

interface ByDay {
  /** 0 is Sunday. */
  readonly weekday: number
  /** `-1` of `-1FR`. 0 for no number: each such weekday. */
  readonly nth: number
}

export interface Rule {
  readonly freq: (typeof FREQUENCIES)[number]
  readonly interval: number
  readonly count?: number
  /** The text of UNTIL, as it is in the rule. */
  readonly until?: string
  readonly wkst: number
  readonly byMonth?: readonly number[]
  readonly byWeekNo?: readonly number[]
  readonly byYearDay?: readonly number[]
  readonly byMonthDay?: readonly number[]
  readonly byDay?: readonly ByDay[]
  readonly byHour?: readonly number[]
  readonly byMinute?: readonly number[]
  readonly bySecond?: readonly number[]
  readonly bySetPos?: readonly number[]
}

function bad(rule: string, why: string): never {
  throw new ICalError(`Cannot read the rule "${rule}": ${why}.`)
}

/** Reads `FREQ=WEEKLY;BYDAY=MO`. An `RRULE:` in front is permitted. */
export function parseRule(text: string): Rule {
  const parts = new Map<string, string>()
  for (const part of text.replace(/^RRULE:/i, '').split(';')) {
    if (part === '') continue
    const at = part.indexOf('=')
    if (at < 1) bad(text, `"${part}" has no value`)
    parts.set(part.slice(0, at).toUpperCase(), part.slice(at + 1).toUpperCase())
  }
  /** A list of whole numbers from `low` to `high`. `negative`: also from `-high` to -1. */
  const numbers = (name: string, low: number, high: number, negative = false) =>
    parts
      .get(name)
      ?.split(',')
      .map(item => {
        const value = Number(item)
        const fits =
          item !== '' &&
          Number.isInteger(value) &&
          ((value >= low && value <= high) || (negative && value < 0 && value >= -high))
        return fits ? value : bad(text, `"${item}" is not a value of ${name}`)
      })
  const weekday = (item: string): number => {
    const index = WEEKDAYS.indexOf(item)
    return index < 0 ? bad(text, `"${item}" is not a day of the week`) : index
  }
  const freq = parts.get('FREQ')
  if (freq === 'HOURLY' || freq === 'MINUTELY' || freq === 'SECONDLY')
    bad(text, `the frequency ${freq} is not supported`)
  if (!FREQUENCIES.includes(freq as Rule['freq'])) bad(text, 'FREQ is missing or not known')
  const one = (name: string): number | undefined => {
    const raw = parts.get(name)
    if (raw === undefined) return undefined
    const value = Number(raw)
    return Number.isInteger(value) && value > 0 ? value : bad(text, `${name} must be 1 or more`)
  }
  const byDay = parts
    .get('BYDAY')
    ?.split(',')
    .map(item => {
      const match = /^([+-]?\d{1,2})?([A-Z]{2})$/.exec(item)
      if (!match) bad(text, `"${item}" is not a value of BYDAY`)
      return { weekday: weekday(match[2]!), nth: Number(match[1] ?? 0) }
    })
  return {
    freq: freq as Rule['freq'],
    interval: one('INTERVAL') ?? 1,
    count: one('COUNT'),
    until: parts.get('UNTIL'),
    wkst: weekday(parts.get('WKST') ?? 'MO'),
    // `true`: a negative number counts from the end.
    byMonth: numbers('BYMONTH', 1, 12),
    byWeekNo: numbers('BYWEEKNO', 1, 53, true),
    byYearDay: numbers('BYYEARDAY', 1, 366, true),
    byMonthDay: numbers('BYMONTHDAY', 1, 31, true),
    byDay,
    byHour: numbers('BYHOUR', 0, 23),
    byMinute: numbers('BYMINUTE', 0, 59),
    bySecond: numbers('BYSECOND', 0, 60),
    bySetPos: numbers('BYSETPOS', 1, 366, true),
  }
}

// A day is a count of days from 1 January 1970, which was a Thursday.
const dayOf = (year: number, month: number, day: number): number =>
  Date.UTC(year, month - 1, day) / DAY
const weekdayOf = (day: number): number => (((day + 4) % 7) + 7) % 7
const isLeap = (year: number): boolean => new Date(Date.UTC(year, 1, 29)).getUTCMonth() === 1
const range = (from: number, count: number): number[] =>
  Array.from({ length: count }, (_, i) => from + i)

/** The first day of week 1 of a year: the week with 4 or more days in the year. */
function weekOne(year: number, wkst: number): number {
  const fourth = dayOf(year, 1, 4)
  return fourth - ((weekdayOf(fourth) - wkst + 7) % 7)
}

/**
 * The wall times of a rule, from `start`, in order. It does not apply COUNT or UNTIL: the
 * caller does, because UNTIL is an instant. It stops after `limit`, so a rule that never fits
 * ends too. `start` is in the result only when the rule gives it.
 */
export function* ruleTimes(rule: Rule, start: number, limit: number): Generator<number> {
  const first = new Date(start)
  const [year0, month0, date0] = [
    first.getUTCFullYear(),
    first.getUTCMonth() + 1,
    first.getUTCDate(),
  ]
  const startDay = Math.floor(start / DAY)

  // With no BY part for the day, the day of the start decides (RFC 5545, page 43).
  let { byMonth, byMonthDay, byDay } = rule
  if (!rule.byWeekNo && !rule.byYearDay && !byMonthDay && !byDay) {
    if (rule.freq === 'YEARLY') {
      byMonth ??= [month0]
      byMonthDay = [date0]
    } else if (rule.freq === 'MONTHLY') byMonthDay = [date0]
    else if (rule.freq === 'WEEKLY') byDay = [{ weekday: weekdayOf(startDay), nth: 0 }]
  }
  // A number of BYDAY counts in the month, or in the year for a yearly rule with no BYMONTH.
  const nthInMonth = rule.freq === 'MONTHLY' || (rule.freq === 'YEARLY' && byMonth !== undefined)
  const nthInYear = rule.freq === 'YEARLY' && !nthInMonth

  const fits = (day: number): boolean => {
    const date = new Date(day * DAY)
    const [year, month, monthDay] = [
      date.getUTCFullYear(),
      date.getUTCMonth() + 1,
      date.getUTCDate(),
    ]
    const monthLength = dayOf(year, month + 1, 1) - dayOf(year, month, 1)
    const yearDay = day - dayOf(year, 1, 1) + 1
    const yearLength = isLeap(year) ? 366 : 365
    const either = (list: readonly number[], value: number, length: number): boolean =>
      list.includes(value) || list.includes(value - length - 1)
    if (byMonth && !byMonth.includes(month)) return false
    if (byMonthDay && !either(byMonthDay, monthDay, monthLength)) return false
    if (rule.byYearDay && !either(rule.byYearDay, yearDay, yearLength)) return false
    if (!byDay) return true
    const [position, length] = nthInYear ? [yearDay, yearLength] : [monthDay, monthLength]
    return byDay.some(
      entry =>
        entry.weekday === weekdayOf(day) &&
        (entry.nth === 0 ||
          !(nthInMonth || nthInYear) ||
          entry.nth === Math.floor((position - 1) / 7) + 1 ||
          entry.nth === -(Math.floor((length - position) / 7) + 1)),
    )
  }

  const startTime = start - startDay * DAY
  const hours = rule.byHour ?? [first.getUTCHours()]
  const minutes = rule.byMinute ?? [first.getUTCMinutes()]
  const seconds = rule.bySecond ?? [first.getUTCSeconds()]
  const times =
    rule.byHour || rule.byMinute || rule.bySecond
      ? hours
          .flatMap(h => minutes.flatMap(m => seconds.map(s => ((h * 60 + m) * 60 + s) * 1000)))
          .sort((a, b) => a - b)
      : [startTime]

  const weekStart = startDay - ((weekdayOf(startDay) - rule.wkst + 7) % 7)
  for (let step = 0; ; step += rule.interval) {
    let days: number[]
    let periodStart: number
    if (rule.freq === 'DAILY') {
      periodStart = startDay + step
      days = [periodStart]
    } else if (rule.freq === 'WEEKLY') {
      periodStart = weekStart + step * 7
      days = range(periodStart, 7)
    } else if (rule.freq === 'MONTHLY') {
      periodStart = dayOf(year0, month0 + step, 1)
      days = range(periodStart, dayOf(year0, month0 + step + 1, 1) - periodStart)
    } else {
      const year = year0 + step
      periodStart = dayOf(year, 1, 1)
      if (rule.byWeekNo) {
        // A week of a year can have days of the year before or of the year after.
        const one = weekOne(year, rule.wkst)
        const weeks = (weekOne(year + 1, rule.wkst) - one) / 7
        days = rule.byWeekNo
          .map(number => (number > 0 ? number : weeks + number + 1))
          .filter(number => number >= 1 && number <= weeks)
          .sort((a, b) => a - b)
          .flatMap(number => range(one + (number - 1) * 7, 7))
        periodStart = Math.min(periodStart, one)
      } else {
        days = range(periodStart, isLeap(year) ? 366 : 365)
      }
    }
    if (periodStart * DAY > limit) return

    let set = days.filter(fits).flatMap(day => times.map(time => day * DAY + time))
    if (rule.bySetPos) {
      const picked = rule.bySetPos.map(pos => set[pos > 0 ? pos - 1 : set.length + pos])
      set = [...new Set(picked.filter(value => value !== undefined))].sort((a, b) => a - b)
    }
    for (const wall of set) if (wall >= start) yield wall
  }
}
