import { describe, expect, test } from 'bun:test'

import { parseEvents, parseTodos } from '../ical/index.ts'
import { instantOf, taskEntries } from './tasks.ts'

const BERLIN = 'Europe/Berlin'

// A VCALENDAR around the given VTODO bodies, the way a task app stores one.
const vcal = (...todos: string[][]): string =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Example Corp//Tasks//EN',
    ...todos.flatMap((lines) => ['BEGIN:VTODO', ...lines, 'END:VTODO']),
    'END:VCALENDAR',
    '',
  ].join('\r\n')

describe('parseTodos', () => {
  test('reads title, due date, priority, notes, status and completion', () => {
    const [todo] = parseTodos(
      vcal([
        'UID:milk@example.com',
        'SUMMARY:Buy milk\\, eggs',
        'DUE;VALUE=DATE:20261210',
        'PRIORITY:1',
        'DESCRIPTION:Oat milk\\nnot soy',
        'STATUS:NEEDS-ACTION',
        'DTSTAMP:20261201T090000Z',
      ])
    )
    expect(todo).toEqual({
      description: 'Oat milk\nnot soy',
      due: '2026-12-10',
      dueAllDay: true,
      lastModified: '2026-12-01T09:00:00Z',
      priority: 1,
      status: 'NEEDS-ACTION',
      title: 'Buy milk, eggs',
      uid: 'milk@example.com',
    })
  })

  test('reads a zoned due time, a completion stamp and leaves PRIORITY 0 out', () => {
    const [todo] = parseTodos(
      vcal([
        'UID:t1',
        'SUMMARY:Report',
        'DUE;TZID=Europe/Berlin:20261210T170000',
        'PRIORITY:0',
        'COMPLETED:20261209T100000Z',
        'PERCENT-COMPLETE:100',
      ])
    )
    expect(todo?.due).toBe('2026-12-10T17:00:00')
    expect(todo?.dueTzid).toBe(BERLIN)
    expect(todo?.priority).toBeUndefined()
    expect(todo?.completed).toBe('2026-12-09T10:00:00Z')
    expect(todo?.percentComplete).toBe(100)
  })

  test('tasks and events never read as each other', () => {
    const mixed = [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT',
      'UID:ev',
      'SUMMARY:Meeting',
      'DTSTART:20261210T090000Z',
      'END:VEVENT',
      'BEGIN:VTODO',
      'UID:td',
      'SUMMARY:Task',
      'END:VTODO',
      'END:VCALENDAR',
    ].join('\r\n')
    expect(parseTodos(mixed).map((t) => t.uid)).toEqual(['td'])
    expect(parseEvents(mixed).map((e) => e.uid)).toEqual(['ev'])
  })

  test('a VALARM summary does not replace the task title', () => {
    const [todo] = parseTodos(
      vcal([
        'UID:t',
        'SUMMARY:Call the plumber',
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'SUMMARY:Alarm',
        'TRIGGER:-PT15M',
        'END:VALARM',
      ])
    )
    expect(todo?.title).toBe('Call the plumber')
  })
})

describe('instantOf', () => {
  test('a due date falls due at the next midnight in the account zone', () => {
    const ms = instantOf({ allDay: true, value: '2026-12-10' }, BERLIN, true)
    expect(new Date(ms).toISOString()).toBe('2026-12-10T23:00:00.000Z')
  })

  test('a floating time is read in the account zone, a zoned one in its own', () => {
    expect(new Date(instantOf({ value: '2026-12-10T09:00:00' }, BERLIN)).toISOString()).toBe('2026-12-10T08:00:00.000Z')
    expect(new Date(instantOf({ tzid: 'America/New_York', value: '2026-12-10T09:00:00' }, BERLIN)).toISOString()).toBe(
      '2026-12-10T14:00:00.000Z'
    )
    expect(new Date(instantOf({ value: '2026-12-10T09:00:00Z' }, BERLIN)).toISOString()).toBe(
      '2026-12-10T09:00:00.000Z'
    )
  })
})

