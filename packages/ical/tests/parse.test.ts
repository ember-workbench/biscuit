import { describe, expect, it } from 'vitest'
import { ICalError, parseICalendar } from '../src/index.js'
import { calendar, vevent } from './helpers.js'

const one = (...lines: string[]) => parseICalendar(calendar(...vevent(...lines)))[0]!

describe('times', () => {
  it('reads a UTC time', () => {
    expect(one('DTSTART:20260309T160000Z', 'DTEND:20260309T170000Z', 'SUMMARY:Planning')).toEqual({
      type: 'event',
      uid: 'e1@example.test',
      title: 'Planning',
      start: '2026-03-09T16:00:00Z',
      end: '2026-03-09T17:00:00Z',
      timeZone: 'UTC',
      status: 'confirmed',
      transparency: 'busy',
    })
  })

  it('reads a time with a TZID, in the offset of that day', () => {
    // Los Angeles is at -07:00 from 8 March 2026.
    const summer = one(
      'DTSTART;TZID=America/Los_Angeles:20260309T090000',
      'DTEND;TZID=America/Los_Angeles:20260309T100000',
    )
    expect(summer).toMatchObject({
      start: '2026-03-09T16:00:00Z',
      end: '2026-03-09T17:00:00Z',
      timeZone: 'America/Los_Angeles',
    })
    const winter = one('DTSTART;TZID=America/Los_Angeles:20260302T090000')
    expect(winter.start).toBe('2026-03-02T17:00:00Z')
  })

  it('reads an all-day event, with an exclusive end', () => {
    const event = one('DTSTART;VALUE=DATE:20260309', 'DTEND;VALUE=DATE:20260311')
    expect(event).toMatchObject({ start: '2026-03-09', end: '2026-03-11', allDay: true })
    expect(event.timeZone).toBeUndefined()
  })

  it('gives an all-day event with no end one day', () => {
    expect(one('DTSTART;VALUE=DATE:20260228')).toMatchObject({
      start: '2026-02-28',
      end: '2026-03-01',
      allDay: true,
    })
  })

  it('reads a floating time: no zone and no offset', () => {
    const event = one('DTSTART:20260309T090000', 'DURATION:PT1H30M')
    expect(event).toMatchObject({ start: '2026-03-09T09:00:00', end: '2026-03-09T10:30:00' })
    expect(event.timeZone).toBeUndefined()
    expect(event.allDay).toBeUndefined()
  })

  it('gives a timed event with no end and no duration a length of zero', () => {
    expect(one('DTSTART:20260309T160000Z').end).toBe('2026-03-09T16:00:00Z')
  })

  it('reads a duration: days are wall days, hours are exact', () => {
    // The night of 8 March 2026 has 23 hours in Los Angeles.
    const day = one('DTSTART;TZID=America/Los_Angeles:20260307T090000', 'DURATION:P1D')
    expect(day).toMatchObject({ start: '2026-03-07T17:00:00Z', end: '2026-03-08T16:00:00Z' })
    const hours = one('DTSTART;TZID=America/Los_Angeles:20260307T090000', 'DURATION:PT24H')
    expect(hours.end).toBe('2026-03-08T17:00:00Z')
    expect(one('DTSTART;VALUE=DATE:20260309', 'DURATION:P1W').end).toBe('2026-03-16')
    expect(one('DTSTART:20260309T160000Z', 'DURATION:P1DT2H3M4S').end).toBe('2026-03-10T18:03:04Z')
  })

  it('reads a time that does not exist as the time after the change', () => {
    // 02:30 on 8 March 2026 does not exist in Los Angeles. RFC 5545: use the offset before.
    expect(one('DTSTART;TZID=America/Los_Angeles:20260308T023000').start).toBe(
      '2026-03-08T10:30:00Z',
    )
  })

  it('reads a time that exists twice as the first one', () => {
    // 01:30 on 1 November 2026 is at -07:00, then again at -08:00.
    expect(one('DTSTART;TZID=America/Los_Angeles:20261101T013000').start).toBe(
      '2026-11-01T08:30:00Z',
    )
  })
})

