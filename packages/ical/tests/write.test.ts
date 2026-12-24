import type { CalendarEvent } from '@biscuit-ts/core'
import { describe, expect, it } from 'vitest'
import { ICalError, parseICalendar, writeICalendar } from '../src/index.js'

const stamp = new Date('2026-01-01T00:00:00Z')
const write = (...events: CalendarEvent[]) => writeICalendar(events, { stamp })
/** The lines of the text, with each fold removed. */
const lines = (...events: CalendarEvent[]) =>
  write(...events)
    .replace(/\r\n /g, '')
    .split('\r\n')

const base: CalendarEvent = {
  type: 'event',
  uid: 'e1@example.test',
  start: '2026-03-09T16:00:00Z',
  end: '2026-03-09T17:00:00Z',
  timeZone: 'America/Los_Angeles',
  status: 'confirmed',
  transparency: 'busy',
}

describe('writeICalendar', () => {
  it('writes a calendar with CRLF line ends', () => {
    expect(write({ ...base, title: 'Planning' })).toBe(
      [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Biscuit//ical//EN',
        'BEGIN:VEVENT',
        'UID:e1@example.test',
        'DTSTAMP:20260101T000000Z',
        'DTSTART;TZID=America/Los_Angeles:20260309T090000',
        'DTEND;TZID=America/Los_Angeles:20260309T100000',
        'SUMMARY:Planning',
        'STATUS:CONFIRMED',
        'TRANSP:OPAQUE',
        'END:VEVENT',
        'END:VCALENDAR',
        '',
      ].join('\r\n'),
    )
  })

  it('writes each form of a time', () => {
    expect(lines({ ...base, timeZone: 'UTC' })).toContain('DTSTART:20260309T160000Z')
    // A time with no zone name is written in UTC.
    expect(lines({ ...base, timeZone: undefined })).toContain('DTEND:20260309T170000Z')
    const day = lines({
      ...base,
      start: '2026-03-09',
      end: '2026-03-11',
      allDay: true,
      timeZone: undefined,
    })
    expect(day).toContain('DTSTART;VALUE=DATE:20260309')
    expect(day).toContain('DTEND;VALUE=DATE:20260311')
    const floating = lines({
      ...base,
      start: '2026-03-09T09:00:00',
      end: '2026-03-09T10:00:00',
      timeZone: undefined,
    })
    expect(floating).toContain('DTSTART:20260309T090000')
    // An offset that is not `Z` is the same instant.
    expect(lines({ ...base, start: '2026-03-09T09:00:00-07:00' })).toContain(
      'DTSTART;TZID=America/Los_Angeles:20260309T090000',
    )
  })

  it('writes the rule, the dates, the exceptions and the occurrence id in the zone of the event', () => {
    const out = lines({
      ...base,
      recurrence: {
        rule: 'FREQ=WEEKLY;BYDAY=MO',
        dates: ['2026-03-04T17:00:00Z'],
        exceptions: ['2026-03-16T16:00:00Z', '2026-03-23T16:00:00Z'],
      },
    })
    expect(out).toContain('RRULE:FREQ=WEEKLY;BYDAY=MO')
    expect(out).toContain('RDATE;TZID=America/Los_Angeles:20260304T090000')
    expect(out).toContain('EXDATE;TZID=America/Los_Angeles:20260316T090000,20260323T090000')
    expect(lines({ ...base, occurrenceId: '2026-03-09T16:00:00Z' })).toContain(
      'RECURRENCE-ID;TZID=America/Los_Angeles:20260309T090000',
    )
  })

  it('escapes a text value', () => {
    const out = lines({
      ...base,
      title: 'Plan, review; ship \\ done',
      description: 'Line one\nLine two',
      location: 'Room 4, floor 2',
    })
    expect(out).toContain(String.raw`SUMMARY:Plan\, review\; ship \\ done`)
    expect(out).toContain(String.raw`DESCRIPTION:Line one\nLine two`)
    expect(out).toContain(String.raw`LOCATION:Room 4\, floor 2`)
  })

  it('writes the people, and quotes a parameter that needs it', () => {
    const out = lines({
      ...base,
      organizer: { name: 'Ada "the count" Lovelace', email: 'ada@example.test' },
      attendees: [
        {
          name: 'Hopper, Grace',
          email: 'grace@example.test',
          response: 'accepted',
          role: 'required',
        },
        { email: 'linus@example.test', response: 'tentative', role: 'optional' },
        { name: 'Room: 4', email: 'room4@example.test', response: 'declined', role: 'resource' },
        { name: 'Guest', response: 'needs-action' },
      ],
    })
    expect(out).toContain("ORGANIZER;CN=Ada ^'the count^' Lovelace:mailto:ada@example.test")
    expect(out).toContain(
      'ATTENDEE;CN="Hopper, Grace";PARTSTAT=ACCEPTED;ROLE=REQ-PARTICIPANT:mailto:grace@example.test',
    )
    expect(out).toContain(
      'ATTENDEE;PARTSTAT=TENTATIVE;ROLE=OPT-PARTICIPANT:mailto:linus@example.test',
    )
    expect(out).toContain(
      'ATTENDEE;CN="Room: 4";PARTSTAT=DECLINED;CUTYPE=RESOURCE:mailto:room4@example.test',
    )
    expect(out).toContain('ATTENDEE;CN=Guest;PARTSTAT=NEEDS-ACTION:invalid:nomail')
  })

  it('writes the status, the transparency and the address of the call', () => {
    const out = lines({
      ...base,
      status: 'cancelled',
      transparency: 'free',
      meetingUrl: 'https://meet.example.test/abc',
    })
    expect(out).toContain('STATUS:CANCELLED')
    expect(out).toContain('TRANSP:TRANSPARENT')
    expect(out).toContain('CONFERENCE;VALUE=URI:https://meet.example.test/abc')
  })

  it('writes one line for each form of a time in a list', () => {
    const recurrence = {
      rule: 'FREQ=DAILY',
      exceptions: ['2026-03-10', '2026-03-11T16:00:00Z', '2026-03-12'],
      dates: ['2026-03-20T16:00:00Z', '2026-03-21'],
    }
    const out = lines({ ...base, recurrence })
    expect(out.filter(line => /^(EXDATE|RDATE)/.test(line))).toEqual([
      'RDATE;TZID=America/Los_Angeles:20260320T090000',
      'RDATE;VALUE=DATE:20260321',
      'EXDATE;VALUE=DATE:20260310,20260312',
      'EXDATE;TZID=America/Los_Angeles:20260311T090000',
    ])
    const [read] = parseICalendar(write({ ...base, recurrence }))
    expect(read!.recurrence!.dates).toEqual(recurrence.dates)
    expect(read!.recurrence!.exceptions).toEqual([
      '2026-03-10',
      '2026-03-12',
      '2026-03-11T16:00:00Z',
    ])
  })

  it('a line end in a URL, an address or a rule does not start a new line', () => {
    const event: CalendarEvent = {
      ...base,
      meetingUrl: 'https://meet.example.test/a\r\nATTENDEE:mailto:x@example.test',
      organizer: { email: 'ada@example.test\nSTATUS:CANCELLED' },
      recurrence: { rule: 'FREQ=DAILY\r\nEND:VEVENT' },
    }
    const out = lines(event)
    expect(out).toContain(
      'CONFERENCE;VALUE=URI:https://meet.example.test/aATTENDEE:mailto:x@example.test',
    )
    expect(out).toContain('ORGANIZER:mailto:ada@example.testSTATUS:CANCELLED')
    expect(out).toContain('RRULE:FREQ=DAILYEND:VEVENT')
    expect(out).toHaveLength(lines(base).length + 3)
  })

  it('folds a long line at 75 bytes, and never inside a character', () => {
    const title = `${'é'.repeat(60)} ${'🍪'.repeat(30)} ${'a'.repeat(200)}`
    const text = write({ ...base, title })
    const bytes = (line: string) => new TextEncoder().encode(line).length
    for (const line of text.split('\r\n')) expect(bytes(line)).toBeLessThanOrEqual(75)
    // No line ends in one half of a character pair.
    expect(text).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    )
    expect(text).toContain('\r\n ')
    expect(parseICalendar(text)[0]!.title).toBe(title)
  })

  it('refuses an event with no uid', () => {
    expect(() => write({ ...base, uid: undefined })).toThrow(ICalError)
  })

  it('takes a product id', () => {
    expect(writeICalendar([], { prodId: '-//Acme//Booking//EN' }).split('\r\n')[2]).toBe(
      'PRODID:-//Acme//Booking//EN',
    )
  })
})

