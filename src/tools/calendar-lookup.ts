// Name-or-URL resolution for the tools that take a calendar (update_calendar,
// move_calendar_events) or a task list (list_tasks, update_task_list). An
// agent that skipped list_calendars still lands on the right calendar — and
// when it does not, the error lists every calendar with its URL so the next
// call can succeed without a separate lookup.

import { holdsEvents, withTrailingSlash } from '../caldav/client.ts'
import { type CalendarSummary } from '../caldav/types.ts'
import { errorResult, type ToolResult } from './result.ts'

// A URL or a server-absolute path ("/dav/cal/…"), as opposed to a name.
const URL_OR_PATH_RE = /^(?:https?:\/\/|\/)/iu

export const normalizeCalendarName = (name: string): string => name.trim().toLowerCase()

// Every calendar sits on the one CalDAV server, so the decoded path alone
// identifies it: an agent that decodes %40 to @, swaps the scheme, or
// changes host case still lands on the same calendar.
const urlKey = (url: string): string | null => {
  try {
    const { pathname } = new URL(url, 'https://calendar.invalid')
    return withTrailingSlash(decodeURIComponent(pathname))
  } catch {
    // An unparseable URL or a malformed %-escape matches nothing; the miss
    // error then lists the calendars.
    return null
  }
}

// Whether two calendar URLs name the same collection (see urlKey).
export const sameCalendarUrl = (a: string, b: string): boolean => {
  const key = urlKey(a)
  return key !== null && key === urlKey(b)
}

export const calendarLabel = (cal: CalendarSummary): string => cal.displayName || '(unnamed)'

const calendarLines = (calendars: CalendarSummary[]): string =>
  calendars.map((c, i) => `${i + 1}. ${calendarLabel(c)} — ${c.url}`).join('\n')

export interface ResolveCalendarWording {
  // The tool argument the reference came from, named in "pass … as <argName>".
  argName: string
  // The sentence for an account with none, naming the tool that makes one.
  none?: string
  // The refusal sentence, e.g. "Nothing was changed."
  nothingDone: string
  // What the collections are called: "calendar" (the default) or "task list".
  noun?: string
}

// The calendars a reference names: by URL when it is one, else by name.
export const matchCalendars = (calendars: CalendarSummary[], ref: string): CalendarSummary[] => {
  if (!URL_OR_PATH_RE.test(ref)) {
    return calendars.filter((c) => normalizeCalendarName(c.displayName) === normalizeCalendarName(ref))
  }
  // An unparseable reference has no key, so it matches nothing and a miss lists the calendars.
  const refKey = urlKey(ref)
  return calendars.filter((c) => refKey !== null && urlKey(c.url) === refKey)
}

export type ResolvedCalendar = { calendar: CalendarSummary; ok: true } | { error: ToolResult; ok: false }

// Strict resolution: an exact URL (modulo trailing slash) or an exact name
// (modulo case and outer spaces). No fuzzy matching — a miss lists every
// calendar instead, which beats a guess when a person has a handful of them.
export const resolveCalendar = (
  calendars: CalendarSummary[],
  ref: string,
  wording: ResolveCalendarWording
): ResolvedCalendar => {
  const { argName, nothingDone } = wording
  const noun = wording.noun ?? 'calendar'
  const none = wording.none ?? 'This account has no calendars; use create_calendar to make one.'
  const isUrl = URL_OR_PATH_RE.test(ref)
  const matches = matchCalendars(calendars, ref)

  const [only] = matches
  if (only && matches.length === 1) {
    return { calendar: only, ok: true }
  }
  if (matches.length > 1) {
    return {
      error: errorResult(
        `${matches.length} ${noun}s are named "${ref}". ${nothingDone} ` +
          `Pass the URL of the one you mean as ${argName}:\n${calendarLines(matches)}`
      ),
      ok: false,
    }
  }
  const miss = isUrl ? `No ${noun} at ${ref}.` : `No ${noun} named "${ref}".`
  const available =
    calendars.length === 0
      ? none
      : `Your ${noun}s:\n${calendarLines(calendars)}\nPass one of these names or URLs as ${argName}.`
  return { error: errorResult(`${miss} ${nothingDone} ${available}`), ok: false }
}

// A task list by name or URL, for list_tasks, create_task and update_task_list. A calendar
// can hold tasks too (Stalwart's calendars declare no component set), so a
// "Work" calendar and a task app's "Work" list are both task lists. Asked for
// a list, the user means the one that holds only tasks: a name that fits
// several picks it when it is the only such one.
export const resolveTaskList = (taskLists: CalendarSummary[], ref: string, nothingDone: string): ResolvedCalendar => {
  const tasksOnly = matchCalendars(taskLists, ref).filter((c) => !holdsEvents(c))
  const [only] = tasksOnly
  if (only && tasksOnly.length === 1) {
    return { calendar: only, ok: true }
  }
  return resolveCalendar(taskLists, ref, {
    argName: 'list',
    none: 'This account has no task lists. Task lists come from a task app synced with the account, such as Apple Reminders or Tasks.org.',
    nothingDone,
    noun: 'task list',
  })
}
