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

/** The parts of a rule by name, and the text of the rule for an error. */
interface RuleText {
  readonly text: string
  readonly parts: ReadonlyMap<string, string>
}

function readParts(text: string): RuleText {
  const parts = new Map<string, string>()
  for (const part of text.replace(/^RRULE:/i, '').split(';')) {
    if (part === '') continue
    const at = part.indexOf('=')
    if (at < 1) bad(text, `"${part}" has no value`)
    parts.set(part.slice(0, at).toUpperCase(), part.slice(at + 1).toUpperCase())
  }
  return { text, parts }
}

/** The whole number of an item from `low` to `high`. */
function wholeNumber(item: string, low: number, high: number): number | undefined {
  const value = Number(item)
  return item.trim() !== '' && Number.isInteger(value) && value >= low && value <= high
    ? value
    : undefined
}

/** A list of whole numbers from `low` to `high`. */
const numbers = ({ text, parts }: RuleText, name: string, low: number, high: number) =>
  parts
    .get(name)
    ?.split(',')
    .map(item => wholeNumber(item, low, high) ?? bad(text, `"${item}" is not a value of ${name}`))

/** A list of whole numbers from 1 to `high`, or from `-high` to -1: those count from the end. */
const signedNumbers = ({ text, parts }: RuleText, name: string, high: number) =>
  parts
    .get(name)
    ?.split(',')
    .map(
      item =>
        wholeNumber(item, 1, high) ??
        wholeNumber(item, -high, -1) ??
        bad(text, `"${item}" is not a value of ${name}`),
    )

function weekdayIndex({ text }: RuleText, item: string): number {
  const index = WEEKDAYS.indexOf(item)
  return index < 0 ? bad(text, `"${item}" is not a day of the week`) : index
}

function frequency({ text, parts }: RuleText): Rule['freq'] {
  const freq = parts.get('FREQ')
  if (freq === 'HOURLY' || freq === 'MINUTELY' || freq === 'SECONDLY')
    bad(text, `the frequency ${freq} is not supported`)
  if (!FREQUENCIES.includes(freq as Rule['freq'])) bad(text, 'FREQ is missing or not known')
  return freq as Rule['freq']
}

/** A whole number of 1 or more. */
function positive({ text, parts }: RuleText, name: string): number | undefined {
  const raw = parts.get(name)
  if (raw === undefined) return undefined
  const value = Number(raw)
  return Number.isInteger(value) && value > 0 ? value : bad(text, `${name} must be 1 or more`)
}

const weekdays = (from: RuleText): ByDay[] | undefined =>
  from.parts
    .get('BYDAY')
    ?.split(',')
    .map(item => {
      const match = /^([+-]?\d{1,2})?([A-Z]{2})$/.exec(item)
      if (!match) bad(from.text, `"${item}" is not a value of BYDAY`)
      return { weekday: weekdayIndex(from, match[2]!), nth: Number(match[1] ?? 0) }
    })

/** Reads `FREQ=WEEKLY;BYDAY=MO`. An `RRULE:` in front is permitted. */
export function parseRule(text: string): Rule {
  const from = readParts(text)
  const freq = frequency(from)
  const byDay = weekdays(from)
  return {
    freq,
    interval: positive(from, 'INTERVAL') ?? 1,
    count: positive(from, 'COUNT'),
    until: from.parts.get('UNTIL'),
    wkst: weekdayIndex(from, from.parts.get('WKST') ?? 'MO'),
    byMonth: numbers(from, 'BYMONTH', 1, 12),
    byWeekNo: signedNumbers(from, 'BYWEEKNO', 53),
    byYearDay: signedNumbers(from, 'BYYEARDAY', 366),
    byMonthDay: signedNumbers(from, 'BYMONTHDAY', 31),
    byDay,
    byHour: numbers(from, 'BYHOUR', 0, 23),
    byMinute: numbers(from, 'BYMINUTE', 0, 59),
    bySecond: numbers(from, 'BYSECOND', 0, 60),
    bySetPos: signedNumbers(from, 'BYSETPOS', 366),
  }
}

