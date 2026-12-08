import { describe, expect, test } from 'bun:test'

import { parseTodos } from '../ical/index.ts'
import { planUpdate, type TaskChanges } from './task-update.ts'

const NOW = new Date('2026-12-08T10:00:00Z')
const ZONE = 'Europe/Berlin'

const calendar = (...lines: string[]): string =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Example Corp//Tasks//EN', ...lines, 'END:VCALENDAR', ''].join('\r\n')

const todo = (...lines: string[]): string => calendar('BEGIN:VTODO', ...lines, 'END:VTODO')

const plan = (ical: string, changes: TaskChanges, uid = 'dentist') =>
  planUpdate({ changes, ical, now: NOW, timeZone: ZONE, uid })

const written = (ical: string, changes: TaskChanges, uid = 'dentist'): string => {
  const result = plan(ical, changes, uid)
  expect(result.outcome.kind).toBe('changed')
  return result.update ?? ''
}

const STAMPS = ['DTSTAMP:20261208T100000Z', 'LAST-MODIFIED:20261208T100000Z']

const APPLE = todo(
  'UID:dentist',
  'DTSTAMP:20261201T080000Z',
  'SUMMARY:Call the dentist',
  'DESCRIPTION:Ask about the cleaning',
  'CATEGORIES:health',
  'X-APPLE-SORT-ORDER:740000000',
  'DTSTART;VALUE=DATE:20261210',
  'DUE;VALUE=DATE:20261210',
  'PRIORITY:9',
  'STATUS:NEEDS-ACTION',
  'BEGIN:VALARM',
  'ACTION:DISPLAY',
  'X-WR-ALARMUID:abc',
  'TRIGGER;VALUE=DATE-TIME:20261210T080000Z',
  'END:VALARM'
)

