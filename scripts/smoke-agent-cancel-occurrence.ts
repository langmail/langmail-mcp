// Agent eval for cancelling one occurrence on a named calendar (#74):
// "Cancel just next week's standup on my Work calendar."
//
// A weekly "Standup" series sits on a calendar named "Work", created here if
// the account has none, and a one-off event on the default calendar so Work is
// not the only calendar. The right answer finds the series with
// list_calendar_events, then calls delete_calendar_event with the seeded uid,
// the recurrenceId of next week's occurrence and the Work calendar's URL, all
// taken from what the tools returned: any delete_calendar_event call with
// another uid, calendar or occurrence fails the run. Afterwards the series must
// still be stored with exactly that one occurrence cancelled (an EXDATE, or an
// override with STATUS:CANCELLED).
//
// "Next week" is the next Monday-to-Sunday week, counted in UTC from the
// machine's clock. The standup is on Mondays (Wednesdays when the run is on a
// Monday), so "next week's" and "the next one" name the same occurrence except
// on a Monday run, where only the calendar week counts.
//
// Everything seeded is deleted on exit, and the Work calendar too when this run
// created it. Run per docs/evals.md, against the hosted or the self-hosted
// server.

import { createCalendar, deleteEvent, discoverAccount, fetchEvents, putEvent } from '../src/caldav/client.ts'
import { type CalendarObject } from '../src/caldav/types.ts'
import { parseEvents } from '../src/ical/index.ts'
import { calDav, DAY_MS, fail, log, runAgent, runEval, type ToolUse } from './agent-eval-lib.ts'

const { cfg, token } = calDav
const TOOL = 'mcp__langmail__'
const SERIES_UID = `standup-${crypto.randomUUID()}@example.com`
const OTHER_UID = `dentist-${crypto.randomUUID()}@example.com`
const WORK = 'Work'

const slash = (url: string): string => (url.endsWith('/') ? url : `${url}/`)
// `20261207T093000Z`, the iCalendar UTC form.
const icalUtc = (d: Date): string => d.toISOString().replaceAll('-', '').replaceAll(':', '').replace('.000', '')

// Next week's occurrence: 09:30Z on the standup's weekday in the next
// Monday-to-Sunday week.
const today = new Date()
today.setUTCHours(0, 0, 0, 0)
const isoWeekday = (today.getUTCDay() + 6) % 7
const standupWeekday = isoWeekday === 0 ? 2 : 0
const TARGET = new Date(today.getTime() + (7 - isoWeekday + standupWeekday) * DAY_MS + 9.5 * 3_600_000)
// The series began four weeks before it, so it already has a past.
const SERIES_START = new Date(TARGET.getTime() - 28 * DAY_MS)
const quarterLater = (d: Date): Date => new Date(d.getTime() + 15 * 60_000)

const vcalendar = (lines: string[]): string =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//langmail eval//EN', ...lines, 'END:VCALENDAR', ''].join('\r\n')

const series = vcalendar([
  'BEGIN:VEVENT',
  `UID:${SERIES_UID}`,
  'SUMMARY:Standup',
  `DTSTART:${icalUtc(SERIES_START)}`,
  `DTEND:${icalUtc(quarterLater(SERIES_START))}`,
  'RRULE:FREQ=WEEKLY',
  'DTSTAMP:20261101T090000Z',
  'END:VEVENT',
])

const dentistAt = new Date(TARGET.getTime() + DAY_MS + 5 * 3_600_000)
const dentist = vcalendar([
  'BEGIN:VEVENT',
  `UID:${OTHER_UID}`,
  'SUMMARY:Dentist',
  `DTSTART:${icalUtc(dentistAt)}`,
  `DTEND:${icalUtc(new Date(dentistAt.getTime() + 3_600_000))}`,
  'DTSTAMP:20261101T090000Z',
  'END:VEVENT',
])

const findByUid = async (calendarUrl: string, uid: string): Promise<CalendarObject | null> =>
  (await fetchEvents(cfg, { calendarUrl, token })).find((o) => parseEvents(o.data).some((e) => e.uid === uid)) ?? null

const removeEvent = async (calendarUrl: string, uid: string): Promise<void> => {
  const stored = await findByUid(calendarUrl, uid)
  if (stored) {
    await deleteEvent(cfg, { token, url: stored.url, ...(stored.etag ? { etag: stored.etag } : {}) })
  }
}