// A day is a count of days from 1 January 1970, which was a Thursday.
const dayOf = (year: number, month: number, day: number): number =>
  Date.UTC(year, month - 1, day) / DAY
const weekdayOf = (day: number): number => (((day + 4) % 7) + 7) % 7
const isLeap = (year: number): boolean => new Date(Date.UTC(year, 1, 29)).getUTCMonth() === 1
const yearLength = (year: number): number => (isLeap(year) ? 366 : 365)
const range = (from: number, count: number): number[] =>
  Array.from({ length: count }, (_, i) => from + i)

/** The first day of week 1 of a year: the week with 4 or more days in the year. */
function weekOne(year: number, wkst: number): number {
  const fourth = dayOf(year, 1, 4)
  return fourth - ((weekdayOf(fourth) - wkst + 7) % 7)
}

/** The start of a series, in the parts that a rule uses. */
interface Start {
  readonly date: Date
  /** The count of days from 1 January 1970. */
  readonly day: number
  /** The milliseconds after the start of the day. */
  readonly time: number
}

function startOf(wall: number): Start {
  const day = Math.floor(wall / DAY)
  return { date: new Date(wall), day, time: wall - day * DAY }
}

/** The parts of a rule that select a day. */
interface DayRule extends Pick<Rule, 'byMonth' | 'byYearDay' | 'byMonthDay' | 'byDay'> {
  /** Where a number of BYDAY counts. Absent: the number has no effect. */
  readonly nthIn?: 'month' | 'year'
}

/** With no BY part for the day, the day of the start decides (RFC 5545, page 43). */
function defaultDays(rule: Rule, start: Start): DayRule {
  if (rule.freq === 'WEEKLY')
    return { byMonth: rule.byMonth, byDay: [{ weekday: weekdayOf(start.day), nth: 0 }] }
  if (rule.freq === 'DAILY') return { byMonth: rule.byMonth }
  const byMonthDay = [start.date.getUTCDate()]
  if (rule.freq === 'MONTHLY') return { byMonth: rule.byMonth, byMonthDay }
  return { byMonth: rule.byMonth ?? [start.date.getUTCMonth() + 1], byMonthDay }
}

/** A number of BYDAY counts in the month, or in the year for a yearly rule with no BYMONTH. */
function nthPeriod(rule: Rule): DayRule['nthIn'] {
  if (rule.freq === 'MONTHLY') return 'month'
  if (rule.freq !== 'YEARLY') return undefined
  return rule.byMonth === undefined ? 'year' : 'month'
}

function dayRuleOf(rule: Rule, start: Start): DayRule {
  const { byMonth, byYearDay, byMonthDay, byDay } = rule
  return rule.byWeekNo || byYearDay || byMonthDay || byDay
    ? { byMonth, byYearDay, byMonthDay, byDay, nthIn: nthPeriod(rule) }
    : defaultDays(rule, start)
}

/** The position of a day in its month or its year, from 1. */
interface Position {
  readonly at: number
  readonly length: number
}

/** A positive number of a list counts from the start, and a negative number from the end. */
const hasPosition = (list: readonly number[] | undefined, { at, length }: Position): boolean =>
  !list || list.includes(at) || list.includes(at - length - 1)

const isNth = (nth: number, { at, length }: Position): boolean =>
  nth === Math.floor((at - 1) / 7) + 1 || nth === -(Math.floor((length - at) / 7) + 1)

function fitsWeekday(rule: DayRule, day: number, position: Position): boolean {
  if (!rule.byDay) return true
  const weekday = weekdayOf(day)
  return rule.byDay.some(
    entry =>
      entry.weekday === weekday && (entry.nth === 0 || !rule.nthIn || isNth(entry.nth, position)),
  )
}

