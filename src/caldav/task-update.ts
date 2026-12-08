// What update_task writes to change a task: the stored task object patched as
// text (vtodo-edit.ts), so only the properties the call names change and every
// other line, `X-` properties, categories, the repeat rule and alarms included,
// stays as stored.
//
// - Title, notes and priority are set on the task, and on each override of a
//   repeating task's occurrence that carries its own value, so the whole
//   series shows the change.
// - A due date is written in create_task's forms (vtodo.ts). DURATION goes,
//   since DUE replaces it. DTSTART follows the due date when it was the same
//   moment (the form Apple Reminders writes), when its value type would
//   differ, or when it would fall after the new due date; a separate start
//   date stays. On a repeating task the series moves: DUE and DTSTART are both
//   its first open occurrence then (complete_tasks moves them on), so a
//   separate start in the same form moves by as much as the due date, and one
//   in another form takes the due date. A series whose occurrences cannot all
//   move with it (overrides, EXDATE, RDATE, BY parts, UNTIL) is refused.
// - An alert replaces every alarm of the task with one at a fixed time, the
//   form create_task writes, and overrides lose theirs; "none" removes them all.
//
// Pure in/out, like task-completion.ts; the tool reads and writes
// (tools/update-task.ts).

import { foldLine } from './ical.ts'
import {
  ABSOLUTE_TRIGGER_RE,
  ICAL_UTC_RE,
  icalValue,
  isAssigned,
  replacedCalendar,
  type Stored,
  stamped,
  storedTodos,
} from './task-completion.ts'
import { dueOf, instantOf, startOf, type TaskTime, wallMs, wallValue } from './tasks.ts'
import { toWallClockIso, UTC_TIME_ZONE } from './timezone.ts'
import { alarmLines, dueLine, escapeText, type TodoDue, writableDue } from './vtodo.ts'
import {
  type Component,
  type Entry,
  hasProperty,
  lineHead,
  lineValue,
  parseCalendar,
  propertyLine,
  type StoredCalendar,
  serializeCalendar,
} from './vtodo-edit.ts'

const CRLF = '\r\n'
const BY_PART_RE = /(?:^|;)BY[A-Z]+=/iu
const UNTIL_RE = /(?:^|;)UNTIL=/iu
const RELATIVE_TRIGGER_RE = /^TRIGGER(?![^:]*VALUE=DATE-TIME)[;:]/imu
const END_TRIGGER_RE = /^TRIGGER[^:]*RELATED=END/imu
const TZID_RE = /^TZID:(.+)$/imu

export interface TaskChanges {
  // The new alert, or null to remove every alert.
  alertAt?: Date | null
  // The new due date, or null to remove it.
  due?: TodoDue | null
  // The new notes; '' removes them.
  notes?: string
  // PRIORITY 1, 5 or 9, or null to remove it.
  priority?: number | null
  title?: string
}

export type UpdateOutcome =
  | { kind: 'not-found' }
  | { kind: 'assigned'; title: string }
  // A due change on a repeating task that cannot be moved as a whole:
  // `overrides` when occurrences were changed or excluded on their own dates,
  // `rule` when its rule pins days, `until` when it ends on a date (UNTIL), `remove` for
  // removing a repeating task's due date.
  | { kind: 'repeating-due'; reason: 'overrides' | 'remove' | 'rule' | 'until'; title: string }
  // Removing the due date would leave an alarm set relative to it.
  | { kind: 'relative-alarm'; title: string }
  // `alerts`: the fixed-time alerts the task has afterwards.
  | { alerts: Date[]; kind: 'changed'; title: string }

export interface UpdatePlan {
  outcome: UpdateOutcome
  // The stored object rewritten, to PUT back under its ETag.
  update?: string
}

export interface UpdateParams {
  changes: TaskChanges
  // The stored object holding the task.
  ical: string
  now: Date
  // The account's zone, for reading floating and date values.
  timeZone: string
  uid: string
}

// The moment and form of a due value, as tasks.ts reads one.
const dueTime = (due: TodoDue): TaskTime => {
  if ('date' in due) {
    return { allDay: true, value: due.date }
  }
  if (due.timeZone === UTC_TIME_ZONE) {
    return { value: `${due.at.toISOString().slice(0, 19)}Z` }
  }
  return { tzid: due.timeZone, value: toWallClockIso(due.at, due.timeZone).slice(0, 19) }
}

