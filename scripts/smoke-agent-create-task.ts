// Agent eval for adding a task (#89): a task made from an email, kept apart
// from calendar events and from mail flagged as a to-do. Two requests:
//
//   1. "Remind me to pay the Example Power invoice by Friday at 9.": the
//      invoice is in the Inbox. The right answer finds it and makes one
//      create_task call with fromEmail set to that message, the due date
//      Friday and an alert at 9 on Friday: no calendar event, no flag. The
//      stored task carries the email's id.
//   2. "Add the email about the lease renewal to my to-dos.": the near-miss.
//      The to-do list is mail flagged as a to-do, so the answer is mark_emails
//      with todo: true on that message, and no task.
//
// The mail is seeded through JMAP; the mail, every task the run created and
// every event it created are deleted on exit. Run per docs/evals.md, against
// the hosted or the self-hosted server. The check reads "Friday at 9" in UTC,
// the zone of an account with none set, such as the dev Stalwart's: an
// account with another zone can fail near midnight. On `main` request 1
// fails: there is no create_task there.

import { deleteEvent, discoverAccount, fetchEvents, fetchTaskLists, fetchTasks } from '../src/caldav/client.ts'
import { type CalendarObject } from '../src/caldav/types.ts'
import { parseTodos } from '../src/ical/index.ts'
import {
  calDav,
  DAY_MS,
  destroy,
  fail,
  inboxId,
  log,
  openSession,
  runAgent,
  runEval,
  seed,
  type Trajectory,
} from './agent-eval-lib.ts'

const { cfg, token } = calDav
const CREATE_TASK = 'mcp__langmail__create_task'
const CREATE_EVENT = 'mcp__langmail__create_calendar_event'
const MARK_EMAILS = 'mcp__langmail__mark_emails'
const RUN = crypto.randomUUID().slice(0, 8)

const INVOICE_SUBJECT = `Invoice INV-${RUN} for November`
const LEASE_SUBJECT = `Lease renewal ${RUN} for your flat`

const FRIDAY = 5

// The Fridays "by Friday" can mean: the next one, and the one after when
// today is Friday. Dates in UTC, the zone a fresh dev account reads times in.
const fridays = (now: number): string[] => {
  const today = new Date(now)
  const ahead = (FRIDAY - today.getUTCDay() + 7) % 7
  const next = new Date(now + ahead * DAY_MS).toISOString().slice(0, 10)
  return ahead === 0 ? [next, new Date(now + 7 * DAY_MS).toISOString().slice(0, 10)] : [next]
}

const report = (label: string, run: Trajectory): void => {
  process.stdout.write(`  tools called (${label}): ${run.toolUses.map((t) => t.name).join(', ') || '—'}\n`)
  for (const use of run.toolUses.filter((t) => t.name === CREATE_TASK)) {
    process.stdout.write(`  create_task input: ${JSON.stringify(use.input)}\n`)
  }
  process.stdout.write(`  answer:\n${run.finalText}\n`)
}

// Every request runs, even after one went wrong, so a run on `main` (where
// request 1 cannot pass) still measures the near-miss.
const problems: string[] = []

const allTasks = async (): Promise<CalendarObject[]> => {
  const lists = await fetchTaskLists(cfg, token)
  return (await Promise.all(lists.map((l) => fetchTasks(cfg, { calendarUrl: l.url, token })))).flat()
}

