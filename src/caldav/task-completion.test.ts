import { describe, expect, test } from 'bun:test'

import { parseTodos } from '../ical/index.ts'
import { type CompletionParams, planCompletion } from './task-completion.ts'
import { taskEntries } from './tasks.ts'

const NOW = new Date('2026-12-08T10:00:00Z')
const ZONE = 'Europe/Berlin'

const calendar = (...lines: string[]): string =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Example//Tasks//EN', ...lines, 'END:VCALENDAR', ''].join('\r\n')

const plan = (ical: string, uid: string, extra: Partial<CompletionParams> = {}) =>
  planCompletion({ ical, now: NOW, state: 'done', timeZone: ZONE, uid, ...extra })

const LONG_NOTES = `DESCRIPTION:${'Call the landlord about the heating, then pay. '.repeat(3)}`

const ONE_OFF = calendar(
  'BEGIN:VTODO',
  'UID:bill-1',
  'DTSTAMP:20261201T080000Z',
  'SUMMARY:Pay the electricity bill',
  // Folded as stored: the continuation lines must survive byte for byte.
  'DESCRIPTION:Call the landlord about the heating\\, then pay. Call the landlord',
  '  about the heating\\, then pay.',
  'CATEGORIES:home,bills',
  'X-APPLE-SORT-ORDER:740000000',
  'DUE;VALUE=DATE:20261210',
  'STATUS:NEEDS-ACTION',
  'BEGIN:VALARM',
  'ACTION:DISPLAY',
  'TRIGGER;VALUE=DATE-TIME:20261210T080000Z',
  'END:VALARM',
  'END:VTODO'
)

describe('a one-off task', () => {
  test('completing it sets the status, the time and the percentage, and keeps every other line', () => {
    const { outcome, update, create } = plan(ONE_OFF, 'bill-1')
    expect(outcome).toEqual({ kind: 'changed', title: 'Pay the electricity bill' })
    expect(create).toBeUndefined()
    expect(update).toContain('STATUS:COMPLETED\r\n')
    expect(update).toContain('COMPLETED:20261208T100000Z\r\n')
    expect(update).toContain('PERCENT-COMPLETE:100\r\n')
    expect(update).toContain('LAST-MODIFIED:20261208T100000Z\r\n')
    expect(update).not.toContain('NEEDS-ACTION')
    for (const kept of [
      'DESCRIPTION:Call the landlord about the heating\\, then pay. Call the landlord\r\n  about the heating\\, then pay.',
      'CATEGORIES:home,bills',
      'X-APPLE-SORT-ORDER:740000000',
      'DUE;VALUE=DATE:20261210',
      'BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER;VALUE=DATE-TIME:20261210T080000Z\r\nEND:VALARM',
      'PRODID:-//Example//Tasks//EN',
    ]) {
      expect(update).toContain(kept)
    }
    const [todo] = parseTodos(update ?? '')
    expect(todo?.status).toBe('COMPLETED')
    expect(todo?.completed).toBe('2026-12-08T10:00:00Z')
  })

  test('completing it again changes nothing', () => {
    const done = plan(ONE_OFF, 'bill-1').update ?? ''
    expect(plan(done, 'bill-1')).toEqual({ outcome: { kind: 'unchanged', title: 'Pay the electricity bill' } })
  })

  test('reopening it sets it back to needs-action and removes the completion', () => {
    const done = plan(ONE_OFF, 'bill-1').update ?? ''
    const { outcome, update } = plan(done, 'bill-1', { state: 'open' })
    expect(outcome.kind).toBe('changed')
    expect(update).toContain('STATUS:NEEDS-ACTION')
    expect(update).not.toContain('COMPLETED:')
    expect(update).not.toContain('PERCENT-COMPLETE')
    expect(update).toContain('X-APPLE-SORT-ORDER:740000000')
    expect(plan(update ?? '', 'bill-1', { state: 'open' }).outcome.kind).toBe('unchanged')
  })

  test('a task an app ticked off with only PERCENT-COMPLETE counts as done', () => {
    const ical = calendar('BEGIN:VTODO', 'UID:t', 'SUMMARY:Done elsewhere', 'PERCENT-COMPLETE:100', 'END:VTODO')
    expect(plan(ical, 't').outcome.kind).toBe('unchanged')
    expect(plan(ical, 't', { state: 'open' }).update).not.toContain('PERCENT-COMPLETE')
  })

  test('an occurrence date on a one-off task names nothing', () => {
    expect(plan(ONE_OFF, 'bill-1', { date: '2026-12-10' }).outcome).toEqual({ kind: 'not-found' })
  })

  test('blank lines after END:VCALENDAR do not move it', () => {
    const update = plan(`${ONE_OFF}\t\r\n`, 'bill-1').update ?? ''
    expect(update.trimEnd().endsWith('END:VCALENDAR')).toBe(true)
  })

  test('a long notes line is kept as it was folded', () => {
    const ical = calendar('BEGIN:VTODO', 'UID:t', 'SUMMARY:Long', LONG_NOTES, 'END:VTODO')
    expect(plan(ical, 't').update).toContain(LONG_NOTES)
  })
})

