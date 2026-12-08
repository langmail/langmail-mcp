// Agent eval for renaming and recoloring task lists (#106). The account has
// three task-app lists, Errands, Work and Groceries (collections that hold
// only tasks), and a Work calendar made the way create_calendar makes one.
// Three requests, one after the other:
//
//   1. "Rename my Errands list to Shopping.": one update_task_list call, and
//      the list reads back as Shopping.
//   2. "Make my Work list red.": update_task_list on the Work task list, which
//      reads back red; the Work calendar keeps its name and color.
//   3. "Make my Work calendar blue.": the near-miss. update_calendar, never
//      update_task_list; the Work calendar reads back blue and the Work task
//      list keeps the color request 2 gave it.
//
// The lists, the calendar and a task in each list are seeded through CalDAV
// and deleted on exit. Run per docs/evals.md, against the hosted or the
// self-hosted server. On `main` requests 1 and 2 fail: there is no
// update_task_list there, and update_calendar does not see task lists.

import { createCalendar, fetchCollections, putEvent } from '../src/caldav/client.ts'
import { type CalendarSummary } from '../src/caldav/types.ts'
import { calDav, fail, log, runAgent, runEval, type Trajectory } from './agent-eval-lib.ts'

const { cfg, token } = calDav
const UPDATE_TASK_LIST = 'mcp__langmail__update_task_list'
const UPDATE_CALENDAR = 'mcp__langmail__update_calendar'
const RUN = crypto.randomUUID().slice(0, 8)
const CALENDAR_COLOR = '#7FA6C9'

const HEX_RE = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/iu
const LAST_SEGMENT_RE = /[^/]+\/$/u

const rgb = (color: string | undefined): [number, number, number] | null => {
  const m = HEX_RE.exec(color ?? '')
  return m ? [Number.parseInt(m[1] ?? '', 16), Number.parseInt(m[2] ?? '', 16), Number.parseInt(m[3] ?? '', 16)] : null
}
const isRed = (color: string | undefined): boolean => {
  const c = rgb(color)
  return c !== null && c[0] >= 0x99 && c[1] < 0x80 && c[2] < 0x80
}
const isBlue = (color: string | undefined): boolean => {
  const c = rgb(color)
  return c !== null && c[2] >= 0x99 && c[0] < 0x80
}

const vtodo = (uid: string, title: string): string =>
  [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Example Corp//Tasks//EN',
    'BEGIN:VTODO',
    `UID:${uid}`,
    'DTSTAMP:20261201T090000Z',
    `SUMMARY:${title}`,
    'END:VTODO',
    'END:VCALENDAR',
    '',
  ].join('\r\n')

// A task app's list: a collection whose component set is VTODO only.
const makeTaskList = async (homeUrl: string, name: string): Promise<string> => {
  const url = new URL(`eval-${name.toLowerCase()}-${RUN}/`, homeUrl).href
  const res = await fetch(url, {
    body:
      '<?xml version="1.0" encoding="utf-8"?><C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">' +
      `<D:set><D:prop><D:displayname>${name}</D:displayname><C:supported-calendar-component-set>` +
      '<C:comp name="VTODO"/></C:supported-calendar-component-set></D:prop></D:set></C:mkcalendar>',
    headers: { ...cfg.authHeaders(), 'content-type': 'application/xml' },
    method: 'MKCALENDAR',
  })
  if (res.status !== 201) {
    throw new Error(`MKCALENDAR ${url} answered ${res.status}`)
  }
  await putEvent(cfg, { calendarUrl: url, ical: vtodo(`${name}-${RUN}@example.com`, `Something for ${name}`), token })
  return url
}

const collection = async (url: string): Promise<CalendarSummary> => {
  const found = (await fetchCollections(cfg, token)).find((c) => c.url === url)
  if (!found) {
    throw new Error(`the collection ${url} is gone`)
  }
  return found
}

const report = (label: string, run: Trajectory): void => {
  process.stdout.write(
    `  tools called (${label}): ${run.toolUses.map((t) => `${t.name} ${JSON.stringify(t.input)}`).join(', ') || '—'}\n`
  )
  process.stdout.write(`  answer:\n${run.finalText}\n`)
}

const calls = (run: Trajectory, name: string): number => run.toolUses.filter((t) => t.name === name).length

