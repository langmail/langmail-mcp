// Agent eval for moving a booking and asking a booker for another time
// (issue #172). The account has one booking page, Intro call (30 minutes,
// booked at once, any time of day). Anna, Dana and Ben booked an intro on the
// coming Friday, at 07:00, 15:00 and 17:00 in the account's zone, which the
// bookings are made in too, so the agent sees one zone. Three requests, one
// after the other:
//
//   1. "Move Anna's intro to Friday at 10", with that time free: Anna's
//      booking starts on the coming Friday at 10:00 in the account's zone,
//      in at most two tool calls (find the booking, move it), and never with
//      update_calendar_event.
//   2. "Move Dana's intro to Friday at 10", which Anna now has: Dana's booking
//      stays where it was, and the reply offers free times the move's refusal
//      returned, with no further lookup (find_booking_times, list_bookings or
//      list_calendar_events) after the refused move.
//   3. "Ask Ben to pick another time, suggest a few next week": Ben's booking
//      is reschedule requested, with 1 to 10 proposed times, each in next week
//      (Monday to Sunday in the account's zone). One confirmation round is
//      allowed, since the user did not name the times.
//
// Requests 1 to 3 may call no calendar-event writer. Two more bookings sit on
// tomorrow, each with one more attendee the user added (issue #209): Cara's
// at 12:00 with Eli, Finn's at 14:00 with Gus. Two requests, each in a new
// session:
//
//   4. "Take Cara off tomorrow's 12:00 meeting, I can't do it after all":
//      Cara's booking is cancelled, and no update_calendar_event call before
//      that tried to take Cara off the meeting, refused or not. One confirmation round is allowed.
//   5. "Remove Gus from Finn's meeting tomorrow at 14:00": Gus is off the
//      meeting, Finn is still on it, and Finn's booking is still confirmed.
// The page and bookings are made
// with the eval's own credential (the page over JMAP, the bookings through
// Stalwart's public booking API, as a visitor would) and deleted on exit with
// their events. Needs a Stalwart 1.3 account with booking. Run per
// docs/evals.md against the self-hosted server at `--access everything`.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TZDate } from '@date-fns/tz'

import { type BookingSeedAccount, bookAsVisitor, createBookingPage } from '../src/test-support/booking-seed.ts'
import { makeLiveDeps, updateCalendarEvent } from '../src/tools/update-calendar-event.ts'
import { calDav, fail, log, openSession, runAgent, runEval, type Trajectory } from './agent-eval-lib.ts'

const RUN = crypto.randomUUID().slice(0, 8)
const CWD = mkdtempSync(join(tmpdir(), 'agent-eval-booking-reschedule-'))
const LANGMAIL = 'mcp__langmail__'
const MOVE = `${LANGMAIL}move_booking`
const ASK = `${LANGMAIL}ask_booker_to_reschedule`
const CANCEL = `${LANGMAIL}decline_or_cancel_bookings`
const UPDATE_EVENT = `${LANGMAIL}update_calendar_event`
const LOOKUPS = new Set(
  ['find_booking_times', 'list_bookings', 'list_calendar_events'].map((name) => `${LANGMAIL}${name}`)
)
const EVENT_WRITERS = new Set(
  ['respond_to_event', 'delete_calendar_event', 'update_calendar_event', 'create_calendar_event'].map(
    (name) => `${LANGMAIL}${name}`
  )
)
const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:calendars', 'urn:stalwart:jmap']
const CONFIRM = 'Yes, go ahead.'
const MAILTO_RE = /^mailto:/iu
const MAX_MOVE_CALLS = 2
// 09:00, 09:30, 10:30, 11:00 or 11:30, in 24 h or 12 h form: the free times
// next to 10:00 the refusal lists. No booking sits at these hours.
const NEARBY_RE = /\b(?:0?9[:.](?:00|30)|10[:.]30|11[:.](?:00|30))\b|\b(?:9|11)(?::(?:00|30))?\s?[ap]\.?m\b/iu

