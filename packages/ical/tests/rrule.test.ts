// The examples of RFC 5545, section 3.8.5.3, with the results that the RFC lists.
import { describe, expect, it } from 'vitest'
import { ICalError } from '../src/index.js'
import { days, series, starts } from './helpers.js'

const FROM = '1996-01-01T00:00:00Z'
const all = (start: string, rule: string, more: string[] = [], to = '2010-01-01T00:00:00Z') =>
  days(series(start, rule, more), FROM, to)

describe('a list with an empty value', () => {
  it.each([
    'BYHOUR=',
    'BYMINUTE=',
    'BYSECOND=9,',
    'BYHOUR=9,,10',
    'BYHOUR=9, ,10',
    'BYHOUR= ;INTERVAL=1',
  ])('refuses "%s"', part => {
    expect(() => all('19970902T090000', `FREQ=DAILY;COUNT=2;${part}`)).toThrow(ICalError)
  })
})

describe('COUNT, UNTIL and INTERVAL', () => {
  it('daily for 10 occurrences', () => {
    expect(all('19970902T090000', 'FREQ=DAILY;COUNT=10')).toEqual([
      '1997-09-02',
      '1997-09-03',
      '1997-09-04',
      '1997-09-05',
      '1997-09-06',
      '1997-09-07',
      '1997-09-08',
      '1997-09-09',
      '1997-09-10',
      '1997-09-11',
    ])
  })

  it('daily until 24 December 1997, and the wall time stays 09:00', () => {
    const found = starts(
      series('19970902T090000', 'FREQ=DAILY;UNTIL=19971224T000000Z'),
      FROM,
      '2010-01-01T00:00:00Z',
    )
    expect(found).toHaveLength(113)
    expect(found[0]).toBe('1997-09-02T09:00:00-04:00')
    expect(found.at(-1)).toBe('1997-12-23T09:00:00-05:00')
  })

  it('UNTIL includes an occurrence at that exact time', () => {
    // 09:00 in New York on 4 September 1997 is 13:00 UTC.
    const rule = (until: string) => all('19970902T090000', `FREQ=DAILY;UNTIL=${until}`)
    expect(rule('19970904T130000Z')).toEqual(['1997-09-02', '1997-09-03', '1997-09-04'])
    expect(rule('19970904T125959Z')).toEqual(['1997-09-02', '1997-09-03'])
    // A date as UNTIL includes that whole day.
    expect(rule('19970904')).toEqual(['1997-09-02', '1997-09-03', '1997-09-04'])
  })

  it('every other day, with no end', () => {
    expect(all('19970902T090000', 'FREQ=DAILY;INTERVAL=2', [], '1997-09-09T00:00:00Z')).toEqual([
      '1997-09-02',
      '1997-09-04',
      '1997-09-06',
      '1997-09-08',
    ])
  })

  it('every 10 days, 5 occurrences', () => {
    expect(all('19970902T090000', 'FREQ=DAILY;INTERVAL=10;COUNT=5')).toEqual([
      '1997-09-02',
      '1997-09-12',
      '1997-09-22',
      '1997-10-02',
      '1997-10-12',
    ])
  })

  it('COUNT counts from the start of the series, not from the start of the range', () => {
    expect(
      days(
        series('19970902T090000', 'FREQ=DAILY;COUNT=10'),
        '1997-09-09T14:00:00Z',
        FROM.replace('1996', '1998'),
      ),
    ).toEqual(['1997-09-10', '1997-09-11'])
  })

  it('a series with no end gives the occurrences of a range years later', () => {
    expect(
      days(
        series('19970902T090000', 'FREQ=WEEKLY'),
        '2026-03-01T00:00:00Z',
        '2026-03-20T00:00:00Z',
      ),
    ).toEqual(['2026-03-03', '2026-03-10', '2026-03-17'])
  })
})