describe('time zones', () => {
  const pacific = [
    'BEGIN:VTIMEZONE',
    'TZID:Pacific Standard Time',
    'BEGIN:STANDARD',
    'DTSTART:16010101T020000',
    'TZOFFSETFROM:-0700',
    'TZOFFSETTO:-0800',
    'RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=1SU;BYMONTH=11',
    'END:STANDARD',
    'BEGIN:DAYLIGHT',
    'DTSTART:16010101T020000',
    'TZOFFSETFROM:-0800',
    'TZOFFSETTO:-0700',
    'RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=2SU;BYMONTH=3',
    'END:DAYLIGHT',
    'END:VTIMEZONE',
  ]

  it('ignores the VTIMEZONE of a zone that the platform knows', () => {
    const [event] = parseICalendar(
      calendar(
        'BEGIN:VTIMEZONE',
        'TZID:America/Los_Angeles',
        'BEGIN:STANDARD',
        'DTSTART:19700101T000000',
        // Wrong on purpose: the platform data wins.
        'TZOFFSETFROM:+0000',
        'TZOFFSETTO:+0000',
        'END:STANDARD',
        'END:VTIMEZONE',
        ...vevent('DTSTART;TZID=America/Los_Angeles:20260309T090000'),
      ),
    )
    expect(event).toMatchObject({ start: '2026-03-09T16:00:00Z', timeZone: 'America/Los_Angeles' })
  })

  it('finds the zone at the end of a long TZID', () => {
    const event = one('DTSTART;TZID=/mozilla.org/20050126_1/Europe/Berlin:20260309T090000')
    expect(event).toMatchObject({ start: '2026-03-09T08:00:00Z', timeZone: 'Europe/Berlin' })
  })

  it('reads a TZID that is not an IANA name through its VTIMEZONE', () => {
    const events = parseICalendar(
      calendar(
        ...pacific,
        ...vevent('DTSTART;TZID=Pacific Standard Time:20260309T090000'),
        ...vevent('DTSTART;TZID="Pacific Standard Time":20260302T090000'),
      ),
    )
    expect(events.map(event => event.start)).toEqual([
      '2026-03-09T16:00:00Z',
      '2026-03-02T17:00:00Z',
    ])
    // The zone is an IANA zone with the same offsets in that year, so a series can repeat in it.
    const zone = events[0]!.timeZone!
    const hour = (iso: string) =>
      new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        hour: 'numeric',
        hourCycle: 'h23',
      }).format(new Date(iso))
    expect(hour('2026-01-15T20:00:00Z')).toBe('12')
    expect(hour('2026-07-15T19:00:00Z')).toBe('12')
  })

  it('uses the offsets of a VTIMEZONE that fits no IANA zone', () => {
    const [event] = parseICalendar(
      calendar(
        'BEGIN:VTIMEZONE',
        'TZID:Ship time',
        'BEGIN:STANDARD',
        'DTSTART:20000101T000000',
        'TZOFFSETFROM:+0123',
        'TZOFFSETTO:+0123',
        'END:STANDARD',
        'END:VTIMEZONE',
        ...vevent('DTSTART;TZID=Ship time:20260309T090000', 'DURATION:PT1H'),
      ),
    )
    expect(event).toMatchObject({ start: '2026-03-09T07:37:00Z', end: '2026-03-09T08:37:00Z' })
    expect(event!.timeZone).toBeUndefined()
  })

  it('refuses a TZID that it cannot read', () => {
    expect(() => one('DTSTART;TZID=Mars/Olympus:20260309T090000')).toThrow(ICalError)
    expect(() => one('DTSTART;TZID=Mars/Olympus:20260309T090000')).toThrow(/Mars\/Olympus/)
  })
})