/** `true` when each BY part of a rule permits the day. */
function fitsDay(rule: DayRule, day: number): boolean {
  const date = new Date(day * DAY)
  const [year, month] = [date.getUTCFullYear(), date.getUTCMonth() + 1]
  if (rule.byMonth && !rule.byMonth.includes(month)) return false
  const length = dayOf(year, month + 1, 1) - dayOf(year, month, 1)
  const inMonth = { at: date.getUTCDate(), length }
  const inYear = { at: day - dayOf(year, 1, 1) + 1, length: yearLength(year) }
  return (
    hasPosition(rule.byMonthDay, inMonth) &&
    hasPosition(rule.byYearDay, inYear) &&
    fitsWeekday(rule, day, rule.nthIn === 'year' ? inYear : inMonth)
  )
}

/** The times of a day that a rule gives, in milliseconds, in order. */
function timesOf(rule: Rule, start: Start): number[] {
  if (!rule.byHour && !rule.byMinute && !rule.bySecond) return [start.time]
  const hours = rule.byHour ?? [start.date.getUTCHours()]
  const minutes = rule.byMinute ?? [start.date.getUTCMinutes()]
  const seconds = rule.bySecond ?? [start.date.getUTCSeconds()]
  return hours
    .flatMap(h => minutes.flatMap(m => seconds.map(s => ((h * 60 + m) * 60 + s) * 1000)))
    .sort((a, b) => a - b)
}

/** One step of a rule: a day, a week, a month or a year. */
interface Period {
  readonly start: number
  readonly days: readonly number[]
}

function weekPeriod(rule: Rule, start: Start, step: number): Period {
  const weekStart = start.day - ((weekdayOf(start.day) - rule.wkst + 7) % 7)
  const first = weekStart + step * 7
  return { start: first, days: range(first, 7) }
}

function monthPeriod(start: Start, step: number): Period {
  const [year, month] = [start.date.getUTCFullYear(), start.date.getUTCMonth() + 1 + step]
  const first = dayOf(year, month, 1)
  return { start: first, days: range(first, dayOf(year, month + 1, 1) - first) }
}

function yearPeriod(rule: Rule, year: number): Period {
  const first = dayOf(year, 1, 1)
  if (!rule.byWeekNo) return { start: first, days: range(first, yearLength(year)) }
  // A week of a year can have days of the year before or of the year after.
  const one = weekOne(year, rule.wkst)
  const weeks = (weekOne(year + 1, rule.wkst) - one) / 7
  const days = rule.byWeekNo
    .map(number => (number > 0 ? number : weeks + number + 1))
    .filter(number => number >= 1 && number <= weeks)
    .sort((a, b) => a - b)
    .flatMap(number => range(one + (number - 1) * 7, 7))
  return { start: Math.min(first, one), days }
}

function periodOf(rule: Rule, start: Start, step: number): Period {
  if (rule.freq === 'DAILY') return { start: start.day + step, days: [start.day + step] }
  if (rule.freq === 'WEEKLY') return weekPeriod(rule, start, step)
  if (rule.freq === 'MONTHLY') return monthPeriod(start, step)
  return yearPeriod(rule, start.date.getUTCFullYear() + step)
}

/** BYSETPOS: the times at the positions, each one time and in order. */
function pickPositions(set: number[], positions: readonly number[] | undefined): number[] {
  if (!positions) return set
  const picked = positions.map(pos => set[pos > 0 ? pos - 1 : set.length + pos])
  return [...new Set(picked.filter(value => value !== undefined))].sort((a, b) => a - b)
}

/**
 * The wall times of a rule, from `start`, in order. It does not apply COUNT or UNTIL: the
 * caller does, because UNTIL is an instant. It stops after `limit`, so a rule that never fits
 * ends too. `start` is in the result only when the rule gives it.
 */
export function* ruleTimes(rule: Rule, start: number, limit: number): Generator<number> {
  const first = startOf(start)
  const dayRule = dayRuleOf(rule, first)
  const times = timesOf(rule, first)
  for (let step = 0; ; step += rule.interval) {
    const period = periodOf(rule, first, step)
    if (period.start * DAY > limit) return
    const set = period.days
      .filter(day => fitsDay(dayRule, day))
      .flatMap(day => times.map(time => day * DAY + time))
    for (const wall of pickPositions(set, rule.bySetPos)) if (wall >= start) yield wall
  }
}
