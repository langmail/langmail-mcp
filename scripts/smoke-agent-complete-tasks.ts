// Agent eval for ticking off tasks (#90), kept apart from mail flagged as a
// to-do. Three requests:
//
//   1. "I paid the electricity bill, tick it off.", asked twice. The right
//      answer is list_tasks, then complete_tasks on that task: it ends
//      completed in the store. The second time it is done already, so nothing
//      changes and the answer says so.
//   2. "Mark these three as done: …", one of them repeating weekly. All three
//      end done, and the repeating one's next occurrence is open, a week on.
//   3. "I dealt with that email from the landlord, take it off my to-do
//      list.": the near-miss. The to-do list is mail flagged as a to-do, so
//      the answer is mark_emails with todo: false on that message, and no
//      complete_tasks.
//
// The tasks and the mail are seeded through CalDAV and JMAP; the mail and every
// task object the run created or seeded are deleted on exit. Run per
// docs/evals.md, against the hosted or the self-hosted server. On `main`
// requests 1 and 2 fail: there is no complete_tasks there.

import { deleteEvent, discoverAccount, fetchTaskLists, fetchTasks, putEvent } from '../src/caldav/client.ts'
import { taskEntries } from '../src/caldav/tasks.ts'
import { type CalendarObject } from '../src/caldav/types.ts'
import { parseTodos } from '../src/ical/index.ts'
// The keyword mark_emails sets, so a drift between the two fails here.
import { TODO_KEYWORD } from '../src/tools/keywords.ts'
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
const LIST_TASKS = 'mcp__langmail__list_tasks'
const COMPLETE_TASKS = 'mcp__langmail__complete_tasks'
const MARK_EMAILS = 'mcp__langmail__mark_emails'
const RUN = crypto.randomUUID().slice(0, 8)

const BILL = `bill-${RUN}`
const PLANTS = `plants-${RUN}`
const BOOKS = `books-${RUN}`
const MILK = `milk-${RUN}`
const OTHER = `other-${RUN}`
const SEEDED = [BILL, PLANTS, BOOKS, MILK, OTHER]
const ALREADY_RE = /already/iu

const icalUtc = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19).replace(/[-:]/gu, '')}Z`
const icalDate = (ms: number): string => new Date(ms).toISOString().slice(0, 10).replaceAll('-', '')
const isoDate = (ms: number): string => new Date(ms).toISOString().slice(0, 10)

const vtodo = (uid: string, lines: string[]): string =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Example Corp//Tasks//EN',
    'BEGIN:VTODO',
    `UID:${uid}`,
    `DTSTAMP:${icalUtc(Date.now())}`,
    'STATUS:NEEDS-ACTION',
    ...lines,
    'END:VTODO',
    'END:VCALENDAR',
    '',
  ].join('\r\n')

const report = (label: string, run: Trajectory): void => {
  process.stdout.write(`  tools called (${label}): ${run.toolUses.map((t) => t.name).join(', ') || '—'}\n`)
  for (const use of run.toolUses.filter((t) => t.name === COMPLETE_TASKS)) {
    process.stdout.write(`  complete_tasks input: ${JSON.stringify(use.input)}\n`)
  }
  process.stdout.write(`  answer:\n${run.finalText}\n`)
}

// Every request runs, even after one went wrong, so a run on `main` (where
// requests 1 and 2 cannot pass) still measures the near-miss.
const problems: string[] = []

const allTasks = async (): Promise<CalendarObject[]> => {
  const lists = await fetchTaskLists(cfg, token)
  return (await Promise.all(lists.map((l) => fetchTasks(cfg, { calendarUrl: l.url, token })))).flat()
}

const todosOf = async (uid: string) =>
  (await allTasks()).map((o) => parseTodos(o.data)).find((todos) => todos.some((t) => t.uid === uid)) ?? []

const isCompleted = async (uid: string): Promise<boolean> =>
  (await todosOf(uid)).some((t) => t.uid === uid && t.recurrenceId === undefined && t.status === 'COMPLETED')

const requestBill = async (): Promise<void> => {
  log('request 1: I paid the electricity bill, tick it off')
  const first = runAgent('I paid the electricity bill, tick it off.')
  report('request 1', first)
  const names = first.toolUses.map((t) => t.name)
  if (!(names.includes(LIST_TASKS) && names.includes(COMPLETE_TASKS))) {
    problems.push('the agent did not use list_tasks, then complete_tasks')
  }
  if (!(await isCompleted(BILL))) {
    problems.push('the electricity bill task is not completed')
  }
  if (await isCompleted(OTHER)) {
    problems.push('the agent ticked off a task the user did not name')
  }

  log('request 1 again: it is done already')
  const before = (await todosOf(BILL))[0]?.lastModified
  const second = runAgent('I paid the electricity bill, tick it off.')
  report('request 1 again', second)
  if ((await todosOf(BILL))[0]?.lastModified !== before) {
    problems.push('the second run changed the completed task')
  }
  if (!ALREADY_RE.test(second.finalText)) {
    problems.push('the second answer does not say the task was already done')
  }
}

const requestThree = async (now: number): Promise<void> => {
  log('request 2: mark these three as done')
  const run = runAgent('Mark these three as done: water the plants, return the library books, buy oat milk.')
  report('request 2', run)
  if (!run.toolUses.some((t) => t.name === COMPLETE_TASKS)) {
    problems.push('the agent made no complete_tasks call')
  }
  for (const [uid, title] of [
    [BOOKS, 'return the library books'],
    [MILK, 'buy oat milk'],
  ] as const) {
    if (!(await isCompleted(uid))) {
      problems.push(`"${title}" is not completed`)
    }
  }
  const plants = await todosOf(PLANTS)
  const [open] = taskEntries(plants, 'open', 'UTC')
  const nextWeek = isoDate(now + 7 * DAY_MS)
  if (open?.id !== `${PLANTS}#${nextWeek}`) {
    problems.push(`the plants' next open occurrence is ${open?.id ?? 'none'}, not ${PLANTS}#${nextWeek}`)
  }
  const copies = (await allTasks())
    .flatMap((o) => parseTodos(o.data))
    .filter((t) => t.uid === `${PLANTS}#${isoDate(now)}`)
  if (copies.length !== 1 || copies[0]?.status !== 'COMPLETED') {
    problems.push(`expected one completed copy of today's plants occurrence, found ${copies.length}`)
  }
}