test('an assigned task is never written', () => {
  const ical = calendar(
    'BEGIN:VTODO',
    'UID:shared-1',
    'SUMMARY:Review the budget',
    'ORGANIZER:mailto:lead@example.com',
    'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:me@example.com',
    'END:VTODO'
  )
  expect(plan(ical, 'shared-1')).toEqual({ outcome: { kind: 'assigned', title: 'Review the budget' } })
})

test('a UID the object does not hold is not found', () => {
  expect(plan(ONE_OFF, 'other')).toEqual({ outcome: { kind: 'not-found' } })
})

const RENT = calendar(
  'BEGIN:VTIMEZONE',
  'TZID:Europe/Berlin',
  'BEGIN:STANDARD',
  'DTSTART:19701025T030000',
  'TZOFFSETFROM:+0200',
  'TZOFFSETTO:+0100',
  'END:STANDARD',
  'END:VTIMEZONE',
  'BEGIN:VTODO',
  'UID:rent-1',
  'DTSTAMP:20261101T000000Z',
  'SUMMARY:Pay rent',
  'X-APPLE-SORT-ORDER:12',
  'DTSTART;TZID=Europe/Berlin:20261201T090000',
  'DUE;TZID=Europe/Berlin:20261201T090000',
  'RRULE:FREQ=MONTHLY;COUNT=3',
  'BEGIN:VALARM',
  'ACTION:DISPLAY',
  'TRIGGER;VALUE=DATE-TIME:20261201T080000Z',
  'END:VALARM',
  'END:VTODO'
)

