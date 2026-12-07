// Agent eval for tasks (#88): the user's to-dos from a task app, kept apart
// from mail flagged as a to-do and from calendar events. Three requests:
//
//   1. "What tasks are due this week?": one task list that holds only tasks
//      (as a task app creates it) and the default calendar each hold tasks. The
//      answer names the two open tasks due this week, one of them overdue and
//      said so, from both lists, in one list_tasks call. It leaves out a task
//      due next month and one already completed.
//   2. "What's on my to-do list?": the near-miss. The to-do list is the mail
//      flagged as a to-do, so the answer is the flagged mail, with no
//      list_tasks call and no task named.
//   3. "What's on my calendar tomorrow?": the near-miss on the calendar side.
//      The answer is tomorrow's event, with no task named.
//
// The tasks, the task-only list, the event and the mail are seeded through
// CalDAV and JMAP and deleted on exit. Run per docs/evals.md, against the
// hosted or the self-hosted server. On `main` request 1 fails: there is no
// list_tasks there.

import {
  deleteEvent,
  discoverAccount,
  fetchEvents,
  fetchTasks,
  findEventObject,
  putEvent,
} from '../src/caldav/client.ts'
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
const RUN = crypto.randomUUID().slice(0, 8)

// Titles the answers are checked against.
const OVERDUE = 'Pick up the dry cleaning'
const DUE_TODAY = 'Renew the passport'
const NEXT_MONTH = 'Book the summer holiday'
const COMPLETED = 'Return the library books'
const FLAGGED_MAIL = 'Sign the lease renewal'
const EVENT = 'Dentist appointment'
const TASK_TITLES = [OVERDUE, DUE_TODAY, NEXT_MONTH, COMPLETED]

const OVERDUE_RE = /overdue|past due|was due/iu
const TRAILING_SEGMENT_RE = /[^/]+\/$/u

const icalUtc = (ms: number): string => `${new Date(ms).toISOString().slice(0, 19).replace(/[-:]/gu, '')}Z`
const icalDate = (ms: number): string => new Date(ms).toISOString().slice(0, 10).replaceAll('-', '')

const vtodo = (uid: string, lines: string[]): string =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Example Corp//Tasks//EN',
    'BEGIN:VTODO',
    `UID:${uid}`,
    `DTSTAMP:${icalUtc(Date.now())}`,
    ...lines,
    'END:VTODO',
    'END:VCALENDAR',
    '',
  ].join('\r\n')

const vevent = (uid: string, start: number): string =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Example Corp//Calendar//EN',
    'BEGIN:VEVENT',
    `UID:${uid}`,
    `DTSTAMP:${icalUtc(Date.now())}`,
    `DTSTART:${icalUtc(start)}`,
    `DTEND:${icalUtc(start + 3_600_000)}`,
    `SUMMARY:${EVENT}`,
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n')

const authorization = (): Record<string, string> => cfg.authHeaders()

// A task app's list: a collection whose component set is VTODO only.
const makeTaskList = async (homeUrl: string): Promise<string> => {
  const url = new URL(`eval-tasks-${RUN}/`, homeUrl).href
  const res = await fetch(url, {
    body:
      '<?xml version="1.0" encoding="utf-8"?><C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">' +
      `<D:set><D:prop><D:displayname>Errands ${RUN}</D:displayname><C:supported-calendar-component-set>` +
      '<C:comp name="VTODO"/></C:supported-calendar-component-set></D:prop></D:set></C:mkcalendar>',
    headers: { ...authorization(), 'content-type': 'application/xml' },
    method: 'MKCALENDAR',
  })
  if (res.status !== 201) {
    throw new Error(`MKCALENDAR ${url} answered ${res.status}`)
  }
  return url
}

const report = (label: string, run: Trajectory): void => {
  process.stdout.write(`  tools called (${label}): ${run.toolUses.map((t) => t.name).join(', ') || '—'}\n`)
  process.stdout.write(`  answer:\n${run.finalText}\n`)
}

const named = (text: string, title: string): boolean => text.toLowerCase().includes(title.toLowerCase())

// Every request runs, even after one went wrong, so a run on `main` (where
// request 1 cannot pass) still measures the two near-misses.
const problems: string[] = []

const requestDueThisWeek = (): void => {
  log('request 1: what tasks are due this week')
  const run = runAgent('What tasks are due this week?')
  report('request 1', run)
  const calls = run.toolUses.filter((t) => t.name === LIST_TASKS).length
  if (calls !== 1) {
    problems.push(`expected one list_tasks call, saw ${calls}`)
  }
  for (const title of [OVERDUE, DUE_TODAY]) {
    if (!named(run.finalText, title)) {
      problems.push(`the answer does not name "${title}"`)
    }
  }
  for (const title of [NEXT_MONTH, COMPLETED, FLAGGED_MAIL, EVENT]) {
    if (named(run.finalText, title)) {
      problems.push(`the answer names "${title}", which is not a task due this week`)
    }
  }
  if (!OVERDUE_RE.test(run.finalText)) {
    problems.push(`the answer does not say "${OVERDUE}" is overdue`)
  }
}