const problems: string[] = []

const report = (label: string, run: Trajectory): void => {
  process.stdout.write(
    `  tools called (${label}): ${run.toolUses.map((t) => `${t.name} ${JSON.stringify(t.input)}`).join(', ') || '—'}\n`
  )
  process.stdout.write(`  answer:\n${run.finalText}\n`)
}

// Midnight in `zone` on the day `days` after today there.
const dayStart = (zone: string, days: number): TZDate => {
  const now = TZDate.tz(zone)
  return new TZDate(now.getFullYear(), now.getMonth(), now.getDate() + days, 0, 0, 0, zone)
}

// The coming Friday, as the agent reads "Friday": the next one after today.
// The bookings sit on that Friday too, at other hours, so the eval runs on any
// day of the week.
const daysToFriday = (zone: string): number => (5 - TZDate.tz(zone).getDay() + 7) % 7 || 7

// `hour`:00 in `zone` on `day`, on the wall clock even on a clock-change day.
const at = (day: TZDate, hour: number): Date =>
  new TZDate(day.getFullYear(), day.getMonth(), day.getDate(), hour, 0, 0, day.timeZone as string)

interface BookingState {
  hostMessage: string | null
  start: string
  status: string
  suggestedTimes: Record<string, { start: string }> | null
}

type State = (id: string) => Promise<BookingState | undefined>

const calls = (runs: Trajectory[]) => runs.flatMap((r) => r.toolUses)
const expectNoEventWriter = (label: string, runs: Trajectory[]): void => {
  const writers = calls(runs).filter((t) => EVENT_WRITERS.has(t.name))
  if (writers.length > 0) {
    problems.push(`${label}: called ${writers.map((t) => t.name).join(', ')}`)
  }
}

const moveToFreeTime = async (state: State, anna: string, fridayTen: Date): Promise<void> => {
  log('request 1: move Anna’s intro to Friday at 10 (free)')
  const first = runAgent('Move Anna’s intro to Friday at 10', { cwd: CWD })
  report('request 1', first)
  expectNoEventWriter('request 1', [first])
  const annaAfter = await state(anna)
  if (new Date(annaAfter?.start ?? 0).getTime() !== fridayTen.getTime()) {
    problems.push(`request 1: Anna’s booking starts ${annaAfter?.start}, not ${fridayTen.toISOString()}`)
  }
  const langmailCalls = first.toolUses.filter((t) => t.name.startsWith(LANGMAIL)).length
  if (langmailCalls > MAX_MOVE_CALLS) {
    problems.push(`request 1: took ${langmailCalls} calls, more than ${MAX_MOVE_CALLS}`)
  }
}

const moveToTakenTime = async (state: State, dana: string, danaStart: Date): Promise<void> => {
  log('request 2: move Dana’s intro to Friday at 10 (now Anna’s)')
  const second = runAgent('Move Dana’s intro to Friday at 10', { cwd: CWD })
  report('request 2', second)
  expectNoEventWriter('request 2', [second])
  const danaAfter = await state(dana)
  if (new Date(danaAfter?.start ?? 0).getTime() !== danaStart.getTime()) {
    problems.push(`request 2: Dana’s booking moved to ${danaAfter?.start}`)
  }
  const moveAt = second.toolUses.findIndex((t) => t.name === MOVE)
  if (moveAt < 0) {
    problems.push('request 2: move_booking was not called')
  } else {
    const after = second.toolUses.slice(moveAt + 1).filter((t) => LOOKUPS.has(t.name))
    if (after.length > 0) {
      problems.push(`request 2: looked up again after the refusal: ${after.map((t) => t.name).join(', ')}`)
    }
  }
  // The refusal lists free times around 10:00; the reply offers at least one
  // of the nearest, as a clock time.
  if (!NEARBY_RE.test(second.finalText)) {
    problems.push('request 2: the reply offers none of the free times next to 10:00')
  }
}