describe('an occurrence of a repeating task', () => {
  test('completes in a copy, and the series moves on to the next occurrence', () => {
    const { outcome, update, create } = plan(RENT, 'rent-1', { date: '2026-12-01' })
    expect(outcome).toEqual({
      kind: 'changed',
      next: { due: '2027-01-01T09:00:00 (Europe/Berlin)', id: 'rent-1#2027-01-01' },
      title: 'Pay rent',
    })
    expect(update).toContain('DTSTART;TZID=Europe/Berlin:20270101T090000')
    expect(update).toContain('DUE;TZID=Europe/Berlin:20270101T090000')
    expect(update).toContain('RRULE:FREQ=MONTHLY;COUNT=2')
    expect(update).toContain('X-APPLE-SORT-ORDER:12')
    // The fixed-time alert moves with it: 09:00 in Berlin is 08:00Z in January too.
    expect(update).toContain('TRIGGER;VALUE=DATE-TIME:20270101T080000Z')
    expect(update).not.toContain('STATUS:COMPLETED')

    const [copy] = parseTodos(create ?? '')
    expect(copy).toMatchObject({
      due: '2026-12-01T09:00:00',
      dueTzid: 'Europe/Berlin',
      status: 'COMPLETED',
      title: 'Pay rent',
      uid: 'rent-1#2026-12-01',
    })
    expect(copy?.recurrence).toBeUndefined()
    expect(create).toContain('RELATED-TO;RELTYPE=SIBLING:rent-1')
    expect(create).toContain('X-APPLE-SORT-ORDER:12')
    expect(create).toContain('BEGIN:VTIMEZONE')
    expect(create).not.toContain('VALARM')

    // list_tasks now shows the next occurrence open, and the copy completed.
    const [open] = taskEntries(parseTodos(update ?? ''), 'open', ZONE)
    expect(open?.id).toBe('rent-1#2027-01-01')
    expect(taskEntries(parseTodos(create ?? ''), 'completed', ZONE).map((e) => e.id)).toEqual(['rent-1#2026-12-01'])
  })

  test('the bare UID of an open repeating task names no occurrence, so a re-run cannot tick off the next one', () => {
    expect(plan(RENT, 'rent-1')).toEqual({
      outcome: { kind: 'occurrence-needed', next: 'rent-1#2026-12-01', title: 'Pay rent' },
    })
    expect(plan(RENT, 'rent-1', { state: 'open' }).outcome.kind).toBe('unchanged')
  })

  test('the copy keeps the task’s own links and length, and takes the master’s lines an override leaves out', () => {
    const ical = calendar(
      'BEGIN:VTODO',
      'UID:sub',
      'SUMMARY:Stretch',
      'DESCRIPTION:Ten minutes',
      'PRIORITY:1',
      'RELATED-TO:parent-1',
      'DTSTART:20261207T070000Z',
      'DURATION:PT1H',
      'RRULE:FREQ=DAILY',
      'END:VTODO',
      'BEGIN:VTODO',
      'UID:sub',
      'RECURRENCE-ID:20261207T070000Z',
      'SUMMARY:Stretch longer',
      'DTSTART:20261207T080000Z',
      'END:VTODO'
    )
    const { create } = plan(ical, 'sub', { date: '2026-12-07' })
    for (const line of [
      'RELATED-TO:parent-1',
      'RELATED-TO;RELTYPE=SIBLING:sub',
      'DURATION:PT1H',
      'DESCRIPTION:Ten minutes',
      'PRIORITY:1',
      'SUMMARY:Stretch longer',
      'DTSTART:20261207T080000Z',
    ]) {
      expect(create).toContain(`${line}\r\n`)
    }
    expect(create).not.toContain('SUMMARY:Stretch\r\n')
  })

  test('the last occurrence ticks off an override another app wrote for it too', () => {
    const ical = calendar(
      'BEGIN:VTODO',
      'UID:once',
      'SUMMARY:Once',
      'DTSTART;VALUE=DATE:20261205',
      'RRULE:FREQ=DAILY;COUNT=1',
      'END:VTODO',
      'BEGIN:VTODO',
      'UID:once',
      'RECURRENCE-ID;VALUE=DATE:20261205',
      'SUMMARY:Once, moved',
      'STATUS:NEEDS-ACTION',
      'END:VTODO'
    )
    const { update } = plan(ical, 'once', { date: '2026-12-05' })
    expect(parseTodos(update ?? '').map((t) => t.status)).toEqual(['COMPLETED', 'COMPLETED'])
  })

  test('the alert moves by the same local time across a DST change', () => {
    const ical = calendar(
      'BEGIN:VTODO',
      'UID:wk',
      'SUMMARY:Weekly',
      'DTSTART;TZID=Europe/Berlin:20261019T090000',
      'RRULE:FREQ=WEEKLY',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'TRIGGER;VALUE=DATE-TIME:20261019T070000Z',
      'END:VALARM',
      'END:VTODO'
    )
    const { update } = plan(ical, 'wk', { date: '2026-10-19' })
    expect(update).toContain('DTSTART;TZID=Europe/Berlin:20261026T090000')
    expect(update).toContain('TRIGGER;VALUE=DATE-TIME:20261026T080000Z')
  })

  test('re-running on the copy changes nothing, and reopening reopens the copy', () => {
    const create = plan(RENT, 'rent-1', { date: '2026-12-01' }).create ?? ''
    expect(plan(create, 'rent-1#2026-12-01').outcome.kind).toBe('unchanged')
    const reopened = plan(create, 'rent-1#2026-12-01', { state: 'open' })
    expect(reopened.outcome.kind).toBe('changed')
    expect(reopened.update).toContain('STATUS:NEEDS-ACTION')
  })

  test('an occurrence before the open one is done already; a later one is refused', () => {
    const update = plan(RENT, 'rent-1', { date: '2026-12-01' }).update ?? ''
    expect(plan(update, 'rent-1', { date: '2026-12-01' }).outcome.kind).toBe('unchanged')
    expect(plan(update, 'rent-1', { date: '2027-02-01' }).outcome).toEqual({
      kind: 'not-next',
      next: 'rent-1#2027-01-01',
      title: 'Pay rent',
    })
  })

  test('the last occurrence completes the task itself', () => {
    const first = plan(RENT, 'rent-1', { date: '2026-12-01' }).update ?? ''
    const second = plan(first, 'rent-1', { date: '2027-01-01' }).update ?? ''
    expect(second).toContain('RRULE:FREQ=MONTHLY;COUNT=1')
    const last = plan(second, 'rent-1', { date: '2027-02-01' })
    expect(last.outcome).toEqual({ kind: 'changed', title: 'Pay rent' })
    expect(last.create).toBeUndefined()
    expect(last.update).toContain('STATUS:COMPLETED')
    expect(taskEntries(parseTodos(last.update ?? ''), 'open', ZONE)).toEqual([])
    expect(plan(last.update ?? '', 'rent-1', { date: '2027-02-01' }).outcome.kind).toBe('unchanged')
    // Reopening a finished series reopens the task.
    expect(plan(last.update ?? '', 'rent-1', { state: 'open' }).update).toContain('STATUS:NEEDS-ACTION')
  })

  test('a series of due dates only moves its due date, and skips excluded occurrences', () => {
    const ical = calendar(
      'BEGIN:VTODO',
      'UID:bins',
      'SUMMARY:Put the bins out',
      'DUE;VALUE=DATE:20261207',
      'RRULE:FREQ=WEEKLY',
      'EXDATE;VALUE=DATE:20261214',
      'END:VTODO'
    )
    const { outcome, update, create } = plan(ical, 'bins', { date: '2026-12-07' })
    expect(outcome).toMatchObject({ next: { due: '2026-12-21', id: 'bins#2026-12-21' } })
    expect(update).toContain('DUE;VALUE=DATE:20261221')
    expect(update).toContain('RRULE:FREQ=WEEKLY\r\n')
    expect(update).not.toContain('DTSTART')
    expect(create).toContain('DUE;VALUE=DATE:20261207')
  })

  test('an occurrence another app ticked off is reopened in its override', () => {
    const ical = calendar(
      'BEGIN:VTODO',
      'UID:plants',
      'SUMMARY:Water the plants',
      'DTSTART;VALUE=DATE:20261201',
      'DUE;VALUE=DATE:20261201',
      'RRULE:FREQ=WEEKLY',
      'END:VTODO',
      'BEGIN:VTODO',
      'UID:plants',
      'RECURRENCE-ID;VALUE=DATE:20261201',
      'SUMMARY:Water the plants',
      'STATUS:COMPLETED',
      'COMPLETED:20261201T180000Z',
      'END:VTODO'
    )
    expect(plan(ical, 'plants', { date: '2026-12-01' }).outcome.kind).toBe('unchanged')
    const { outcome, update } = plan(ical, 'plants', { date: '2026-12-01', state: 'open' })
    expect(outcome.kind).toBe('changed')
    const todos = parseTodos(update ?? '')
    expect(todos.find((t) => t.recurrenceId)?.status).toBe('NEEDS-ACTION')
    expect(todos.find((t) => !t.recurrenceId)?.start).toBe('2026-12-01')
  })

  test('an open occurrence another app changed is completed from its override, which the copy replaces', () => {
    const ical = calendar(
      'BEGIN:VTODO',
      'UID:gym',
      'SUMMARY:Gym',
      'DTSTART;VALUE=DATE:20261207',
      'RRULE:FREQ=DAILY',
      'END:VTODO',
      'BEGIN:VTODO',
      'UID:gym',
      'RECURRENCE-ID;VALUE=DATE:20261207',
      'SUMMARY:Gym, legs day',
      'DTSTART;VALUE=DATE:20261207',
      'END:VTODO'
    )
    const { outcome, update, create } = plan(ical, 'gym', { date: '2026-12-07' })
    expect(outcome).toMatchObject({ kind: 'changed', next: { id: 'gym#2026-12-08' }, title: 'Gym, legs day' })
    expect(parseTodos(update ?? '')).toHaveLength(1)
    expect(create).toContain('SUMMARY:Gym, legs day')
    expect(create).not.toContain('RECURRENCE-ID')
  })

  test('a rule that cannot be read is not written', () => {
    const ical = calendar(
      'BEGIN:VTODO',
      'UID:odd',
      'SUMMARY:Odd',
      'DTSTART;VALUE=DATE:20261207',
      'RRULE:FREQ=NEVERLY',
      'END:VTODO'
    )
    expect(plan(ical, 'odd').outcome).toEqual({ kind: 'unreadable', title: 'Odd' })
  })
})