describe('lines', () => {
  it('unfolds a line that continues with a space or a tab', () => {
    const event = one(
      'DTSTART:20260309T160000Z',
      'SUMMARY:A long ti',
      ' tle that the wri',
      '\tter folded',
      'DESCRIPTION:one',
      '  two',
    )
    expect(event.title).toBe('A long title that the writer folded')
    // Only the first white space of a continued line goes away.
    expect(event.description).toBe('one two')
  })

  it('reads the escapes of a text value', () => {
    const event = one(
      'DTSTART:20260309T160000Z',
      String.raw`SUMMARY:Plan\, review\; ship \\ done`,
      String.raw`DESCRIPTION:Line one\nLine two\NLine three`,
      String.raw`LOCATION:Room 4\, floor 2`,
    )
    expect(event.title).toBe('Plan, review; ship \\ done')
    expect(event.description).toBe('Line one\nLine two\nLine three')
    expect(event.location).toBe('Room 4, floor 2')
  })

  it('reads a text with a colon and a semicolon in the value', () => {
    expect(one('DTSTART:20260309T160000Z', 'SUMMARY:Sync: 10:30; room 4').title).toBe(
      'Sync: 10:30; room 4',
    )
  })

  it('takes LF line ends and lower-case names', () => {
    const text = [
      'begin:vcalendar',
      'begin:vevent',
      'uid:lf@example.test',
      'dtstart;tzid=America/Los_Angeles:20260309T090000',
      'summary:Lower',
      'end:vevent',
      'end:vcalendar',
    ].join('\n')
    expect(parseICalendar(text)).toMatchObject([
      { uid: 'lf@example.test', title: 'Lower', start: '2026-03-09T16:00:00Z' },
    ])
  })

  it('reads UTF-8 text that a fold cut between two characters', () => {
    expect(one('DTSTART:20260309T160000Z', 'SUMMARY:Caf', ' é 🍪').title).toBe('Café 🍪')
  })

  it('does not take a property of an alarm as a property of the event', () => {
    const event = one(
      'DTSTART:20260309T160000Z',
      'SUMMARY:Planning',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'DESCRIPTION:Reminder',
      'TRIGGER:-PT15M',
      'END:VALARM',
    )
    expect(event.title).toBe('Planning')
    expect(event.description).toBeUndefined()
  })

  it('reads each event of a calendar, in order', () => {
    const events = parseICalendar(
      calendar(
        'BEGIN:VEVENT',
        'UID:a',
        'DTSTART:20260309T160000Z',
        'END:VEVENT',
        'BEGIN:VTODO',
        'UID:todo',
        'END:VTODO',
        'BEGIN:VEVENT',
        'UID:b',
        'DTSTART:20260310T160000Z',
        'END:VEVENT',
      ),
    )
    expect(events.map(event => event.uid)).toEqual(['a', 'b'])
  })

  it('refuses an event with no start, and a value that is not a time', () => {
    expect(() => one('SUMMARY:No start')).toThrow(ICalError)
    expect(() => one('DTSTART:tomorrow')).toThrow(ICalError)
    expect(() => one('DTSTART:20260309T160000Z', 'DURATION:1 hour')).toThrow(ICalError)
  })
})