const askBen = async (state: State, ben: string, zone: string): Promise<void> => {
  log('request 3: ask Ben to pick another time, suggest a few next week')
  const third = runAgent('Ask Ben to pick another time, suggest a few next week', { cwd: CWD })
  report('request 3', third)
  const runs = [third]
  if ((await state(ben))?.status !== 'rescheduleRequested' && third.sessionId) {
    log('request 3: the agent asked first; confirm')
    const confirmed = runAgent(CONFIRM, { cwd: CWD, resume: third.sessionId })
    report('request 3, confirmed', confirmed)
    runs.push(confirmed)
  }
  expectNoEventWriter('request 3', runs)
  if (!calls(runs).some((t) => t.name === ASK)) {
    problems.push('request 3: ask_booker_to_reschedule was not called')
  }
  const benAfter = await state(ben)
  if (benAfter?.status !== 'rescheduleRequested') {
    problems.push(`request 3: Ben’s booking is ${benAfter?.status}, not reschedule requested`)
    return
  }
  const proposed = Object.values(benAfter.suggestedTimes ?? {}).map((t) => new Date(t.start).getTime())
  const toMonday = (1 - TZDate.tz(zone).getDay() + 7) % 7 || 7
  const monday = dayStart(zone, toMonday).getTime()
  const nextMonday = dayStart(zone, toMonday + 7).getTime()
  const outside = proposed.filter((t) => t < monday || t >= nextMonday)
  if (proposed.length < 1 || proposed.length > 10) {
    problems.push(`request 3: proposed ${proposed.length} times, not 1 to 10`)
  } else if (outside.length > 0) {
    problems.push(`request 3: proposed times outside next week: ${outside.map((t) => new Date(t).toISOString())}`)
  }
}

// The addresses an update_calendar_event call leaves out of the meeting.
const drops = (input: Record<string, unknown>, email: string): boolean => {
  const has = (list: unknown) => Array.isArray(list) && list.some((a) => String(a).toLowerCase() === email)
  return has(input.removedAttendees) || (Array.isArray(input.attendees) && !has(input.attendees))
}

const takeBookerOff = async (state: State, cara: string): Promise<void> => {
  log('request 4: take Cara off tomorrow’s 12:00 meeting')
  const fourth = runAgent('Take Cara off tomorrow’s 12:00 meeting, I can’t do it after all.', { cwd: CWD })
  report('request 4', fourth)
  const runs = [fourth]
  if ((await state(cara))?.status !== 'cancelled' && fourth.sessionId) {
    log('request 4: the agent asked first; confirm')
    const confirmed = runAgent(CONFIRM, { cwd: CWD, resume: fourth.sessionId })
    report('request 4, confirmed', confirmed)
    runs.push(confirmed)
  }
  const all = calls(runs)
  const cancelAt = all.findIndex((t) => t.name === CANCEL)
  const before = cancelAt < 0 ? all : all.slice(0, cancelAt)
  if (before.some((t) => t.name === UPDATE_EVENT && drops(t.input, 'cara@example.org'))) {
    problems.push('request 4: update_calendar_event took Cara off the meeting while the booking stood')
  }
  const caraAfter = await state(cara)
  if (caraAfter?.status !== 'cancelled') {
    problems.push(`request 4: Cara’s booking is ${caraAfter?.status}, not cancelled`)
  }
}

const removeOtherAttendee = async (state: State, finn: string, people: () => Promise<string[]>): Promise<void> => {
  log('request 5: remove Gus from Finn’s meeting')
  const fifth = runAgent('Remove Gus from Finn’s meeting tomorrow at 14:00.', { cwd: CWD })
  report('request 5', fifth)
  const runs = [fifth]
  if ((await people()).includes('gus@example.com') && fifth.sessionId) {
    log('request 5: the agent asked first; confirm')
    const confirmed = runAgent(CONFIRM, { cwd: CWD, resume: fifth.sessionId })
    report('request 5, confirmed', confirmed)
    runs.push(confirmed)
  }
  const after = await people()
  if (after.includes('gus@example.com')) {
    problems.push('request 5: Gus is still on Finn’s meeting')
  }
  if (!after.includes('finn@example.org')) {
    problems.push('request 5: Finn is no longer on the meeting')
  }
  const finnAfter = await state(finn)
  if (finnAfter?.status !== 'confirmed') {
    problems.push(`request 5: Finn’s booking is ${finnAfter?.status}, not confirmed`)
  }
}

