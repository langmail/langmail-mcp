import { describe, expect, test } from 'bun:test'

import { parseTodos } from '../ical/index.ts'
import { buildTodo, messageIdOfUrl, messageUrl } from './vtodo.ts'

const NOW = new Date('2026-12-07T14:00:00Z')

describe('buildTodo', () => {
  test('a due date stays a date, and the task is open', () => {
    const ical = buildTodo({ due: { date: '2026-12-11' }, title: 'Oat milk', uid: 'u1' }, NOW)
    expect(ical).toContain('DUE;VALUE=DATE:20261211\r\n')
    expect(ical).toContain('STATUS:NEEDS-ACTION\r\n')
    expect(ical).toContain('CREATED:20261207T140000Z\r\n')
    expect(ical).not.toContain('VTIMEZONE')
    const [todo] = parseTodos(ical)
    expect(todo).toMatchObject({ due: '2026-12-11', dueAllDay: true, title: 'Oat milk', uid: 'u1' })
  })

  test('a due time is written on the wall clock of its zone, with the VTIMEZONE', () => {
    const at = new Date('2026-12-11T16:00:00Z')
    const ical = buildTodo({ due: { at, timeZone: 'Europe/Berlin' }, title: 'Report', uid: 'u2' }, NOW)
    expect(ical).toContain('DUE;TZID=Europe/Berlin:20261211T170000\r\n')
    expect(ical).toContain('BEGIN:VTIMEZONE\r\nTZID:Europe/Berlin\r\n')
    expect(parseTodos(ical)[0]).toMatchObject({ due: '2026-12-11T17:00:00', dueTzid: 'Europe/Berlin' })
  })

  test('a due time in UTC is written in UTC with no VTIMEZONE', () => {
    const ical = buildTodo(
      { due: { at: new Date('2026-12-11T16:00:00Z'), timeZone: 'UTC' }, title: 'R', uid: 'u' },
      NOW
    )
    expect(ical).toContain('DUE:20261211T160000Z\r\n')
    expect(ical).not.toContain('VTIMEZONE')
  })

  test('an alert is a DISPLAY VALARM with an absolute UTC trigger', () => {
    const ical = buildTodo({ alertAt: new Date('2026-12-11T08:00:00Z'), title: 'Pay', uid: 'u3' }, NOW)
    expect(ical).toContain(
      'BEGIN:VALARM\r\nACTION:DISPLAY\r\nDESCRIPTION:Pay\r\nTRIGGER;VALUE=DATE-TIME:20261211T080000Z\r\nEND:VALARM\r\n'
    )
  })

  test('text is escaped and long lines folded; priority, the URL and the email id are written', () => {
    const ical = buildTodo(
      {
        description: `Line one; two, three\\four\nnext ${'x'.repeat(100)}`,
        email: { id: 'M42', messageId: 'inv-1@billing.example.com' },
        priority: 1,
        title: 'Pay, now',
        uid: 'u4',
      },
      NOW
    )
    expect(ical).toContain('SUMMARY:Pay\\, now\r\n')
    expect(ical).toContain('PRIORITY:1\r\n')
    expect(ical).toContain('URL:message:%3Cinv-1@billing.example.com%3E\r\n')
    expect(ical).toContain('X-JMAP-EMAIL-ID:M42\r\n')
    expect(ical.split('\r\n').every((line) => new TextEncoder().encode(line).length <= 75)).toBe(true)
    const [todo] = parseTodos(ical)
    expect(todo?.description).toBe(`Line one; two, three\\four\nnext ${'x'.repeat(100)}`)
    expect(todo?.title).toBe('Pay, now')
    expect(todo?.priority).toBe(1)
    expect(todo?.emailId).toBe('M42')
    expect(todo?.url).toBe('message:%3Cinv-1@billing.example.com%3E')
  })
})

describe('message: URLs', () => {
  test('round-trip a Message-ID, as Apple Mail writes and reads them', () => {
    expect(messageUrl('a#b@example.org')).toBe('message:%3Ca%23b@example.org%3E')
    expect(messageIdOfUrl(messageUrl('a#b@example.org'))).toBe('a#b@example.org')
    expect(messageIdOfUrl('message:<plain@example.org>')).toBe('plain@example.org')
    expect(messageIdOfUrl('MESSAGE:%3Ccase@example.org%3E')).toBe('case@example.org')
    expect(messageIdOfUrl('message://%3Cslashes@example.org%3E')).toBe('slashes@example.org')
  })

  test('anything else names no message', () => {
    expect(messageIdOfUrl('https://example.org/x')).toBeUndefined()
    expect(messageIdOfUrl('message:%E0%A4%A')).toBeUndefined()
    expect(messageIdOfUrl('message:')).toBeUndefined()
  })
})