describe('taskEntries', () => {
  test('open lists undone tasks; completed and cancelled ones drop out', () => {
    const todos = parseTodos(
      vcal(
        ['UID:open', 'SUMMARY:Open'],
        ['UID:done', 'SUMMARY:Done', 'STATUS:COMPLETED'],
        ['UID:pct', 'SUMMARY:Pct', 'PERCENT-COMPLETE:100'],
        ['UID:stamp', 'SUMMARY:Stamp', 'COMPLETED:20261201T090000Z'],
        ['UID:cancel', 'SUMMARY:Cancel', 'STATUS:CANCELLED']
      )
    )
    expect(taskEntries(todos, 'open', 'UTC').map((e) => e.id)).toEqual(['open'])
    expect(taskEntries(todos, 'completed', 'UTC').map((e) => e.id)).toEqual(['done', 'pct', 'stamp'])
  })

  test('a task ticked off without a COMPLETED stamp counts from when it was last written', () => {
    const todos = parseTodos(vcal(['UID:a', 'STATUS:COMPLETED', 'LAST-MODIFIED:20261205T120000Z']))
    expect(taskEntries(todos, 'completed', 'UTC')[0]?.completedAt).toBe('2026-12-05T12:00:00.000Z')
  })

  test('a repeating task nobody ticked off yet is due at its first occurrence', () => {
    const todos = parseTodos(
      vcal([
        'UID:bins',
        'SUMMARY:Bins out',
        'DTSTART;VALUE=DATE:20261208',
        'DUE;VALUE=DATE:20261208',
        'RRULE:FREQ=WEEKLY',
      ])
    )
    const [entry] = taskEntries(todos, 'open', 'UTC')
    expect(entry?.id).toBe('bins#2026-12-08')
    expect(entry?.due?.value).toBe('2026-12-08')
    expect(entry?.recurrence).toBe('FREQ=WEEKLY')
  })

  test('a repeating task shows the occurrence after the latest one ticked off, skipping excluded ones', () => {
    const todos = parseTodos(
      vcal(
        [
          'UID:water',
          'SUMMARY:Water plants',
          'DTSTART;TZID=Europe/Berlin:20261201T080000',
          'DUE;TZID=Europe/Berlin:20261201T200000',
          'RRULE:FREQ=DAILY',
          'EXDATE;TZID=Europe/Berlin:20261204T080000',
        ],
        [
          'UID:water',
          'RECURRENCE-ID;TZID=Europe/Berlin:20261203T080000',
          'DTSTART;TZID=Europe/Berlin:20261203T080000',
          'DUE;TZID=Europe/Berlin:20261203T200000',
          'STATUS:COMPLETED',
          'COMPLETED:20261203T190000Z',
        ]
      )
    )
    const [entry] = taskEntries(todos, 'open', 'UTC')
    // 1 and 2 December were never ticked off, but 3 December was: the next open
    // one comes after it, and 4 December is excluded.
    expect(entry?.id).toBe('water#2026-12-05')
    expect(entry?.due).toEqual({ tzid: BERLIN, value: '2026-12-05T20:00:00' })
    expect(new Date(entry?.dueMs ?? 0).toISOString()).toBe('2026-12-05T19:00:00.000Z')
    expect(entry?.title).toBe('Water plants')

    const completed = taskEntries(todos, 'completed', 'UTC')
    expect(completed.map((e) => e.id)).toEqual(['water#2026-12-03'])
    expect(completed[0]?.title).toBe('Water plants')
  })

  test('an open override of the next occurrence supplies its own due time and title', () => {
    const todos = parseTodos(
      vcal(
        ['UID:r', 'SUMMARY:Review', 'DTSTART:20261201T090000Z', 'DUE:20261201T100000Z', 'RRULE:FREQ=WEEKLY'],
        ['UID:r', 'RECURRENCE-ID:20261201T090000Z', 'SUMMARY:Review (long)', 'DUE:20261201T160000Z']
      )
    )
    const [entry] = taskEntries(todos, 'open', 'UTC')
    expect(entry?.id).toBe('r#2026-12-01')
    expect(entry?.title).toBe('Review (long)')
    expect(entry?.due?.value).toBe('2026-12-01T16:00:00Z')
  })

  test('a series with every occurrence ticked off lists nothing open', () => {
    const todos = parseTodos(
      vcal(
        ['UID:s', 'SUMMARY:Twice', 'DTSTART:20261201T090000Z', 'RRULE:FREQ=DAILY;COUNT=2'],
        ['UID:s', 'RECURRENCE-ID:20261202T090000Z', 'STATUS:COMPLETED']
      )
    )
    expect(taskEntries(todos, 'open', 'UTC')).toEqual([])
  })

  test('a series whose rule cannot be read is shown as stored', () => {
    const todos = parseTodos(
      vcal(['UID:bad', 'SUMMARY:Odd', 'DTSTART:20261201T090000Z', 'DUE:20261201T090000Z', 'RRULE:FREQ=NEVER'])
    )
    const [entry] = taskEntries(todos, 'open', 'UTC')
    expect(entry?.id).toBe('bad')
    expect(entry?.unexpanded).toBe(true)
  })

  // rrule.js walks a rule that yields nothing to the year 9999, tens of
  // seconds (docs/upstream/rrule/rule-that-never-occurs-walks-to-9999.md).
  for (const rule of ['FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30', 'FREQ=MONTHLY;BYMONTH=4,6;BYMONTHDAY=31']) {
    test(`a series whose rule never produces a date is shown as stored at once: ${rule}`, () => {
      const todos = parseTodos(
        vcal(
          ['UID:never', 'SUMMARY:Never', 'DTSTART:20261201T090000Z', 'DUE:20261201T090000Z', `RRULE:${rule}`],
          ['UID:milk', 'SUMMARY:Buy milk', 'DUE;VALUE=DATE:20261210']
        )
      )
      const started = performance.now()
      const entries = taskEntries(todos, 'open', 'UTC')
      expect(performance.now() - started).toBeLessThan(1000)
      expect(entries.map((e) => [e.id, e.unexpanded])).toEqual([
        ['never', true],
        ['milk', undefined],
      ])
    })
  }

  test('a repeating task without DTSTART repeats from its due date', () => {
    const todos = parseTodos(vcal(['UID:d', 'SUMMARY:Rent', 'DUE;VALUE=DATE:20261201', 'RRULE:FREQ=MONTHLY']))
    expect(taskEntries(todos, 'open', 'UTC')[0]?.id).toBe('d#2026-12-01')
  })

  test('a floating RECURRENCE-ID is read as UTC wall clock, whatever the host zone', () => {
    const todos = parseTodos(
      vcal(
        ['UID:f', 'SUMMARY:Late', 'DTSTART:20261201T230000', 'DUE:20261201T233000', 'RRULE:FREQ=DAILY'],
        ['UID:f', 'RECURRENCE-ID:20261201T230000', 'STATUS:COMPLETED']
      )
    )
    expect(todos[1]?.recurrenceId).toBe('2026-12-01T23:00:00.000Z')
    expect(taskEntries(todos, 'open', BERLIN)[0]?.id).toBe('f#2026-12-02')
    expect(taskEntries(todos, 'completed', BERLIN)[0]?.id).toBe('f#2026-12-01')
  })

  test('a series ticked off for years is walked from the latest ticked-off occurrence', () => {
    const todos = parseTodos(
      vcal(
        ['UID:l', 'SUMMARY:Stretch', 'DTSTART;VALUE=DATE:20230101', 'DUE;VALUE=DATE:20230101', 'RRULE:FREQ=DAILY'],
        ['UID:l', 'RECURRENCE-ID;VALUE=DATE:20260416', 'STATUS:COMPLETED']
      )
    )
    const [entry] = taskEntries(todos, 'open', 'UTC')
    expect(entry?.id).toBe('l#2026-04-17')
    expect(entry?.due?.value).toBe('2026-04-17')
    expect(entry?.unexpanded).toBeUndefined()
  })

  test('a UTC UNTIL on an all-day series counts the day it names in the account zone', () => {
    const todos = parseTodos(
      vcal(
        ['UID:u', 'SUMMARY:Pack', 'DTSTART;VALUE=DATE:20261230', 'RRULE:FREQ=DAILY;UNTIL=20261230T230000Z'],
        ['UID:u', 'RECURRENCE-ID;VALUE=DATE:20261230', 'STATUS:COMPLETED']
      )
    )
    expect(taskEntries(todos, 'open', BERLIN)[0]?.id).toBe('u#2026-12-31')
  })
})