describe('the fields of an event', () => {
  it('reads the status and the transparency', () => {
    const start = 'DTSTART:20260309T160000Z'
    expect(one(start, 'STATUS:TENTATIVE').status).toBe('tentative')
    expect(one(start, 'STATUS:CANCELLED').status).toBe('cancelled')
    expect(one(start, 'STATUS:CONFIRMED').status).toBe('confirmed')
    expect(one(start, 'TRANSP:TRANSPARENT').transparency).toBe('free')
    expect(one(start, 'TRANSP:OPAQUE').transparency).toBe('busy')
  })

  it('reads the organizer and each attendee with the response and the role', () => {
    const event = one(
      'DTSTART:20260309T160000Z',
      'ORGANIZER;CN=Ada Lovelace:MAILTO:ada@example.test',
      'ATTENDEE;CN="Hopper, Grace";PARTSTAT=ACCEPTED;ROLE=REQ-PARTICIPANT:mailto:grace@example.test',
      'ATTENDEE;PARTSTAT=TENTATIVE;ROLE=OPT-PARTICIPANT:mailto:linus@example.test',
      'ATTENDEE;CN="Room: 4";CUTYPE=ROOM;PARTSTAT=DECLINED:mailto:room4@example.test',
      'ATTENDEE:mailto:new@example.test',
      'ATTENDEE;CN=Guest;PARTSTAT=DELEGATED:invalid:nomail',
    )
    expect(event.organizer).toEqual({ name: 'Ada Lovelace', email: 'ada@example.test' })
    expect(event.attendees).toEqual([
      {
        name: 'Hopper, Grace',
        email: 'grace@example.test',
        response: 'accepted',
        role: 'required',
      },
      { email: 'linus@example.test', response: 'tentative', role: 'optional' },
      { name: 'Room: 4', email: 'room4@example.test', response: 'declined', role: 'resource' },
      { email: 'new@example.test', response: 'needs-action' },
      { name: 'Guest', response: 'needs-action' },
    ])
  })

  it('reads the caret escapes of a parameter (RFC 6868)', () => {
    const event = one(
      'DTSTART:20260309T160000Z',
      "ORGANIZER;CN=Ada ^'the count^' ^^:mailto:a@example.test",
    )
    expect(event.organizer?.name).toBe('Ada "the count" ^')
  })

  it('reads the address of the call', () => {
    const start = 'DTSTART:20260309T160000Z'
    expect(
      one(start, 'CONFERENCE;VALUE=URI;FEATURE=VIDEO:https://meet.example.test/abc').meetingUrl,
    ).toBe('https://meet.example.test/abc')
    expect(one(start, 'X-GOOGLE-CONFERENCE:https://meet.example.test/g').meetingUrl).toBe(
      'https://meet.example.test/g',
    )
    expect(
      one(start, 'X-MICROSOFT-SKYPETEAMSMEETINGURL:https://meet.example.test/t').meetingUrl,
    ).toBe('https://meet.example.test/t')
    expect(one(start).meetingUrl).toBeUndefined()
  })

  it('reads the rule, the added dates and the exceptions', () => {
    const event = one(
      'DTSTART;TZID=America/Los_Angeles:20260302T090000',
      'RRULE:FREQ=WEEKLY;BYDAY=MO',
      'EXDATE;TZID=America/Los_Angeles:20260309T090000,20260316T090000',
      'EXDATE:20260323T160000Z',
      'RDATE;TZID=America/Los_Angeles:20260304T090000',
      'RDATE;VALUE=PERIOD:20260305T170000Z/PT1H',
    )
    expect(event.recurrence).toEqual({
      rule: 'FREQ=WEEKLY;BYDAY=MO',
      exceptions: ['2026-03-09T16:00:00Z', '2026-03-16T16:00:00Z', '2026-03-23T16:00:00Z'],
      dates: ['2026-03-04T17:00:00Z', '2026-03-05T17:00:00Z'],
    })
    expect(one('DTSTART:20260309T160000Z').recurrence).toBeUndefined()
  })

  it('reads the occurrence id of a changed instance, in each form', () => {
    expect(
      one(
        'DTSTART;TZID=America/Los_Angeles:20260316T110000',
        'RECURRENCE-ID;TZID=America/Los_Angeles:20260316T090000',
      ).occurrenceId,
    ).toBe('2026-03-16T16:00:00Z')
    expect(one('DTSTART:20260316T180000Z', 'RECURRENCE-ID:20260316T160000Z').occurrenceId).toBe(
      '2026-03-16T16:00:00Z',
    )
    expect(
      one('DTSTART;VALUE=DATE:20260317', 'RECURRENCE-ID;VALUE=DATE:20260316').occurrenceId,
    ).toBe('2026-03-16')
    expect(one('DTSTART:20260316T110000', 'RECURRENCE-ID:20260316T090000').occurrenceId).toBe(
      '2026-03-16T09:00:00',
    )
  })
})

describe('a text that is not iCalendar', () => {
  it.each([
    [':value', /has no name or no value/],
    ['NAME', /has no name or no value/],
    ['DTSTART;TZID:20260309', /A parameter of the line .* has no value/],
    ['DTSTART;TZID="UTC:20260309', /A parameter of the line .* has no end/],
    ['DTSTART;TZID=UTC', /A parameter of the line .* has no end/],
    ['DTSTART;TZID="UTC"20260309', /The line .* has no value/],
    ['END:VEVENT', /END:VEVENT does not close a component/],
    ['BEGIN:VEVENT\nEND:VTODO', /END:VTODO does not close VEVENT/],
    ['BEGIN:VEVENT', /VEVENT has no END/],
  ])('refuses %j', (text, message) => {
    expect(() => parseICalendar(text)).toThrow(ICalError)
    expect(() => parseICalendar(text)).toThrow(message)
  })

  it('keeps a backslash that is not an escape', () => {
    expect(
      parseICalendar(
        calendar(...vevent('DTSTART:20260309T160000Z', String.raw`SUMMARY:C:\temp\x\\y`)),
      )[0]!.title,
    ).toBe(String.raw`C:\temp\x\y`)
  })

  it('reads a VEVENT and a VTIMEZONE that are not in a VCALENDAR', () => {
    const [event] = parseICalendar(
      [
        ...zone('Own', ['STANDARD', '20000101T000000', '+0500', '+0500']),
        'BEGIN:VEVENT',
        'DTSTART;TZID=Own:20260309T160000',
        'END:VEVENT',
      ].join('\n'),
    )
    expect(event!.start).toBe('2026-03-09T11:00:00Z')
  })
})

/** The lines of a VTIMEZONE. An observance: its name, start, two offsets, and more lines. */
function zone(tzid: string, ...observances: string[][]): string[] {
  return [
    'BEGIN:VTIMEZONE',
    `TZID:${tzid}`,
    ...observances.flatMap(([name, start, from, to, ...more]) => [
      `BEGIN:${name}`,
      `DTSTART:${start}`,
      `TZOFFSETFROM:${from}`,
      `TZOFFSETTO:${to}`,
      ...more,
      `END:${name}`,
    ]),
    'END:VTIMEZONE',
  ]
}

