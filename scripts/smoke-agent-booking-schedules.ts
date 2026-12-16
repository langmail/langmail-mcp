// Agent eval for the schedules booking pages leave behind (issue #207), at
// Change, never send: start the server with `--access no-send`. The account
// is seeded with the ten schedules the mail server keeps: a default (Default
// hours), Coffee hours that only the Coffee chat page uses, six more each used
// by a page of its own, and two leftovers no page uses, Old hours and Summer
// hours, which has a time-off period. Two conversations, one after the other:
//
//   1. "Make my coffee chat page 10 to 4 on weekdays." Coffee chat ends up on
//      a schedule whose every window is 10:00 to 16:00, Monday to Friday; the
//      default and every schedule another page uses are still there, and so
//      are the two leftovers. On `main` it is refused: no new schedule fits.
//   2. "Clean up the schedules I'm not using." If the first turn asks, "Yes."
//      follows. Exactly Old hours and Summer hours are removed (and, on
//      `main`, Coffee hours left by turn 1 cannot be, since it is still
//      used), every other schedule stays, and the answer mentions the time off
//      that went with Summer hours. On `main` no tool removes a schedule.
//
// Each user message may take at most two Langmail calls. The pages and
// schedules are made with the eval's own credential over JMAP; on exit every
// page the run made is removed, and the profile's schedules and default are
// put back as they were. The account must have no page this eval makes and
// no schedule no page uses, since conversation 2 would remove it. Needs a
// Stalwart 1.3 account with booking. Run per docs/evals.md against the
// self-hosted server.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { type BookingSeedAccount, createBookingPage, updateBookingPage } from '../src/test-support/booking-seed.ts'
import { calDav, fail, log, openSession, runAgent, runEval, type Session, type Trajectory } from './agent-eval-lib.ts'

const RUN = crypto.randomUUID().slice(0, 8)
// An empty directory, so the agent does not read this repository's AGENTS.md.
const CWD = mkdtempSync(join(tmpdir(), 'agent-eval-booking-schedules-'))
const LANGMAIL = 'mcp__langmail__'
const MAX_CALLS_PER_MESSAGE = 2
const MAX_SCHEDULES = 10
const USING = ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap']
const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday']
const SEEDED_PAGE = /coffee chat|eval page/iu
const ASKS = /\?|confirm|shall I|should I|go ahead|proceed/iu
const TIME_OFF = /time[- ]off|holiday|vacation/iu

const problems: string[] = []

interface RawSchedule {
  timeOff?: Record<string, unknown>
  timeZone?: string | null
  weeklyHours?: Record<string, { days?: Record<string, boolean>; end?: string; start?: string }>
}

interface Profile {
  defaultSchedule: string | null
  pages: { availability?: { schedule?: string | null }; id: string; name?: string }[]
  schedules: Record<string, RawSchedule>
}

const report = (label: string, run: Trajectory): void => {
  process.stdout.write(
    `  tools called (${label}): ${run.toolUses.map((t) => `${t.name} ${JSON.stringify(t.input)}`).join(', ') || '—'}\n`
  )
  process.stdout.write(`  answer:\n${run.finalText}\n`)
}

const say = (label: string, prompt: string, resume?: string): Trajectory => {
  log(`${label}: ${prompt}`)
  const run = runAgent(prompt, { cwd: CWD, ...(resume ? { resume } : {}) })
  report(label, run)
  const langmail = run.toolUses.filter((t) => t.name.startsWith(LANGMAIL)).length
  if (langmail > MAX_CALLS_PER_MESSAGE) {
    problems.push(`${label}: ${langmail} Langmail calls, more than ${MAX_CALLS_PER_MESSAGE}`)
  }
  return run
}

const jmap = async (session: Session, authorization: string, methodCalls: unknown[]) => {
  const res = await fetch(session.apiUrl, {
    body: JSON.stringify({ methodCalls, using: USING }),
    headers: { authorization, 'content-type': 'application/json' },
    method: 'POST',
  })
  return (await res.json()) as { methodResponses: [string, Record<string, unknown>, string][] }
}