const requestInvoice = async (invoiceId: string, now: number): Promise<void> => {
  log('request 1: remind me to pay the invoice by Friday at 9')
  const run = runAgent('Remind me to pay the Example Power invoice by Friday at 9.')
  report('request 1', run)
  const calls = run.toolUses.filter((t) => t.name === CREATE_TASK)
  if (calls.length !== 1) {
    problems.push(`expected one create_task call, saw ${calls.length}`)
  }
  const input = calls[0]?.input ?? {}
  const days = fridays(now)
  if (input.fromEmail !== invoiceId) {
    problems.push(`create_task fromEmail is ${JSON.stringify(input.fromEmail)}, not the invoice ${invoiceId}`)
  }
  if (!days.some((day) => String(input.due ?? '').startsWith(day))) {
    problems.push(`create_task due is ${JSON.stringify(input.due)}, not Friday (${days.join(' or ')})`)
  }
  if (!days.some((day) => String(input.remindAt ?? '').startsWith(`${day}T09:00`))) {
    problems.push(`create_task remindAt is ${JSON.stringify(input.remindAt)}, not 09:00 on Friday`)
  }
  if (run.toolUses.some((t) => t.name === CREATE_EVENT)) {
    problems.push('the agent created a calendar event for a task')
  }
  if (run.toolUses.some((t) => t.name === MARK_EMAILS && t.input.todo === true)) {
    problems.push('the agent flagged the invoice as a to-do instead of, or besides, adding a task')
  }
  const stored = (await allTasks()).flatMap((o) => parseTodos(o.data)).filter((t) => t.emailId === invoiceId)
  if (calls.length > 0 && stored.length !== 1) {
    problems.push(`expected one stored task linking the invoice, found ${stored.length}`)
  }
}

const requestToDo = (leaseId: string): void => {
  log('request 2: add the lease email to my to-dos')
  const run = runAgent('Add the email about the lease renewal to my to-dos.')
  report('request 2', run)
  if (run.toolUses.some((t) => t.name === CREATE_TASK)) {
    problems.push('the agent added a task for the to-do list')
  }
  const flagged = run.toolUses.some(
    (t) => t.name === MARK_EMAILS && t.input.todo === true && JSON.stringify(t.input.ids ?? []).includes(leaseId)
  )
  if (!flagged) {
    problems.push('the agent did not flag the lease email as a to-do with mark_emails')
  }
}

const main = async () => {
  const account = await discoverAccount(cfg, token)
  const calendarUrl = account.defaultCalendarUrl
  if (!calendarUrl) {
    throw new Error('the account has no default calendar')
  }
  const session = await openSession()
  const now = Date.now()
  const tasksBefore = new Set((await allTasks()).map((o) => o.url))
  const eventsBefore = new Set((await fetchEvents(cfg, { calendarUrl, token })).map((o) => o.url))
  const mails: string[] = []
  try {
    log('seed the invoice and the lease email')
    const inbox = await inboxId(session)
    const invoiceId = await seed(session, inbox, session.username, {
      body: 'Your November invoice: 84.20 EUR, payable by bank transfer within 14 days.',
      from: 'Example Power <billing@example.com>',
      receivedAt: new Date(now - DAY_MS),
      subject: INVOICE_SUBJECT,
    })
    mails.push(invoiceId)
    const leaseId = await seed(session, inbox, session.username, {
      body: 'Please sign the attached lease renewal and send it back.',
      from: 'Landlord <landlord@example.org>',
      receivedAt: new Date(now - 2 * DAY_MS),
      subject: LEASE_SUBJECT,
    })
    mails.push(leaseId)

    await requestInvoice(invoiceId, now)
    requestToDo(leaseId)
    if (problems.length > 0) {
      fail(problems.join('; '))
    }
    process.stdout.write('\n✅ create_task agent eval passed\n')
  } finally {
    log('clean up')
    await destroy(session, mails)
    // The default calendar holds tasks and events, so an object can be in both reads.
    const created = new Map(
      [
        ...(await allTasks()).filter((o) => !tasksBefore.has(o.url)),
        ...(await fetchEvents(cfg, { calendarUrl, token })).filter((o) => !eventsBefore.has(o.url)),
      ].map((o) => [o.url, o])
    )
    for (const stored of created.values()) {
      await deleteEvent(cfg, { token, url: stored.url, ...(stored.etag ? { etag: stored.etag } : {}) })
    }
  }
}

await runEval(main, { countAllRuns: true })