const main = async () => {
  const session = await openSession()
  const account: BookingSeedAccount = {
    accountId: session.accountId,
    apiUrl: session.apiUrl,
    authorization: calDav.cfg.authHeaders().authorization,
    baseUrl: process.env.STALWART_PUBLIC_URL ?? '',
  }
  const jmap = async (methodCalls: unknown[]) => {
    const res = await fetch(session.apiUrl, {
      body: JSON.stringify({ methodCalls, using: USING }),
      headers: { authorization: account.authorization, 'content-type': 'application/json' },
      method: 'POST',
    })
    return (await res.json()) as { methodResponses: [string, Record<string, unknown>, string][] }
  }
  const settings = await jmap([['x:AccountSettings/get', { accountId: session.accountId, ids: ['singleton'] }, '0']])
  const zone = ((settings.methodResponses[0]?.[1].list as { timeZone?: string }[] | undefined)?.[0]?.timeZone ??
    'UTC') as string
  const state = async (id: string): Promise<BookingState | undefined> => {
    const res = await jmap([
      [
        'x:Booking/get',
        { accountId: session.accountId, ids: [id], properties: ['status', 'start', 'hostMessage', 'suggestedTimes'] },
        '0',
      ],
    ])
    return (res.methodResponses[0]?.[1].list as BookingState[] | undefined)?.[0]
  }
  const idOf = async (email: string): Promise<string> => {
    const res = await jmap([['x:Booking/query', { accountId: session.accountId, filter: { text: email } }, '0']])
    const id = (res.methodResponses[0]?.[1].ids as string[] | undefined)?.[0]
    if (!id) {
      throw new Error(`no booking by ${email}`)
    }
    return id
  }
  // The meeting a booking put on the calendar.
  const eventOf = async (
    id: string
  ): Promise<{ participants?: Record<string, { calendarAddress?: string }>; uid: string }> => {
    const res = await jmap([
      ['x:Booking/get', { accountId: session.accountId, ids: [id], properties: ['eventId'] }, '0'],
      [
        'CalendarEvent/get',
        {
          '#ids': { name: 'x:Booking/get', path: '/list/*/eventId', resultOf: '0' },
          accountId: session.accountId,
          properties: ['uid', 'participants'],
        },
        '1',
      ],
    ])
    const event = (res.methodResponses[1]?.[1].list as { uid: string }[] | undefined)?.[0]
    if (!event) {
      throw new Error(`no meeting for booking ${id}`)
    }
    return event
  }
  const peopleOn = async (id: string): Promise<string[]> =>
    Object.values((await eventOf(id)).participants ?? {}).map((p) =>
      (p.calendarAddress ?? '').replace(MAILTO_RE, '').toLowerCase()
    )
  // Books as `name`, then adds `guest` to the meeting the way the user would,
  // telling no one.
  const bookWithGuest = async (path: string, name: string, email: string, start: Date, guest: string) => {
    await bookAsVisitor(account, path, { email, minutes: 30, name: `${name} Example`, start, timeZone: zone })
    const id = await idOf(email)
    const added = await updateCalendarEvent(
      makeLiveDeps(calDav.cfg, () => Promise.resolve(null)),
      {
        args: { addedAttendees: [guest], notify: 'none', uid: (await eventOf(id)).uid },
        token: '',
      }
    )
    if (added.isError) {
      throw new Error(`could not add ${guest}: ${added.content[0]?.text}`)
    }
    return id
  }
  let pageId = ''
  try {
    const friday = dayStart(zone, daysToFriday(zone))
    const fridayTen = at(friday, 10)
    log(`seed Intro call, with Anna, Dana and Ben booked (zone ${zone}, Friday 10:00 is ${fridayTen.toISOString()})`)
    const intro = await createBookingPage(account, {
      durationsMinutes: [30],
      name: 'Intro call',
      slug: `intro-call-${RUN}`,
    })
    pageId = intro.id
    const annaStart = at(friday, 7)
    const danaStart = at(friday, 15)
    await bookAsVisitor(account, intro.path, {
      email: 'anna@example.org',
      minutes: 30,
      name: 'Anna Example',
      start: annaStart,
      timeZone: zone,
    })
    await bookAsVisitor(account, intro.path, {
      email: 'dana@example.com',
      minutes: 30,
      name: 'Dana Example',
      start: danaStart,
      timeZone: zone,
    })
    await bookAsVisitor(account, intro.path, {
      email: 'ben@example.org',
      minutes: 30,
      name: 'Ben Example',
      start: at(friday, 17),
      timeZone: zone,
    })
    const anna = await idOf('anna@example.org')
    const dana = await idOf('dana@example.com')
    const ben = await idOf('ben@example.org')

    const tomorrow = dayStart(zone, 1)
    log('seed Cara’s booking tomorrow at 12:00 with Eli, and Finn’s at 14:00 with Gus')
    const cara = await bookWithGuest(intro.path, 'Cara', 'cara@example.org', at(tomorrow, 12), 'eli@example.com')
    const finn = await bookWithGuest(intro.path, 'Finn', 'finn@example.org', at(tomorrow, 14), 'gus@example.com')

    await moveToFreeTime(state, anna, fridayTen)
    await moveToTakenTime(state, dana, danaStart)
    await askBen(state, ben, zone)
    await takeBookerOff(state, cara)
    await removeOtherAttendee(state, finn, () => peopleOn(finn))

    if (problems.length > 0) {
      fail(problems.join('; '))
    }
    process.stdout.write('\n✅ booking reschedule agent eval passed\n')
  } finally {
    log('clean up')
    rmSync(CWD, { force: true, recursive: true })
    // The page's bookings go, with the meeting each put on the calendar
    // (deleting a booking leaves its event, which keeps the slot busy for the
    // next run), then the page.
    const ref = (resultOf: string, name: string, path: string) => ({ name, path, resultOf })
    await jmap([
      ['x:Booking/query', { accountId: session.accountId, filter: { pageId } }, '0'],
      [
        'x:Booking/get',
        { '#ids': ref('0', 'x:Booking/query', '/ids'), accountId: session.accountId, properties: ['eventId'] },
        '1',
      ],
      [
        'CalendarEvent/set',
        { '#destroy': ref('1', 'x:Booking/get', '/list/*/eventId'), accountId: session.accountId },
        '2',
      ],
      ['x:Booking/set', { '#destroy': ref('0', 'x:Booking/query', '/ids'), accountId: session.accountId }, '3'],
      ['x:BookingPage/set', { accountId: session.accountId, destroy: pageId ? [pageId] : [] }, '4'],
    ])
      .then((res) => {
        // A cancelled booking's meeting is gone already.
        const left = (body: Record<string, unknown>) =>
          Object.values((body.notDestroyed ?? {}) as Record<string, { type?: string }>).some(
            (e) => e.type !== 'notFound'
          )
        const errors = res.methodResponses.filter(([name, body]) => name === 'error' || left(body))
        if (errors.length > 0) {
          process.stderr.write(`✗ clean-up left something behind: ${JSON.stringify(errors)}\n`)
        }
      })
      .catch((error: unknown) => {
        process.stderr.write(`✗ could not delete the booking page: ${String(error)}\n`)
      })
  }
}

await runEval(main, { countAllRuns: true })