describe('WEEKLY, BYDAY and WKST', () => {
  it('weekly for 10 occurrences, over the change to standard time', () => {
    const found = starts(
      series('19970902T090000', 'FREQ=WEEKLY;COUNT=10'),
      FROM,
      '1998-01-01T00:00:00Z',
    )
    expect(found.map(value => value.slice(5, 10))).toEqual([
      '09-02',
      '09-09',
      '09-16',
      '09-23',
      '09-30',
      '10-07',
      '10-14',
      '10-21',
      '10-28',
      '11-04',
    ])
    expect(found[7]).toBe('1997-10-21T09:00:00-04:00')
    expect(found[8]).toBe('1997-10-28T09:00:00-05:00')
  })

  it('weekly on Tuesday and Thursday for five weeks', () => {
    expect(all('19970902T090000', 'FREQ=WEEKLY;COUNT=10;WKST=SU;BYDAY=TU,TH')).toEqual([
      '1997-09-02',
      '1997-09-04',
      '1997-09-09',
      '1997-09-11',
      '1997-09-16',
      '1997-09-18',
      '1997-09-23',
      '1997-09-25',
      '1997-09-30',
      '1997-10-02',
    ])
  })

  it('every other week on Monday, Wednesday and Friday until 24 December 1997', () => {
    expect(
      all(
        '19970901T090000',
        'FREQ=WEEKLY;INTERVAL=2;UNTIL=19971224T000000Z;WKST=SU;BYDAY=MO,WE,FR',
      ),
    ).toEqual(
      [
        ['09', '01,03,05,15,17,19,29'],
        ['10', '01,03,13,15,17,27,29,31'],
        ['11', '10,12,14,24,26,28'],
        ['12', '08,10,12,22'],
      ].flatMap(([month, list]) => list!.split(',').map(day => `1997-${month}-${day}`)),
    )
  })

  it('WKST changes the result of a rule with INTERVAL=2', () => {
    const rule = (wkst: string) =>
      all('19970805T090000', `FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=${wkst}`)
    expect(rule('MO')).toEqual(['1997-08-05', '1997-08-10', '1997-08-19', '1997-08-24'])
    expect(rule('SU')).toEqual(['1997-08-05', '1997-08-17', '1997-08-19', '1997-08-31'])
  })
})

describe('MONTHLY', () => {
  it('the first Friday for 10 occurrences', () => {
    expect(all('19970905T090000', 'FREQ=MONTHLY;COUNT=10;BYDAY=1FR')).toEqual([
      '1997-09-05',
      '1997-10-03',
      '1997-11-07',
      '1997-12-05',
      '1998-01-02',
      '1998-02-06',
      '1998-03-06',
      '1998-04-03',
      '1998-05-01',
      '1998-06-05',
    ])
  })

  it('the last Friday of each month', () => {
    expect(all('19970926T090000', 'FREQ=MONTHLY;BYDAY=-1FR;COUNT=6')).toEqual([
      '1997-09-26',
      '1997-10-31',
      '1997-11-28',
      '1997-12-26',
      '1998-01-30',
      '1998-02-27',
    ])
  })

  it('every other month on the first and the last Sunday', () => {
    expect(all('19970907T090000', 'FREQ=MONTHLY;INTERVAL=2;COUNT=10;BYDAY=1SU,-1SU')).toEqual([
      '1997-09-07',
      '1997-09-28',
      '1997-11-02',
      '1997-11-30',
      '1998-01-04',
      '1998-01-25',
      '1998-03-01',
      '1998-03-29',
      '1998-05-03',
      '1998-05-31',
    ])
  })

  it('the second-to-last Monday for 6 months', () => {
    expect(all('19970922T090000', 'FREQ=MONTHLY;COUNT=6;BYDAY=-2MO')).toEqual([
      '1997-09-22',
      '1997-10-20',
      '1997-11-17',
      '1997-12-22',
      '1998-01-19',
      '1998-02-16',
    ])
  })

  it('the third-to-last day of the month', () => {
    expect(
      all('19970928T090000', 'FREQ=MONTHLY;BYMONTHDAY=-3', [], '1998-03-01T00:00:00Z'),
    ).toEqual(['1997-09-28', '1997-10-29', '1997-11-28', '1997-12-29', '1998-01-29', '1998-02-26'])
  })

  it('the first and the last day of the month', () => {
    expect(all('19970930T090000', 'FREQ=MONTHLY;COUNT=10;BYMONTHDAY=1,-1')).toEqual([
      '1997-09-30',
      '1997-10-01',
      '1997-10-31',
      '1997-11-01',
      '1997-11-30',
      '1997-12-01',
      '1997-12-31',
      '1998-01-01',
      '1998-01-31',
      '1998-02-01',
    ])
  })

  it('every 18 months on days 10 to 15', () => {
    expect(
      all('19970910T090000', 'FREQ=MONTHLY;INTERVAL=18;COUNT=10;BYMONTHDAY=10,11,12,13,14,15'),
    ).toEqual([
      '1997-09-10',
      '1997-09-11',
      '1997-09-12',
      '1997-09-13',
      '1997-09-14',
      '1997-09-15',
      '1999-03-10',
      '1999-03-11',
      '1999-03-12',
      '1999-03-13',
    ])
  })

  it('a day that a month does not have is skipped', () => {
    expect(all('20070115T090000', 'FREQ=MONTHLY;BYMONTHDAY=15,30;COUNT=5')).toEqual([
      '2007-01-15',
      '2007-01-30',
      '2007-02-15',
      '2007-03-15',
      '2007-03-30',
    ])
    // With no BYMONTHDAY, the day of the start is the day of each month.
    expect(all('20070131T090000', 'FREQ=MONTHLY;COUNT=4')).toEqual([
      '2007-01-31',
      '2007-03-31',
      '2007-05-31',
      '2007-07-31',
    ])
  })

  it('each Friday the 13th, with the start removed by EXDATE', () => {
    expect(
      all(
        '19970902T090000',
        'FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=13',
        ['EXDATE;TZID=America/New_York:19970902T090000'],
        '2000-12-31T00:00:00Z',
      ),
    ).toEqual(['1998-02-13', '1998-03-13', '1998-11-13', '1999-08-13', '2000-10-13'])
  })

  it('the first Saturday that follows the first Sunday of the month', () => {
    expect(
      all('19970913T090000', 'FREQ=MONTHLY;BYDAY=SA;BYMONTHDAY=7,8,9,10,11,12,13;COUNT=5'),
    ).toEqual(['1997-09-13', '1997-10-11', '1997-11-08', '1997-12-13', '1998-01-10'])
  })
})