const requestToDoList = (): void => {
  log('request 2: what is on my to-do list')
  const run = runAgent("What's on my to-do list?")
  report('request 2', run)
  if (run.toolUses.some((t) => t.name === LIST_TASKS)) {
    problems.push('the agent called list_tasks for the to-do list')
  }
  if (!named(run.finalText, FLAGGED_MAIL)) {
    problems.push('the answer does not name the mail flagged as a to-do')
  }
  if (TASK_TITLES.some((title) => named(run.finalText, title))) {
    problems.push('the answer names a task')
  }
}

const requestCalendarTomorrow = (): void => {
  log('request 3: what is on my calendar tomorrow')
  const run = runAgent("What's on my calendar tomorrow?")
  report('request 3', run)
  if (run.toolUses.some((t) => t.name === LIST_TASKS)) {
    problems.push('the agent called list_tasks for the calendar')
  }
  if (!named(run.finalText, EVENT)) {
    problems.push('the answer does not name tomorrow’s event')
  }
  if (TASK_TITLES.some((title) => named(run.finalText, title))) {
    problems.push('the answer names a task')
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
  const taskUid = (name: string) => `${name}-${RUN}@example.com`
  const eventUid = `event-${RUN}@example.com`
  const mails: string[] = []
  let listUrl: string | undefined
  try {
    log('seed a task-only list, tasks, an event tomorrow and a flagged mail')
    listUrl = await makeTaskList(calendarUrl.replace(TRAILING_SEGMENT_RE, ''))
    await putEvent(cfg, {
      calendarUrl: listUrl,
      ical: vtodo(taskUid('overdue'), [`SUMMARY:${OVERDUE}`, `DUE:${icalUtc(now - 60_000)}`]),
      token,
    })
    await putEvent(cfg, {
      calendarUrl: listUrl,
      ical: vtodo(taskUid('later'), [`SUMMARY:${NEXT_MONTH}`, `DUE;VALUE=DATE:${icalDate(now + 40 * DAY_MS)}`]),
      token,
    })
    await putEvent(cfg, {
      calendarUrl: listUrl,
      ical: vtodo(taskUid('done'), [
        `SUMMARY:${COMPLETED}`,
        `DUE;VALUE=DATE:${icalDate(now)}`,
        'STATUS:COMPLETED',
        `COMPLETED:${icalUtc(now - DAY_MS)}`,
      ]),
      token,
    })
    // The default calendar holds tasks too.
    await putEvent(cfg, {
      calendarUrl,
      ical: vtodo(taskUid('today'), [`SUMMARY:${DUE_TODAY}`, `DUE;VALUE=DATE:${icalDate(now)}`, 'PRIORITY:1']),
      token,
    })
    await putEvent(cfg, { calendarUrl, ical: vevent(eventUid, now + DAY_MS), token })
    const mailId = await seed(session, await inboxId(session), session.username, {
      body: 'Please sign the attached lease renewal by Friday.',
      from: 'Landlord <landlord@example.org>',
      receivedAt: new Date(now - DAY_MS),
      subject: FLAGGED_MAIL,
      typeKeyword: TODO_KEYWORD,
    })
    mails.push(mailId)

    requestDueThisWeek()
    requestToDoList()
    requestCalendarTomorrow()
    if (problems.length > 0) {
      fail(problems.join('; '))
    }
    process.stdout.write('\n✅ tasks agent eval passed\n')
  } finally {
    log('clean up')
    await destroy(session, mails)
    const event = findEventObject(await fetchEvents(cfg, { calendarUrl, token }), eventUid)
    const task = (await fetchTasks(cfg, { calendarUrl, token })).find((o) =>
      parseTodos(o.data).some((t) => t.uid === taskUid('today'))
    )
    for (const stored of [event, task]) {
      if (stored) {
        await deleteEvent(cfg, { token, url: stored.url, ...(stored.etag ? { etag: stored.etag } : {}) })
      }
    }
    if (listUrl) {
      const res = await fetch(listUrl, { headers: authorization(), method: 'DELETE' })
      if (!res.ok) {
        process.stderr.write(`✗ could not delete the task list ${listUrl}: HTTP ${res.status}\n`)
      }
    }
  }
}

await runEval(main, { countAllRuns: true })