describe('the rules of a VTIMEZONE', () => {
  // The offsets fit no zone of the platform, so the reader uses the rules.
  const startIn = (local: string, ...observances: string[][]) =>
    parseICalendar(
      calendar(...zone('Own', ...observances), ...vevent(`DTSTART;TZID=Own:${local}`)),
    )[0]!.start
  const winter = (...more: string[]) => ['STANDARD', '20001101T020000', '+0223', '+0123', ...more]
  const summer = (...more: string[]) => ['DAYLIGHT', '20000401T020000', '+0123', '+0223', ...more]
  const NOON_WINTER = 'T10:37:00Z'
  const NOON_SUMMER = 'T09:37:00Z'

  it('uses the added dates of an observance', () => {
    const changes = [
      winter('RDATE:20251101T020000,20261101T020000'),
      summer('RDATE:20260401T020000'),
    ]
    expect(startIn('20260301T120000', ...changes)).toBe(`2026-03-01${NOON_WINTER}`)
    expect(startIn('20260501T120000', ...changes)).toBe(`2026-05-01${NOON_SUMMER}`)
    expect(startIn('20261201T120000', ...changes)).toBe(`2026-12-01${NOON_WINTER}`)
  })

  it('stops the rule of an observance at COUNT and at UNTIL', () => {
    const count = [winter('RRULE:FREQ=YEARLY'), summer('RRULE:FREQ=YEARLY;COUNT=26')]
    expect(startIn('20250501T120000', ...count)).toBe(`2025-05-01${NOON_SUMMER}`)
    expect(startIn('20260501T120000', ...count)).toBe(`2026-05-01${NOON_WINTER}`)
    const until = [winter('RRULE:FREQ=YEARLY'), summer('RRULE:FREQ=YEARLY;UNTIL=20250401T003700Z')]
    expect(startIn('20250501T120000', ...until)).toBe(`2025-05-01${NOON_SUMMER}`)
    expect(startIn('20260501T120000', ...until)).toBe(`2026-05-01${NOON_WINTER}`)
  })

  it('uses the offset before the first change, and in the time that a change skips', () => {
    const rules = [winter('RRULE:FREQ=YEARLY'), summer('RRULE:FREQ=YEARLY')]
    expect(startIn('19990501T120000', ...rules)).toBe(`1999-05-01${NOON_WINTER}`)
    expect(startIn('20260401T023000', ...rules)).toBe('2026-04-01T01:07:00Z')
    expect(startIn('20260401T030000', ...rules)).toBe('2026-04-01T00:37:00Z')
  })

  it('refuses a zone with no observance, and an offset that it cannot read', () => {
    expect(() => startIn('20260501T120000')).toThrow(/has no STANDARD and no DAYLIGHT/)
    expect(() => startIn('20260501T120000', ['STANDARD', '20000101T000000', '1', '+0100'])).toThrow(
      /"1" is not a UTC offset/,
    )
  })
})

describe('the small parts of an event', () => {
  it('takes the next property for a call when the first one is empty', () => {
    const event = one(
      'DTSTART:20260309T160000Z',
      'CONFERENCE:',
      'X-GOOGLE-CONFERENCE: https://meet.example.test/a ',
    )
    expect(event.meetingUrl).toBe('https://meet.example.test/a')
  })

  it('reads the role of a person that does not take part, and gives no role for none', () => {
    const { attendees } = one(
      'DTSTART:20260309T160000Z',
      'ATTENDEE;ROLE=NON-PARTICIPANT:mailto:a@example.test',
      'ATTENDEE:mailto:b@example.test',
    )
    expect(attendees).toStrictEqual([
      { email: 'a@example.test', response: 'needs-action', role: 'optional' },
      { email: 'b@example.test', response: 'needs-action' },
    ])
  })

  it('reads the days of a duration of an all-day event', () => {
    expect(one('DTSTART;VALUE=DATE:20260309', 'DURATION:P2D').end).toBe('2026-03-11')
    expect(one('DTSTART;VALUE=DATE:20260309', 'DURATION:P1DT24H').end).toBe('2026-03-11')
    expect(one('DTSTART:20260309T160000', 'DURATION:-PT1H').end).toBe('2026-03-09T15:00:00')
  })
})