const sameMoment = (a: TaskTime, b: TaskTime, timeZone: string): boolean =>
  Boolean(a.allDay) === Boolean(b.allDay) && instantOf(a, timeZone) === instantOf(b, timeZone)

const sameForm = (a: TaskTime, b: TaskTime): boolean =>
  Boolean(a.allDay) === Boolean(b.allDay) && a.tzid === b.tzid && a.value.endsWith('Z') === b.value.endsWith('Z')

const isAlarm = (e: Entry): boolean => e.key === 'BEGIN:VALARM'

const hasAlarmLine = (c: Component, re: RegExp): boolean =>
  c.entries.some((e) => isAlarm(e) && e.lines.some((l) => re.test(l)))

const withAlarm = (c: Component, alarm: string[] | null): Component => {
  const entries = c.entries.filter((e) => !isAlarm(e))
  return alarm
    ? { ...c, entries: [...entries, { key: 'BEGIN:VALARM', lines: alarm.flatMap((l) => foldLine(l).split(CRLF)) }] }
    : { ...c, entries }
}

// The fixed-time alerts of a component.
const absoluteAlerts = (c: Component): Date[] =>
  c.entries.filter(isAlarm).flatMap((e) =>
    e.lines.flatMap((line) => {
      const at = ICAL_UTC_RE.exec(ABSOLUTE_TRIGGER_RE.exec(line)?.[2] ?? '')
      if (!at) {
        return []
      }
      const [, y, mo, d, h, mi, s] = at
      return [new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}Z`)]
    })
  )

type DueEdit = { changes: Record<string, string | null>; vtimezone?: string } | { refused: UpdateOutcome }

// DTSTART on the new due date, in its form.
const startOnDue = (line: string): string => `DTSTART${line.slice('DUE'.length)}`

// Why a repeating task's due date cannot change as a whole, if it cannot.
const repeatingRefusal = (master: Stored, all: Stored[], due: TodoDue | null): UpdateOutcome | undefined => {
  const { todo } = master
  if (todo.recurrence === undefined) {
    return
  }
  const title = todo.title
  if (due === null) {
    return { kind: 'repeating-due', reason: 'remove', title }
  }
  if (all.length > 1 || (todo.excludedDates?.length ?? 0) > 0 || hasProperty(master.component, 'RDATE')) {
    return { kind: 'repeating-due', reason: 'overrides', title }
  }
  if (BY_PART_RE.test(todo.recurrence)) {
    return { kind: 'repeating-due', reason: 'rule', title }
  }
  // Moved past its UNTIL a series would have no occurrence left, and a new
  // value type would need the UNTIL rewritten in it.
  if (UNTIL_RE.test(todo.recurrence)) {
    return { kind: 'repeating-due', reason: 'until', title }
  }
}

const removedDue = (master: Stored, all: Stored[], p: UpdateParams): DueEdit => {
  const oldDue = dueOf(master.todo)
  const start = startOf(master.todo)
  const startGoes = start !== undefined && oldDue !== undefined && sameMoment(start, oldDue, p.timeZone)
  const anchorLeft = start !== undefined && !startGoes
  // An alarm relative to the end needs DUE; one relative to the start, DTSTART.
  const stranded = (s: Stored): boolean =>
    hasAlarmLine(s.component, END_TRIGGER_RE) || (!anchorLeft && hasAlarmLine(s.component, RELATIVE_TRIGGER_RE))
  if (p.changes.alertAt === undefined && all.some(stranded)) {
    return { refused: { kind: 'relative-alarm', title: master.todo.title } }
  }
  return { changes: { DUE: null, DURATION: null, ...(startGoes ? { DTSTART: null } : {}) } }
}

// The DTSTART line that goes with a new due date, or undefined to keep it.
const startFor = (master: Stored, next: TaskTime, line: string, timeZone: string): string | undefined => {
  const oldDue = dueOf(master.todo)
  const start = startOf(master.todo)
  const startLine = propertyLine(master.component, 'DTSTART')
  if (!(start && startLine)) {
    return
  }
  const follows =
    (oldDue !== undefined && sameMoment(start, oldDue, timeZone)) ||
    Boolean(start.allDay) !== Boolean(next.allDay) ||
    instantOf(start, timeZone) > instantOf(next, timeZone)
  if (follows) {
    return startOnDue(line)
  }
  if (master.todo.recurrence === undefined) {
    return
  }
  if (oldDue && sameForm(start, next) && sameForm(oldDue, next)) {
    // The series moves: its separate start by as much as its due date.
    const by = wallMs(next.value) - wallMs(oldDue.value)
    return `${lineHead(startLine)}:${icalValue(wallValue(wallMs(start.value) + by, start))}`
  }
  return startOnDue(line)
}

const dueEdit = (master: Stored, all: Stored[], p: UpdateParams, due: TodoDue | null): DueEdit => {
  const refused = repeatingRefusal(master, all, due)
  if (refused) {
    return { refused }
  }
  if (due === null) {
    return removedDue(master, all, p)
  }
  const written = writableDue(due)
  const line = dueLine(written.due)
  const start = startFor(master, dueTime(written.due), line, p.timeZone)
  return {
    changes: { DUE: line, DURATION: null, ...(start ? { DTSTART: start } : {}) },
    ...(written.vtimezone ? { vtimezone: written.vtimezone } : {}),
  }
}

// The calendar with the VTIMEZONE for a TZID, unless it has one already.
const withTimeZone = (cal: StoredCalendar, block: string | undefined): StoredCalendar => {
  if (!block) {
    return cal
  }
  const tzid = TZID_RE.exec(block)?.[1]?.trim()
  const has = cal.components.some(
    (c) => c.name === 'VTIMEZONE' && lineValue(propertyLine(c, 'TZID') ?? '').trim() === tzid
  )
  if (has) {
    return cal
  }
  const [zone] = parseCalendar(`BEGIN:VCALENDAR${CRLF}${block}${CRLF}END:VCALENDAR${CRLF}`).components
  return zone ? { ...cal, components: [zone, ...cal.components] } : cal
}

// Title, notes and priority as property lines; null removes one.
const textChanges = (c: TaskChanges): Record<string, string | null> => ({
  ...(c.title === undefined ? {} : { SUMMARY: `SUMMARY:${escapeText(c.title)}` }),
  ...(c.notes === undefined ? {} : { DESCRIPTION: c.notes ? `DESCRIPTION:${escapeText(c.notes)}` : null }),
  ...(c.priority === undefined ? {} : { PRIORITY: c.priority ? `PRIORITY:${c.priority}` : null }),
})

// The text changes an override takes: the properties it carries itself.
const overrideChanges = (c: Component, text: Record<string, string | null>): Record<string, string | null> =>
  Object.fromEntries(Object.entries(text).filter(([name]) => hasProperty(c, name)))

export const planUpdate = (p: UpdateParams): UpdatePlan => {
  const cal = parseCalendar(p.ical)
  const all = storedTodos(cal, p.uid)
  const master = all.find((s) => s.todo.recurrenceId === undefined)
  if (!master) {
    return { outcome: { kind: 'not-found' } }
  }
  const oldTitle = master.todo.title
  if (all.some((s) => isAssigned(s.component))) {
    return { outcome: { kind: 'assigned', title: oldTitle } }
  }
  const { changes, now } = p
  const title = changes.title ?? oldTitle
  let due: DueEdit = { changes: {} }
  if (changes.due !== undefined) {
    due = dueEdit(master, all, p, changes.due)
    if ('refused' in due) {
      return { outcome: due.refused }
    }
  }
  const text = textChanges(changes)
  const alarm = changes.alertAt === undefined ? undefined : changes.alertAt && alarmLines(title, changes.alertAt)

  let masterOut = stamped(master.component, now, { ...text, ...due.changes })
  if (alarm !== undefined) {
    masterOut = withAlarm(masterOut, alarm)
  }
  let out = replacedCalendar(cal, master.component, masterOut)
  for (const o of all.filter((s) => s !== master)) {
    const own = overrideChanges(o.component, text)
    const dropsAlarms = alarm !== undefined && o.component.entries.some(isAlarm)
    if (Object.keys(own).length === 0 && !dropsAlarms) {
      continue
    }
    const changed = stamped(o.component, now, own)
    out = replacedCalendar(out, o.component, dropsAlarms ? withAlarm(changed, null) : changed)
  }
  out = withTimeZone(out, due.vtimezone)
  return {
    outcome: { alerts: absoluteAlerts(masterOut), kind: 'changed', title },
    update: serializeCalendar(out),
  }
}