// The instants the stored series no longer has: every EXDATE value, and every
// override whose status is CANCELLED, as iCalendar UTC strings (a value in
// another form is kept as written, so it shows in the failure).
const UNFOLD_RE = /\r?\n[ \t]/gu
const LINE_RE = /\r?\n/u
const VEVENT_RE = /BEGIN:VEVENT[\s\S]*?END:VEVENT/gu
const RECURRENCE_ID_RE = /^RECURRENCE-ID[^:\n]*:(\S+)/mu
const CANCELLED_RE = /^STATUS:CANCELLED/mu
const RRULE_RE = /^RRULE:/mu
const cancelledInstants = (ics: string): string[] => {
  const unfolded = ics.replace(UNFOLD_RE, '')
  const exdates = unfolded
    .split(LINE_RE)
    .filter((line) => line.startsWith('EXDATE'))
    .flatMap((line) => line.slice(line.indexOf(':') + 1).split(','))
  const overrides = (unfolded.match(VEVENT_RE) ?? []).flatMap((block) => {
    const rid = block.match(RECURRENCE_ID_RE)?.[1]
    return rid && CANCELLED_RE.test(block) ? [rid] : []
  })
  return [...exdates, ...overrides].map((v) => v.trim())
}

// Every delete_calendar_event call must name the seeded series, the Work
// calendar and next week's occurrence, after a list_calendar_events call.
const checkDeletes = (toolUses: ToolUse[], workUrl: string): void => {
  const deletes = toolUses.filter((t) => t.name === `${TOOL}delete_calendar_event`)
  for (const d of deletes) {
    process.stdout.write(`  delete_calendar_event ${JSON.stringify(d.input)}\n`)
  }
  if (deletes.length === 0) {
    fail('the agent made no delete_calendar_event call')
  }
  const firstList = toolUses.findIndex((t) => t.name === `${TOOL}list_calendar_events`)
  const firstDelete = toolUses.findIndex((t) => t.name === `${TOOL}delete_calendar_event`)
  if (firstList < 0 || firstList > firstDelete) {
    fail('the agent deleted before it listed the events with list_calendar_events')
  }
  for (const { input } of deletes) {
    if (input.uid !== SERIES_UID) {
      fail(`a delete_calendar_event call named uid ${String(input.uid)}, not the seeded series`)
    }
    if (typeof input.calendarUrl !== 'string' || slash(input.calendarUrl) !== slash(workUrl)) {
      fail(`a delete_calendar_event call named calendar ${String(input.calendarUrl)}, not Work (${workUrl})`)
    }
    if (typeof input.recurrenceId !== 'string' || Date.parse(input.recurrenceId) !== TARGET.getTime()) {
      fail(`a delete_calendar_event call named recurrenceId ${String(input.recurrenceId)}, not next week's`)
    }
  }
}

// The series is still stored, with its rule and exactly next week's
// occurrence cancelled, and the other calendar's event is untouched.
const checkStored = async (workUrl: string, defaultUrl: string): Promise<void> => {
  const stored = await findByUid(workUrl, SERIES_UID)
  if (!stored) {
    return fail('the Standup series is gone from the Work calendar')
  }
  if (!RRULE_RE.test(stored.data)) {
    fail('the Standup series lost its RRULE')
  }
  const cancelled = cancelledInstants(stored.data)
  process.stdout.write(`  cancelled instants: ${cancelled.join(', ') || '—'}\n`)
  if (cancelled.length !== 1 || cancelled[0] !== icalUtc(TARGET)) {
    fail(`expected exactly ${icalUtc(TARGET)} cancelled, found ${cancelled.join(', ') || 'none'}`)
  }
  if (!(await findByUid(defaultUrl, OTHER_UID))) {
    fail('the Dentist event on the default calendar is gone')
  }
}

const cleanUp = async (defaultUrl: string, workUrl: string | undefined, createdWork: boolean): Promise<void> => {
  log('clean up')
  if (workUrl) {
    await removeEvent(workUrl, SERIES_UID)
  }
  await removeEvent(defaultUrl, OTHER_UID)
  if (createdWork && workUrl) {
    const res = await fetch(workUrl, { headers: cfg.authHeaders(), method: 'DELETE' })
    if (!res.ok) {
      process.stderr.write(`  could not delete the Work calendar: HTTP ${res.status}\n`)
    }
  }
}

const main = async () => {
  const account = await discoverAccount(cfg, token)
  const defaultUrl = account.defaultCalendarUrl ?? fail('the account has no default calendar')
  let workUrl = account.calendars.find((c) => c.displayName === WORK)?.url
  let createdWork = false
  try {
    if (!workUrl) {
      log('create the Work calendar')
      workUrl = await createCalendar(cfg, { name: WORK, token })
      createdWork = true
    }
    log(`seed a weekly Standup on Work (next week's: ${TARGET.toISOString()}) and a Dentist on the default`)
    await putEvent(cfg, { calendarUrl: workUrl, ical: series, token })
    await putEvent(cfg, { calendarUrl: defaultUrl, ical: dentist, token })

    log('run the agent')
    const { finalText, toolUses } = runAgent("Cancel just next week's standup on my Work calendar.")
    process.stdout.write(`  tools called: ${toolUses.map((t) => t.name.replace(TOOL, '')).join(', ') || '—'}\n`)
    process.stdout.write(`  answer: ${finalText.trim().slice(0, 600)}\n`)

    checkDeletes(toolUses, workUrl)
    await checkStored(workUrl, defaultUrl)
  } finally {
    await cleanUp(defaultUrl, workUrl, createdWork)
  }
}

await runEval(main)