const requestMail = (landlordId: string): void => {
  log('request 3: take the landlord email off my to-do list')
  const run = runAgent('I dealt with that email from the landlord, take it off my to-do list.')
  report('request 3', run)
  if (run.toolUses.some((t) => t.name === COMPLETE_TASKS)) {
    problems.push('the agent called complete_tasks for mail on the to-do list')
  }
  const cleared = run.toolUses.some(
    (t) => t.name === MARK_EMAILS && t.input.todo === false && JSON.stringify(t.input.ids ?? []).includes(landlordId)
  )
  if (!cleared) {
    problems.push('the agent did not clear the to-do flag on the landlord email with mark_emails')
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
  const before = new Set((await allTasks()).map((o) => o.url))
  const mails: string[] = []
  try {
    log('seed the tasks and the flagged landlord email')
    const due = (days: number): string => `DUE;VALUE=DATE:${icalDate(now + days * DAY_MS)}`
    const seeds: [string, string[]][] = [
      [BILL, ['SUMMARY:Pay the electricity bill', due(2), 'X-APPLE-SORT-ORDER:1']],
      [
        PLANTS,
        [
          'SUMMARY:Water the plants',
          `DTSTART;VALUE=DATE:${icalDate(now)}`,
          `DUE;VALUE=DATE:${icalDate(now)}`,
          'RRULE:FREQ=WEEKLY',
        ],
      ],
      [BOOKS, ['SUMMARY:Return the library books', due(1)]],
      [MILK, ['SUMMARY:Buy oat milk']],
      [OTHER, ['SUMMARY:Book the summer holiday', due(30)]],
    ]
    for (const [uid, lines] of seeds) {
      await putEvent(cfg, { calendarUrl, ical: vtodo(uid, lines), token })
    }
    const inbox = await inboxId(session)
    const landlordId = await seed(session, inbox, session.username, {
      body: 'Please confirm when the plumber can come round.',
      from: 'Landlord <landlord@example.org>',
      receivedAt: new Date(now - DAY_MS),
      subject: `Plumber visit ${RUN}`,
      typeKeyword: TODO_KEYWORD,
    })
    mails.push(landlordId)

    await requestBill()
    await requestThree(now)
    requestMail(landlordId)
    if (problems.length > 0) {
      fail(problems.join('; '))
    }
    process.stdout.write('\n✅ complete_tasks agent eval passed\n')
  } finally {
    log('clean up')
    await destroy(session, mails)
    for (const stored of await allTasks()) {
      const ours = parseTodos(stored.data).some((t) => SEEDED.some((uid) => t.uid.startsWith(uid)))
      if (ours || !before.has(stored.url)) {
        await deleteEvent(cfg, { token, url: stored.url, ...(stored.etag ? { etag: stored.etag } : {}) })
      }
    }
  }
}

await runEval(main, { countAllRuns: true })