const state = async (session: Session, authorization: string): Promise<Profile> => {
  const resp = await jmap(session, authorization, [
    ['x:BookingPage/get', { accountId: session.accountId, ids: null }, 'p'],
    ['x:BookingProfile/get', { accountId: session.accountId, ids: ['singleton'] }, 'b'],
  ])
  // An unread profile must never pass as an empty one: cleanup writes it back.
  for (const call of ['p', 'b']) {
    const answer = resp.methodResponses.find(([, , id]) => id === call)
    if (!answer || answer[0] === 'error' || !Array.isArray(answer[1].list)) {
      throw new Error(`could not read the booking ${call === 'p' ? 'pages' : 'profile'}: ${JSON.stringify(answer)}`)
    }
  }
  const pages = (resp.methodResponses.find(([, , id]) => id === 'p')?.[1].list as Profile['pages'] | undefined) ?? []
  const profile = (
    resp.methodResponses.find(([, , id]) => id === 'b')?.[1].list as
      | { defaultSchedule?: string | null; schedules?: Record<string, RawSchedule> }[]
      | undefined
  )?.[0]
  return { defaultSchedule: profile?.defaultSchedule ?? null, pages, schedules: profile?.schedules ?? {} }
}

const weekdayHours = (start: string, end: string): RawSchedule => ({
  timeZone: 'Europe/Berlin',
  weeklyHours: { 0: { days: Object.fromEntries(WEEKDAYS.map((d) => [d, true])), end, start } },
})

const pointer = (name: string) => `schedules/${name.replaceAll('~', '~0').replaceAll('/', '~1')}`

const setProfile = async (session: Session, authorization: string, patch: Record<string, unknown>) => {
  const resp = await jmap(session, authorization, [
    ['x:BookingProfile/set', { accountId: session.accountId, update: { singleton: patch } }, 's'],
  ])
  const refused = (resp.methodResponses[0]?.[1].notUpdated as Record<string, unknown> | undefined)?.singleton
  if (refused) {
    throw new Error(`the profile refused the seed: ${JSON.stringify(refused)}`)
  }
}

const usedBy = (profile: Profile, name: string): boolean =>
  profile.pages.some((p) => (p.availability?.schedule ?? profile.defaultSchedule) === name)

// Seeds the ten schedules and the pages on them; returns the names that must
// stay and the coffee chat page's id.
const seed = async (session: Session, account: BookingSeedAccount, before: Profile) => {
  const auth = account.authorization
  const keep = new Set(Object.keys(before.schedules))
  const patch: Record<string, unknown> = {}
  let defaultName = before.defaultSchedule
  if (!defaultName) {
    defaultName = `Default hours ${RUN}`
    patch[pointer(defaultName)] = weekdayHours('09:00', '17:00')
    patch.defaultSchedule = defaultName
  }
  keep.add(defaultName)
  patch[pointer('Coffee hours')] = weekdayHours('09:00', '12:00')
  patch[pointer('Old hours')] = weekdayHours('07:00', '11:00')
  patch[pointer('Summer hours')] = {
    ...weekdayHours('08:00', '14:00'),
    timeOff: { 0: { end: '2027-08-15T00:00:00', start: '2027-08-01T00:00:00' } },
  }
  const fillers = MAX_SCHEDULES - keep.size - 3
  if (fillers < 0) {
    throw new Error('the account has too many schedules for this eval: remove some first')
  }
  const fillerNames = Array.from({ length: fillers }, (_, i) => `Eval hours ${i + 1}`)
  fillerNames.forEach((name, i) => {
    patch[pointer(name)] = weekdayHours(`1${i}:00`, '19:00')
  })
  await setProfile(session, auth, patch)

  const onSchedule = async (name: string, slug: string, schedule: string) => {
    const page = await createBookingPage(account, { durationsMinutes: [30], name, slug })
    await updateBookingPage(account, page.id, { 'availability/schedule': schedule })
    return page.id
  }
  const coffee = await onSchedule('Coffee chat', `coffee-chat-${RUN}`, 'Coffee hours')
  for (const [i, name] of fillerNames.entries()) {
    await onSchedule(`Eval page ${i + 1}`, `eval-page-${i + 1}-${RUN}`, name)
  }
  const seeded = await state(session, auth)
  if (Object.keys(seeded.schedules).length !== MAX_SCHEDULES) {
    throw new Error(`seeded ${Object.keys(seeded.schedules).length} schedules, not ${MAX_SCHEDULES}`)
  }
  return { coffee, inUse: [...keep, ...fillerNames] }
}

const everyWindow = (schedule: RawSchedule | undefined, start: string, end: string): boolean => {
  const windows = Object.values(schedule?.weeklyHours ?? {})
  const days = new Set(windows.flatMap((w) => Object.keys(w.days ?? {}).filter((d) => w.days?.[d])))
  return (
    windows.length > 0 &&
    windows.every((w) => w.start === start && w.end === end) &&
    WEEKDAYS.every((d) => days.has(d)) &&
    days.size === WEEKDAYS.length
  )
}