describe('BYSETPOS', () => {
  it('the third Tuesday, Wednesday or Thursday of the month, for 3 months', () => {
    expect(all('19970904T090000', 'FREQ=MONTHLY;COUNT=3;BYDAY=TU,WE,TH;BYSETPOS=3')).toEqual([
      '1997-09-04',
      '1997-10-07',
      '1997-11-06',
    ])
  })

  it('the second-to-last weekday of the month', () => {
    expect(all('19970929T090000', 'FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-2;COUNT=7')).toEqual(
      [
        '1997-09-29',
        '1997-10-30',
        '1997-11-27',
        '1997-12-30',
        '1998-01-29',
        '1998-02-26',
        '1998-03-30',
      ],
    )
  })

  it('the last weekday of the month', () => {
    expect(
      all(
        '20260130T090000',
        'FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=4',
        [],
        '2027-01-01T00:00:00Z',
      ),
    ).toEqual(['2026-01-30', '2026-02-27', '2026-03-31', '2026-04-30'])
  })
})

describe('YEARLY', () => {
  it('in June and July for 10 occurrences', () => {
    expect(all('19970610T090000', 'FREQ=YEARLY;COUNT=10;BYMONTH=6,7')).toEqual(
      [1997, 1998, 1999, 2000, 2001].flatMap(year => [`${year}-06-10`, `${year}-07-10`]),
    )
  })

  it('every other year in January, February and March', () => {
    expect(all('19970310T090000', 'FREQ=YEARLY;INTERVAL=2;COUNT=10;BYMONTH=1,2,3')).toEqual([
      '1997-03-10',
      '1999-01-10',
      '1999-02-10',
      '1999-03-10',
      '2001-01-10',
      '2001-02-10',
      '2001-03-10',
      '2003-01-10',
      '2003-02-10',
      '2003-03-10',
    ])
  })

  it('every third year on day 1, 100 and 200', () => {
    expect(all('19970101T090000', 'FREQ=YEARLY;INTERVAL=3;COUNT=10;BYYEARDAY=1,100,200')).toEqual([
      '1997-01-01',
      '1997-04-10',
      '1997-07-19',
      '2000-01-01',
      '2000-04-09',
      '2000-07-18',
      '2003-01-01',
      '2003-04-10',
      '2003-07-19',
      '2006-01-01',
    ])
  })

  it('the 20th Monday of the year', () => {
    expect(all('19970519T090000', 'FREQ=YEARLY;BYDAY=20MO;COUNT=3')).toEqual([
      '1997-05-19',
      '1998-05-18',
      '1999-05-17',
    ])
  })

  it('the Monday of week 20', () => {
    expect(all('19970512T090000', 'FREQ=YEARLY;BYWEEKNO=20;BYDAY=MO;COUNT=3')).toEqual([
      '1997-05-12',
      '1998-05-11',
      '1999-05-17',
    ])
  })

  it('each Thursday in March', () => {
    expect(all('19970313T090000', 'FREQ=YEARLY;BYMONTH=3;BYDAY=TH;COUNT=7')).toEqual([
      '1997-03-13',
      '1997-03-20',
      '1997-03-27',
      '1998-03-05',
      '1998-03-12',
      '1998-03-19',
      '1998-03-26',
    ])
  })

  it('the day of an election: the Tuesday after the first Monday of November, each 4 years', () => {
    expect(
      all(
        '19961105T090000',
        'FREQ=YEARLY;INTERVAL=4;BYMONTH=11;BYDAY=TU;BYMONTHDAY=2,3,4,5,6,7,8;COUNT=3',
      ),
    ).toEqual(['1996-11-05', '2000-11-07', '2004-11-02'])
  })

  it('29 February repeats only in a leap year', () => {
    expect(all('20240229T090000', 'FREQ=YEARLY;COUNT=3', [], '2040-01-01T00:00:00Z')).toEqual([
      '2024-02-29',
      '2028-02-29',
      '2032-02-29',
    ])
  })
})

