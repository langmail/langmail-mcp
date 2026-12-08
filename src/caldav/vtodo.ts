// Writes a new task: a VCALENDAR holding one VTODO (RFC 5545 §3.6.2), as
// create_task PUTs it to a task list. ical-generator writes events only, so
// the lines are written here, escaped and folded like buildInvite's.
//
// The forms are the ones task apps read: a due date as `DUE;VALUE=DATE`, a
// due time on the account's wall clock with its VTIMEZONE, and an alert as a
// DISPLAY VALARM with an absolute UTC trigger, the form Apple Reminders
// writes. A task made from an email carries `URL:message:%3C…%3E`, which
// Apple Reminders opens in Mail, and the JMAP email id in EMAIL_ID_PROPERTY.

import { EMAIL_ID_PROPERTY } from '../ical/index.ts'
import { foldLine, vtimezoneComponent } from './ical.ts'
import { toWallClockIso, UTC_TIME_ZONE } from './timezone.ts'

const CRLF = '\r\n'
const TEXT_SPECIALS_RE = /[\\;,]/gu
const NEWLINE_RE = /\r\n|\r|\n/gu
const DATE_PUNCTUATION_RE = /[-:]/gu
const FRACTION_RE = /\.\d+/u
// Apple writes both `message:%3C…%3E` and `message://%3C…%3E`.
const MESSAGE_URL_RE = /^message:(?:\/\/)?(.+)$/iu
const ANGLE_BRACKETS_RE = /^<|>$/gu
const TRAILING_CRLF_RE = /\r\n$/u

// A due value: a date (the task is due that day, at no time), or an instant
// written on the wall clock of `timeZone`.
export type TodoDue = { date: string } | { at: Date; timeZone: string }

export interface TodoInput {
  // Instant the alert fires; written as an absolute UTC trigger.
  alertAt?: Date
  description?: string
  due?: TodoDue
  // The source email: its RFC 5322 Message-ID (no angle brackets) and JMAP id.
  email?: { id: string; messageId?: string }
  // PRIORITY: 1 (high), 5 (medium) or 9 (low).
  priority?: number
  title: string
  uid: string
}

// TEXT escaping, RFC 5545 §3.3.11.
export const escapeText = (value: string): string =>
  value.replace(TEXT_SPECIALS_RE, (ch) => `\\${ch}`).replace(NEWLINE_RE, '\\n')

const compact = (iso: string): string => iso.replace(DATE_PUNCTUATION_RE, '').replace(FRACTION_RE, '')

// A plain Date first: a TZDate (timezone.ts) prints its own zone's wall clock.
export const utcStamp = (at: Date): string => `${compact(new Date(at.getTime()).toISOString().slice(0, 19))}Z`

// `message:` URL of a Message-ID: the brackets percent-encoded and `@` kept, as
// Apple Mail writes it. Other characters a URL cannot carry are encoded too.
export const messageUrl = (messageId: string): string => `message:${encodeURI(`<${messageId}>`).replaceAll('#', '%23')}`

// The Message-ID (no angle brackets) a `message:` URL names, or undefined.
export const messageIdOfUrl = (url: string): string | undefined => {
  const match = MESSAGE_URL_RE.exec(url.trim())
  if (!match?.[1]) {
    return
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(match[1])
  } catch {
    return
  }
  const id = decoded.replace(ANGLE_BRACKETS_RE, '').trim()
  return id || undefined
}

export const dueLine = (due: TodoDue): string => {
  if ('date' in due) {
    return `DUE;VALUE=DATE:${due.date.replaceAll('-', '')}`
  }
  if (due.timeZone === UTC_TIME_ZONE) {
    return `DUE:${utcStamp(due.at)}`
  }
  return `DUE;TZID=${due.timeZone}:${compact(toWallClockIso(due.at, due.timeZone))}`
}

// The VTIMEZONE a zoned due time needs, or nothing.
const zoneOf = (due: TodoDue | undefined): string | undefined =>
  due && 'at' in due && due.timeZone !== UTC_TIME_ZONE ? due.timeZone : undefined

// A due value as it is written, with the VTIMEZONE block (folded, CRLF-joined)
// a zoned time needs. A zone the library does not know is written in UTC
// instead, so a TZID always has its VTIMEZONE.
export const writableDue = (due: TodoDue): { due: TodoDue; vtimezone?: string } => {
  const zone = zoneOf(due)
  if (!(zone && 'at' in due)) {
    return { due }
  }
  const block = vtimezoneComponent(zone)
  return block
    ? { due, vtimezone: block.replace(TRAILING_CRLF_RE, '') }
    : { due: { at: due.at, timeZone: UTC_TIME_ZONE } }
}

// A DISPLAY alarm at a fixed time, the form Apple Reminders writes: unfolded lines.
export const alarmLines = (title: string, at: Date): string[] => [
  'BEGIN:VALARM',
  'ACTION:DISPLAY',
  `DESCRIPTION:${escapeText(title)}`,
  `TRIGGER;VALUE=DATE-TIME:${utcStamp(at)}`,
  'END:VALARM',
]

export const buildTodo = (input: TodoInput, now = new Date()): string => {
  const written = input.due ? writableDue(input.due) : undefined
  const due = written?.due
  const vtimezone = written?.vtimezone ?? ''
  const stamp = utcStamp(now)
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Langmail//MCP//EN',
    'CALSCALE:GREGORIAN',
    ...(vtimezone ? [vtimezone] : []),
    'BEGIN:VTODO',
    `UID:${input.uid}`,
    `DTSTAMP:${stamp}`,
    `CREATED:${stamp}`,
    `LAST-MODIFIED:${stamp}`,
    `SUMMARY:${escapeText(input.title)}`,
    'STATUS:NEEDS-ACTION',
    ...(due ? [dueLine(due)] : []),
    ...(input.priority ? [`PRIORITY:${input.priority}`] : []),
    ...(input.description ? [`DESCRIPTION:${escapeText(input.description)}`] : []),
    ...(input.email?.messageId ? [`URL:${messageUrl(input.email.messageId)}`] : []),
    ...(input.email ? [`${EMAIL_ID_PROPERTY}:${escapeText(input.email.id)}`] : []),
    ...(input.alertAt ? alarmLines(input.title, input.alertAt) : []),
    'END:VTODO',
    'END:VCALENDAR',
  ]
  // The VTIMEZONE block comes folded and CRLF-joined already.
  return `${lines.map((line) => (line === vtimezone ? line : foldLine(line))).join(CRLF)}${CRLF}`
}
