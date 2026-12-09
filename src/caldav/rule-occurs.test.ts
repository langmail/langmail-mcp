import { describe, expect, test } from 'bun:test'
// A default import, as in the module under test: rrule is CommonJS.
import rruleLib from 'rrule'

import { ruleCanOccur, seriesRule } from './rule-occurs.ts'

const canOccur = (rule: string, start = '20261201T090000'): boolean =>
  ruleCanOccur(rruleLib.rrulestr(`DTSTART:${start}\nRRULE:${rule}`) as InstanceType<typeof rruleLib.RRule>)

const SUB_DAILY_RE = /HOURLY|MINUTELY|SECONDLY/u

// Rules that never produce a date. rrule.js walks each one to the year 9999
// (tens of seconds) or, for the sub-daily ones, loops forever in its `add*`.
const NEVER = [
  'FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30',
  'FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30',
  'FREQ=MONTHLY;BYMONTH=4,6;BYMONTHDAY=31',
  'FREQ=WEEKLY;BYMONTH=2;BYMONTHDAY=30',
  'FREQ=MINUTELY;BYMONTH=2;BYMONTHDAY=30',
  'FREQ=MINUTELY;BYMINUTE=61',
  'FREQ=HOURLY;INTERVAL=2;BYHOUR=4',
  'FREQ=MINUTELY;INTERVAL=120;BYHOUR=10',
  'FREQ=SECONDLY;INTERVAL=2;BYSECOND=1',
  'FREQ=DAILY;INTERVAL=7;BYDAY=MO',
  'FREQ=MONTHLY;BYDAY=MO;BYSETPOS=6',
  'FREQ=DAILY;BYSETPOS=2',
  'FREQ=YEARLY;INTERVAL=4;BYMONTH=2;BYMONTHDAY=29',
  // rrule.js judges the January days of a week that starts in December by the
  // previous year's week numbers, so week -53 comes up weekly only in DTSTART's
  // own week (not from this DTSTART).
  'FREQ=WEEKLY;BYWEEKNO=-53',
  'FREQ=WEEKLY;BYWEEKNO=54',
  'FREQ=WEEKLY;BYWEEKNO=1;BYMONTH=6',
]

// Rules that do produce dates, rare ones included.
const OCCURS = [
  'FREQ=DAILY',
  'FREQ=WEEKLY;BYDAY=TU,TH',
  'FREQ=MONTHLY;BYDAY=5FR',
  'FREQ=MONTHLY;BYMONTHDAY=31',
  'FREQ=MONTHLY;BYDAY=MO;BYSETPOS=-6',
  'FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29;BYDAY=MO',
  'FREQ=DAILY;BYMONTH=2;BYMONTHDAY=29;BYDAY=MO',
  'FREQ=DAILY;INTERVAL=2;BYMONTH=2;BYMONTHDAY=29;BYDAY=MO',
  'FREQ=DAILY;BYMONTH=2;BYDAY=6MO',
  'FREQ=DAILY;BYSETPOS=-2',
  'FREQ=WEEKLY;INTERVAL=3;BYMONTH=2',
  'FREQ=YEARLY;BYWEEKNO=53;BYDAY=TH',
  'FREQ=WEEKLY;BYWEEKNO=52;BYMONTHDAY=2',
  'FREQ=YEARLY;INTERVAL=37;BYMONTH=2;BYMONTHDAY=29',
  'FREQ=MONTHLY;INTERVAL=23;BYMONTHDAY=31',
  'FREQ=HOURLY;INTERVAL=5;BYHOUR=4',
  'FREQ=MINUTELY;INTERVAL=7;BYHOUR=9',
  'FREQ=SECONDLY;BYHOUR=4;BYMINUTE=3',
]