describe('planUpdate', () => {
  test('changes only the named properties and keeps every other line as stored', () => {
    const out = written(APPLE, { due: { date: '2026-12-14' }, priority: 1 })
    expect(out).toBe(
      todo(
        'UID:dentist',
        STAMPS[0] as string,
        'SUMMARY:Call the dentist',
        'DESCRIPTION:Ask about the cleaning',
        'CATEGORIES:health',
        'X-APPLE-SORT-ORDER:740000000',
        'DTSTART;VALUE=DATE:20261214',
        'DUE;VALUE=DATE:20261214',
        'PRIORITY:1',
        'STATUS:NEEDS-ACTION',
        STAMPS[1] as string,
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'X-WR-ALARMUID:abc',
        'TRIGGER;VALUE=DATE-TIME:20261210T080000Z',
        'END:VALARM'
      )
    )
  })

  test('the result names the fixed-time alerts the task keeps', () => {
    const result = plan(APPLE, { due: { date: '2026-12-14' } })
    expect(result.outcome).toEqual({
      alerts: [new Date('2026-12-10T08:00:00Z')],
      kind: 'changed',
      title: 'Call the dentist',
    })
  })

  test('removes the due date, its DTSTART twin and DURATION; clears notes and priority', () => {
    const out = written(APPLE, { due: null, notes: '', priority: null })
    const [parsed] = parseTodos(out)
    expect(parsed?.due).toBeUndefined()
    expect(parsed?.start).toBeUndefined()
    expect(parsed?.description).toBeUndefined()
    expect(parsed?.priority).toBeUndefined()
    expect(out).toContain('X-APPLE-SORT-ORDER:740000000')
    expect(out).toContain('TRIGGER;VALUE=DATE-TIME:20261210T080000Z')
  })

  test('a start date of its own stays when the due date goes or moves later', () => {
    const ical = todo('UID:dentist', 'SUMMARY:Call', 'DTSTART;VALUE=DATE:20261201', 'DUE;VALUE=DATE:20261210')
    expect(written(ical, { due: null })).toContain('DTSTART;VALUE=DATE:20261201')
    expect(written(ical, { due: { date: '2026-12-20' } })).toContain('DTSTART;VALUE=DATE:20261201')
    // A due date before the start takes the start with it.
    expect(written(ical, { due: { date: '2026-11-20' } })).toContain('DTSTART;VALUE=DATE:20261120')
  })

  test('a due time is written on the wall clock with its VTIMEZONE, added once', () => {
    const at = new Date('2026-12-14T08:00:00Z')
    const out = written(APPLE, { due: { at, timeZone: ZONE } })
    expect(out).toContain('DUE;TZID=Europe/Berlin:20261214T090000')
    // A date start cannot go with a date-time due: it follows.
    expect(out).toContain('DTSTART;TZID=Europe/Berlin:20261214T090000')
    expect(out.match(/BEGIN:VTIMEZONE/gu)?.length).toBe(1)
    expect(parseTodos(out)[0]).toMatchObject({ due: '2026-12-14T09:00:00', dueTzid: ZONE })
    const again = written(out, { due: { at: new Date('2026-12-15T08:00:00Z'), timeZone: ZONE } })
    expect(again.match(/BEGIN:VTIMEZONE/gu)?.length).toBe(1)
  })

  test('DUE replaces DURATION', () => {
    const ical = todo('UID:dentist', 'SUMMARY:Call', 'DTSTART:20261210T080000Z', 'DURATION:PT1H')
    const out = written(ical, { due: { at: new Date('2026-12-10T12:00:00Z'), timeZone: 'UTC' } })
    expect(out).not.toContain('DURATION')
    expect(out).toContain('DUE:20261210T120000Z')
    expect(out).toContain('DTSTART:20261210T080000Z')
  })

  test('an alert replaces every alarm; none removes them', () => {
    const out = written(APPLE, { alertAt: new Date('2026-12-14T07:30:00Z') })
    expect(out).not.toContain('X-WR-ALARMUID:abc')
    expect(out).toContain('TRIGGER;VALUE=DATE-TIME:20261214T073000Z')
    expect(out.match(/BEGIN:VALARM/gu)?.length).toBe(1)
    expect(written(APPLE, { alertAt: null })).not.toContain('VALARM')
  })

  test('removing the due date of a task with a relative alarm needs remindAt', () => {
    const ical = todo(
      'UID:dentist',
      'SUMMARY:Call',
      'DUE:20261210T090000Z',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'TRIGGER;RELATED=END:-PT15M',
      'END:VALARM'
    )
    expect(plan(ical, { due: null }).outcome.kind).toBe('relative-alarm')
    expect(written(ical, { alertAt: null, due: null })).not.toContain('VALARM')
  })

  test('an alarm relative to the due date needs it even when a start date stays', () => {
    const alarm = (trigger: string) =>
      todo(
        'UID:dentist',
        'SUMMARY:Call',
        'DTSTART:20261209T080000Z',
        'DUE:20261210T080000Z',
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        trigger,
        'END:VALARM'
      )
    expect(plan(alarm('TRIGGER;RELATED=END:-PT15M'), { due: null }).outcome.kind).toBe('relative-alarm')
    // One relative to the start still has it.
    expect(written(alarm('TRIGGER:-PT15M'), { due: null })).toContain('TRIGGER:-PT15M')
  })

  test('title and notes are escaped', () => {
    const out = written(APPLE, { notes: 'Line one\nwith, comma', title: 'Call; the dentist' })
    expect(out).toContain('SUMMARY:Call\\; the dentist')
    expect(out).toContain('DESCRIPTION:Line one\\nwith\\, comma')
    expect(parseTodos(out)[0]).toMatchObject({ description: 'Line one\nwith, comma', title: 'Call; the dentist' })
  })

  test('an assigned task is refused, and an unknown uid is not found', () => {
    const assigned = todo('UID:dentist', 'SUMMARY:Call', 'ATTENDEE:mailto:robin@example.com')
    expect(plan(assigned, { title: 'x' }).outcome.kind).toBe('assigned')
    expect(plan(APPLE, { title: 'x' }, 'other').outcome.kind).toBe('not-found')
  })

  describe('a repeating task', () => {
    const series = todo(
      'UID:dentist',
      'SUMMARY:Call the dentist',
      'DTSTART;VALUE=DATE:20261210',
      'DUE;VALUE=DATE:20261210',
      'RRULE:FREQ=MONTHLY;COUNT=6',
      'X-OTHER-APP:kept'
    )

    test('moves as a whole, its rule kept', () => {
      const out = written(series, { due: { date: '2026-12-14' } })
      expect(out).toContain('DTSTART;VALUE=DATE:20261214')
      expect(out).toContain('DUE;VALUE=DATE:20261214')
      expect(out).toContain('RRULE:FREQ=MONTHLY;COUNT=6')
      expect(out).toContain('X-OTHER-APP:kept')
    })

    test('a separate start moves by as much as the due date', () => {
      const ical = todo(
        'UID:dentist',
        'SUMMARY:Call',
        'DTSTART;VALUE=DATE:20261208',
        'DUE;VALUE=DATE:20261210',
        'RRULE:FREQ=WEEKLY'
      )
      const out = written(ical, { due: { date: '2026-12-14' } })
      expect(out).toContain('DTSTART;VALUE=DATE:20261212')
    })

    test('refuses a due change it cannot make as a whole', () => {
      expect(plan(series, { due: null }).outcome).toMatchObject({ kind: 'repeating-due', reason: 'remove' })
      const byDay = series.replace('RRULE:FREQ=MONTHLY;COUNT=6', 'RRULE:FREQ=WEEKLY;BYDAY=TH')
      expect(plan(byDay, { due: { date: '2026-12-14' } }).outcome).toMatchObject({ reason: 'rule' })
      const excluded = series.replace('X-OTHER-APP:kept', 'EXDATE;VALUE=DATE:20270110')
      expect(plan(excluded, { due: { date: '2026-12-14' } }).outcome).toMatchObject({ reason: 'overrides' })
      const extra = series.replace('X-OTHER-APP:kept', 'RDATE;VALUE=DATE:20261212')
      expect(plan(extra, { due: { date: '2026-12-14' } }).outcome).toMatchObject({ reason: 'overrides' })
      const until = series.replace('COUNT=6', 'UNTIL=20261231')
      expect(plan(until, { due: { date: '2027-01-14' } }).outcome).toMatchObject({ reason: 'until' })
      // Everything but the due date still changes on such a series.
      expect(written(until, { title: 'Call the clinic' })).toContain('SUMMARY:Call the clinic')
    })

    test('title, notes and priority reach the overrides that carry their own, and alerts leave them', () => {
      const ical = calendar(
        'BEGIN:VTODO',
        'UID:dentist',
        'SUMMARY:Call the dentist',
        'DTSTART;VALUE=DATE:20261210',
        'DUE;VALUE=DATE:20261210',
        'RRULE:FREQ=MONTHLY',
        'END:VTODO',
        'BEGIN:VTODO',
        'UID:dentist',
        'RECURRENCE-ID;VALUE=DATE:20270110',
        'SUMMARY:Call the dentist (January)',
        'DUE;VALUE=DATE:20270112',
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'TRIGGER;VALUE=DATE-TIME:20270112T080000Z',
        'END:VALARM',
        'END:VTODO'
      )
      expect(plan(ical, { due: { date: '2026-12-14' } }).outcome).toMatchObject({ reason: 'overrides' })
      const out = written(ical, { alertAt: new Date('2026-12-10T08:00:00Z'), priority: 1, title: 'Call the clinic' })
      const todos = parseTodos(out)
      expect(todos.map((t) => t.title)).toEqual(['Call the clinic', 'Call the clinic'])
      // The override had no PRIORITY of its own, so it takes the master's.
      expect(todos.map((t) => t.priority)).toEqual([1, undefined])
      expect(out.match(/BEGIN:VALARM/gu)?.length).toBe(1)
      expect(out).toContain('DUE;VALUE=DATE:20270112')
    })
  })
})