describe('write, then parse', () => {
  const events: CalendarEvent[] = [
    {
      ...base,
      title: 'Standup; daily, short',
      description: 'Bring:\n- the numbers\n- "the plan"',
      location: 'Room 4, floor 2',
      meetingUrl: 'https://meet.example.test/abc?x=1,2;y',
      status: 'tentative',
      transparency: 'free',
      organizer: { name: 'Ada "the count" ^ Lovelace', email: 'ada@example.test' },
      attendees: [
        {
          name: 'Hopper, Grace',
          email: 'grace@example.test',
          response: 'accepted',
          role: 'required',
        },
        { email: 'linus@example.test', response: 'declined', role: 'optional' },
        { name: 'Room: 4;A', email: 'room4@example.test', response: 'tentative', role: 'resource' },
        { name: 'Guest', response: 'needs-action' },
      ],
      recurrence: {
        rule: 'FREQ=WEEKLY;BYDAY=MO;COUNT=10',
        dates: ['2026-03-04T17:00:00Z'],
        exceptions: ['2026-03-16T16:00:00Z'],
      },
    },
    {
      type: 'event',
      uid: 'e1@example.test',
      title: 'Standup (moved)',
      start: '2026-03-23T18:00:00Z',
      end: '2026-03-23T19:00:00Z',
      timeZone: 'America/Los_Angeles',
      status: 'confirmed',
      transparency: 'busy',
      occurrenceId: '2026-03-23T16:00:00Z',
    },
    {
      type: 'event',
      uid: 'day@example.test',
      title: 'Offsite',
      start: '2026-03-09',
      end: '2026-03-11',
      allDay: true,
      status: 'confirmed',
      transparency: 'busy',
      recurrence: { rule: 'FREQ=YEARLY', exceptions: ['2027-03-09'] },
    },
    {
      type: 'event',
      uid: 'float@example.test',
      start: '2026-03-09T09:00:00',
      end: '2026-03-09T09:30:00',
      status: 'confirmed',
      transparency: 'busy',
      recurrence: { exceptions: ['2026-03-10T09:00:00'], dates: ['2026-03-10T09:00:00'] },
    },
    {
      type: 'event',
      uid: 'utc@example.test',
      start: '2026-03-09T16:00:00Z',
      end: '2026-03-09T16:00:00Z',
      timeZone: 'UTC',
      status: 'cancelled',
      transparency: 'busy',
    },
  ]

  it('gives the same events', () => {
    expect(parseICalendar(writeICalendar(events))).toEqual(events)
  })
})