describe('ruleCanOccur', () => {
  for (const rule of NEVER) {
    test(`${rule} never occurs, decided in well under a second`, () => {
      const started = performance.now()
      expect(canOccur(rule)).toBe(false)
      expect(performance.now() - started).toBeLessThan(1000)
    })
  }

  for (const rule of OCCURS) {
    test(`${rule} occurs, and rrule.js finds a date`, () => {
      expect(canOccur(rule)).toBe(true)
      expect(rruleLib.rrulestr(`DTSTART:20261201T090000\nRRULE:${rule}`).after(new Date(0))).not.toBeNull()
    })
  }

  // Weekly rules whose only dates are January days of a week that starts in
  // December, which rrule.js judges by the previous year's week numbers.
  test('a weekly rule with BYWEEKNO follows rrule.js across the turn of the year', () => {
    for (const rule of [
      'FREQ=WEEKLY;BYWEEKNO=52;BYMONTH=1',
      'FREQ=WEEKLY;BYWEEKNO=-1;BYYEARDAY=1,2,3;WKST=SU',
      'FREQ=WEEKLY;BYWEEKNO=53;BYMONTH=1;BYMONTHDAY=1,2,3;WKST=TH',
    ]) {
      const dates = rruleLib.rrulestr(`DTSTART:99801201T090000\nRRULE:${rule}`).all()
      expect(dates.length).toBeGreaterThan(0)
      expect(dates.every((date) => date.getUTCMonth() === 0 && date.getUTCDate() <= 6)).toBe(true)
      expect([rule, canOccur(rule)]).toEqual([rule, true])
    }
    // From DTSTART on such a January day, its own period takes its own year's
    // week numbers; later ones take the previous year's. A December DTSTART in
    // such a week takes its own year's for the whole week.
    for (const start of ['99960101T090000', '99971231T090000', '99990104T090000']) {
      for (const rule of [
        'FREQ=WEEKLY;BYWEEKNO=1;BYMONTH=1',
        'FREQ=WEEKLY;BYWEEKNO=-53;BYMONTH=1',
        'FREQ=WEEKLY;BYWEEKNO=-1',
      ]) {
        const parsed = rruleLib.rrulestr(`DTSTART:${start}\nRRULE:${rule}`)
        const rruleFinds = parsed.after(parsed.options.dtstart, true) !== null
        expect([start, rule, canOccur(rule, start)]).toEqual([start, rule, rruleFinds])
      }
    }
  })

  // A BYMONTH alone must not let rrule.js fill in DTSTART's day of the month:
  // every day of February passes, though DTSTART is on the 31st.
  test('a daily rule with only BYMONTH occurs whatever day DTSTART is on', () => {
    expect(canOccur('FREQ=DAILY;BYMONTH=2', '20260131T090000')).toBe(true)
  })

  // rrule.js moves a MINUTELY counter with BYHOUR its own way: from a day that
  // fails its filters it jumps in steps of 15 hours here, which never land on 10.
  test('follows rrule.js where it leaves the RFC 5545 sequence', () => {
    expect(canOccur('FREQ=MINUTELY;BYHOUR=10;BYDAY=MO')).toBe(false)
    expect(canOccur('FREQ=MINUTELY;INTERVAL=150;BYHOUR=5')).toBe(true)
  })

  test('agrees with rrule.js where both end at 9999', () => {
    // DTSTART late enough that rrule.js finishes its walk quickly either way.
    for (const rule of [...NEVER.filter((r) => !SUB_DAILY_RE.test(r)), ...OCCURS.slice(0, 14)]) {
      const parsed = rruleLib.rrulestr(`DTSTART:99001201T090000\nRRULE:${rule}`)
      const rruleFinds = parsed.after(parsed.options.dtstart, true) !== null
      expect([rule, canOccur(rule, '99001201T090000')]).toEqual([rule, rruleFinds])
    }
  })
})

describe('seriesRule', () => {
  test('returns the rule for one that occurs', () => {
    expect(seriesRule('DTSTART:20261201T090000Z\nRRULE:FREQ=WEEKLY;COUNT=2').all()).toHaveLength(2)
  })

  test('throws for one that never occurs', () => {
    expect(() => seriesRule('DTSTART:20261201T090000Z\nRRULE:FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30')).toThrow()
  })
})