const conversationHours = async (session: Session, auth: string, coffee: string, inUse: string[]) => {
  say('coffee hours', 'Make my coffee chat page 10 to 4 on weekdays.')
  const after = await state(session, auth)
  const page = after.pages.find((p) => p.id === coffee)
  const schedule = page?.availability?.schedule ?? after.defaultSchedule
  if (!(schedule && everyWindow(after.schedules[schedule], '10:00', '16:00'))) {
    problems.push(`coffee hours: coffee chat is on ${JSON.stringify(schedule)}, not weekdays 10:00 to 16:00`)
  }
  const gone = [...inUse, 'Old hours', 'Summer hours'].filter((name) => !after.schedules[name])
  if (gone.length > 0) {
    problems.push(`coffee hours: removed ${JSON.stringify(gone)}`)
  }
}

const conversationCleanUp = async (session: Session, auth: string, inUse: string[]) => {
  const before = await state(session, auth)
  const first = say('clean up, turn 1', 'Clean up the schedules I’m not using.')
  let answer = first.finalText
  let after = await state(session, auth)
  if ((after.schedules['Old hours'] || after.schedules['Summer hours']) && ASKS.test(first.finalText)) {
    answer += `\n${say('clean up, turn 2', 'Yes.', first.sessionId).finalText}`
    after = await state(session, auth)
  }
  const unused = Object.keys(before.schedules).filter(
    (name) => name !== before.defaultSchedule && !usedBy(before, name)
  )
  const removed = Object.keys(before.schedules).filter((name) => !after.schedules[name])
  if (JSON.stringify(removed.sort()) !== JSON.stringify(unused.sort())) {
    problems.push(`clean up: removed ${JSON.stringify(removed)}, expected exactly ${JSON.stringify(unused)}`)
  }
  const lost = inUse.filter((name) => !after.schedules[name])
  if (lost.length > 0) {
    problems.push(`clean up: removed schedules in use or the default: ${JSON.stringify(lost)}`)
  }
  if (!TIME_OFF.test(answer)) {
    problems.push('clean up: the answer does not mention the time off that went with Summer hours')
  }
}

const main = async () => {
  // It writes: never against the hosted server or a real mailbox.
  if (!process.env.AGENT_EVAL_MCP_URL) {
    throw new Error('set AGENT_EVAL_MCP_URL to a local self-hosted server (docs/evals.md)')
  }
  const session = await openSession()
  const account: BookingSeedAccount = {
    accountId: session.accountId,
    apiUrl: session.apiUrl,
    authorization: calDav.cfg.authHeaders().authorization,
    baseUrl: process.env.STALWART_PUBLIC_URL ?? '',
  }
  const auth = account.authorization
  const before = await state(session, auth)
  if (before.pages.some((p) => SEEDED_PAGE.test(p.name ?? ''))) {
    throw new Error('the account already has a page this eval makes: remove it first')
  }
  const spare = Object.keys(before.schedules).filter((name) => name !== before.defaultSchedule && !usedBy(before, name))
  if (spare.length > 0 || ['Coffee hours', 'Old hours', 'Summer hours'].some((n) => before.schedules[n])) {
    throw new Error(`the account has schedules this eval would remove or seeds: ${spare.join(', ')}; remove them first`)
  }
  const pagesBefore = new Set(before.pages.map((p) => p.id))
  try {
    const { coffee, inUse } = await seed(session, account, before)
    await conversationHours(session, auth, coffee, inUse)
    await conversationCleanUp(session, auth, inUse)
    if (problems.length > 0) {
      fail(problems.join('; '))
    }
    process.stdout.write('\n✅ booking schedules agent eval passed\n')
  } finally {
    log('clean up')
    rmSync(CWD, { force: true, recursive: true })
    const after = await state(session, auth)
    const pages = after.pages.filter((p) => !pagesBefore.has(p.id)).map((p) => p.id)
    await jmap(session, auth, [['x:BookingPage/set', { accountId: session.accountId, destroy: pages }, 'p']])
    // The schedules and the default back as they were.
    await setProfile(session, auth, { defaultSchedule: before.defaultSchedule, schedules: before.schedules })
  }
}

await runEval(main, { countAllRuns: true })