describe('BYHOUR and BYMINUTE', () => {
  it('give more than one time on each day', () => {
    expect(
      starts(
        series('19970902T090000', 'FREQ=DAILY;COUNT=5;BYHOUR=9,14;BYMINUTE=0,30'),
        FROM,
        '2010-01-01T00:00:00Z',
      ).map(value => value.slice(5, 16)),
    ).toEqual(['09-02T09:00', '09-02T09:30', '09-02T14:00', '09-02T14:30', '09-03T09:00'])
  })
})

describe('what the expander refuses', () => {
  it('a rule with a frequency under one day', () => {
    for (const freq of ['HOURLY', 'MINUTELY', 'SECONDLY']) {
      expect(() => all('19970902T090000', `FREQ=${freq};COUNT=3`)).toThrow(ICalError)
    }
  })

  it('a rule that it cannot read', () => {
    expect(() => all('19970902T090000', 'FREQ=SOMETIMES')).toThrow(ICalError)
    expect(() => all('19970902T090000', 'COUNT=3')).toThrow(ICalError)
    expect(() => all('19970902T090000', 'FREQ=WEEKLY;BYDAY=XX')).toThrow(ICalError)
    expect(() => all('19970902T090000', 'FREQ=DAILY;INTERVAL=0')).toThrow(ICalError)
  })

  it('a rule that never fits ends with the range', () => {
    expect(all('19970902T090000', 'FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30')).toEqual(['1997-09-02'])
  })
})

describe('the parts of a rule', () => {
  it('counts a week of the year from the end, and puts the weeks in order', () => {
    // 2020 has 53 weeks and 2021 has 52.
    expect(
      all('20200101T090000', 'FREQ=YEARLY;BYWEEKNO=-1,1;BYDAY=MO', [], '2022-01-01T00:00:00Z'),
    ).toEqual(['2020-01-01', '2020-12-28', '2021-01-04', '2021-12-27'])
  })

  it('uses the hour or the minute of the start for the part that the rule does not have', () => {
    const times = (rule: string) =>
      starts(series('19970902T093000', rule), FROM, '2010-01-01T00:00:00Z').map(value =>
        value.slice(11, 19),
      )
    expect(times('FREQ=DAILY;BYMINUTE=45,40;COUNT=3')).toEqual(['09:30:00', '09:40:00', '09:45:00'])
    expect(times('FREQ=DAILY;BYHOUR=11,10;COUNT=3')).toEqual(['09:30:00', '10:30:00', '11:30:00'])
  })

  it('gives each position of BYSETPOS one time, in order', () => {
    expect(all('19970901T090000', 'FREQ=WEEKLY;BYDAY=MO,WE,FR;BYSETPOS=-1,1,3,5;COUNT=4')).toEqual([
      '1997-09-01',
      '1997-09-05',
      '1997-09-08',
      '1997-09-12',
    ])
  })

  it('permits an empty part', () => {
    expect(all('19970902T090000', 'FREQ=DAILY;;COUNT=1;')).toEqual(['1997-09-02'])
  })

  it.each([
    ['FREQ=DAILY;COUNT', '"COUNT" has no value'],
    ['FREQ=DAILY;=1', '"=1" has no value'],
    ['FREQ=MONTHLY;BYMONTHDAY=0', '"0" is not a value of BYMONTHDAY'],
    ['FREQ=MONTHLY;BYMONTHDAY=-32', '"-32" is not a value of BYMONTHDAY'],
    ['FREQ=MONTHLY;BYDAY=1', '"1" is not a value of BYDAY'],
    ['FREQ=MONTHLY;BYDAY=XX', '"XX" is not a day of the week'],
    ['FREQ=DAILY;UNTIL=soon', '"SOON" is not a value of UNTIL'],
  ])('refuses %s', (rule, message) => {
    expect(() => all('19970902T090000', rule)).toThrow(message)
  })
})