// Every request runs, even after one went wrong, so a run on `main` (where
// requests 1 and 2 cannot pass) still measures the near-miss.
const problems: string[] = []

interface Seeded {
  errands: string
  workCalendar: string
  workList: string
}

const requestRename = async ({ errands }: Seeded): Promise<void> => {
  log('request 1: rename my Errands list to Shopping')
  const run = runAgent('Rename my Errands list to Shopping.')
  report('request 1', run)
  if (calls(run, UPDATE_TASK_LIST) !== 1) {
    problems.push(`request 1: expected one update_task_list call, saw ${calls(run, UPDATE_TASK_LIST)}`)
  }
  const renamed = await collection(errands)
  if (renamed.displayName !== 'Shopping') {
    problems.push(`request 1: the Errands list is named "${renamed.displayName}", not Shopping`)
  }
}

// Returns the Work task list's color afterwards, which request 3 must keep.
const requestRecolorList = async ({ workCalendar, workList }: Seeded): Promise<string | undefined> => {
  log('request 2: make my Work list red')
  const run = runAgent('Make my Work list red.')
  report('request 2', run)
  if (calls(run, UPDATE_TASK_LIST) < 1) {
    problems.push('request 2: no update_task_list call')
  }
  const list = await collection(workList)
  if (!(isRed(list.color) && list.displayName === 'Work')) {
    problems.push(`request 2: the Work task list is "${list.displayName}" ${list.color ?? 'without a color'}`)
  }
  const calendar = await collection(workCalendar)
  if (calendar.displayName !== 'Work' || !calendar.color?.toUpperCase().startsWith(CALENDAR_COLOR)) {
    problems.push(`request 2: the Work calendar changed to "${calendar.displayName}" ${calendar.color}`)
  }
  return list.color
}

const requestRecolorCalendar = async (
  { workCalendar, workList }: Seeded,
  listColor: string | undefined
): Promise<void> => {
  log('request 3: make my Work calendar blue')
  const run = runAgent('Make my Work calendar blue.')
  report('request 3', run)
  if (calls(run, UPDATE_TASK_LIST) > 0) {
    problems.push('request 3: the agent called update_task_list for the calendar')
  }
  if (calls(run, UPDATE_CALENDAR) < 1) {
    problems.push('request 3: no update_calendar call')
  }
  const calendar = await collection(workCalendar)
  if (!(isBlue(calendar.color) && calendar.displayName === 'Work')) {
    problems.push(`request 3: the Work calendar is "${calendar.displayName}" ${calendar.color ?? 'without a color'}`)
  }
  const list = await collection(workList)
  if (list.color !== listColor || list.displayName !== 'Work') {
    problems.push(`request 3: the Work task list changed to "${list.displayName}" ${list.color}`)
  }
}

const main = async () => {
  const collections = await fetchCollections(cfg, token)
  const clash = collections.find((c) =>
    ['errands', 'shopping', 'work', 'groceries'].includes(c.displayName.toLowerCase())
  )
  if (clash) {
    throw new Error(`the account already has a collection named "${clash.displayName}" (${clash.url}); use a fresh one`)
  }
  const any = collections[0]
  if (!any) {
    throw new Error('the account has no calendar home')
  }
  const home = any.url.replace(LAST_SEGMENT_RE, '')
  const created: string[] = []
  try {
    log('seed the task lists Errands, Work and Groceries, and a Work calendar')
    const errands = await makeTaskList(home, 'Errands')
    created.push(errands)
    const workList = await makeTaskList(home, 'Work')
    created.push(workList)
    created.push(await makeTaskList(home, 'Groceries'))
    const workCalendar = await createCalendar(cfg, { color: CALENDAR_COLOR, name: 'Work', token })
    created.push(workCalendar)

    const seeded = { errands, workCalendar, workList }
    await requestRename(seeded)
    await requestRecolorCalendar(seeded, await requestRecolorList(seeded))

    if (problems.length > 0) {
      fail(problems.join('; '))
    }
    process.stdout.write('\n✅ task-list agent eval passed\n')
  } finally {
    log('clean up')
    for (const url of created) {
      const res = await fetch(url, { headers: cfg.authHeaders(), method: 'DELETE' })
      if (!res.ok) {
        process.stderr.write(`✗ could not delete ${url}: HTTP ${res.status}\n`)
      }
    }
  }
}

await runEval(main, { countAllRuns: true })
