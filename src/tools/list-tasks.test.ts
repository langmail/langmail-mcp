import { describe, expect, test } from 'bun:test'

import { type FetchTasksParams } from '../caldav/client.ts'
import { type CalendarObject, type CalendarSummary } from '../caldav/types.ts'
import { type ListTasksArgs, type ListTasksDeps, listTasks, listTasksInput } from './list-tasks.ts'

const DEFAULT: CalendarSummary = {
  components: ['VEVENT', 'VTODO'],
  displayName: 'Personal',
  url: 'https://m/dav/cal/u/default/',
}
const SHOPPING: CalendarSummary = { components: ['VTODO'], displayName: 'Shopping', url: 'https://m/dav/cal/u/shop/' }
const WORK: CalendarSummary = { components: ['VTODO'], displayName: 'Work', url: 'https://m/dav/cal/u/work/' }

// Monday 7 December 2026, 15:00 in Berlin.
const NOW = new Date('2026-12-07T14:00:00Z')

const todo = (list: CalendarSummary, lines: string[]): CalendarObject => ({
  data: ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VTODO', ...lines, 'END:VTODO', 'END:VCALENDAR', ''].join('\r\n'),
  url: `${list.url}${crypto.randomUUID()}.ics`,
})

const STORE: Record<string, CalendarObject[]> = {
  [DEFAULT.url]: [
    todo(DEFAULT, ['UID:dentist', 'SUMMARY:Call the dentist', 'DUE;VALUE=DATE:20261204', 'PRIORITY:1']),
    todo(DEFAULT, ['UID:someday', 'SUMMARY:Learn the cello']),
  ],
  [SHOPPING.url]: [
    todo(SHOPPING, ['UID:milk', 'SUMMARY:Milk', 'DUE;VALUE=DATE:20261207', 'DESCRIPTION:Oat milk']),
    todo(SHOPPING, [
      'UID:bread',
      'SUMMARY:Bread',
      'STATUS:COMPLETED',
      'COMPLETED:20261205T100000Z',
      'DUE;VALUE=DATE:20261205',
    ]),
  ],
  [WORK.url]: [
    todo(WORK, ['UID:report', 'SUMMARY:Quarterly report', 'DUE;TZID=Europe/Berlin:20261210T170000', 'PRIORITY:5']),
    todo(WORK, ['UID:plan', 'SUMMARY:Plan 2027', 'DUE:20270115T090000Z', 'PRIORITY:9']),
    todo(WORK, [
      'UID:standup',
      'SUMMARY:Standup notes',
      'DTSTART;TZID=Europe/Berlin:20261207T090000',
      'DUE;TZID=Europe/Berlin:20261207T100000',
      'RRULE:FREQ=WEEKLY;BYDAY=MO',
    ]),
  ],
}

const makeDeps = (
  lists: CalendarSummary[] = [DEFAULT, SHOPPING, WORK],
  fetched: FetchTasksParams[] = []
): ListTasksDeps => ({
  fetchTasks: (p) => {
    fetched.push(p)
    return Promise.resolve(STORE[p.calendarUrl] ?? [])
  },
  listTaskLists: () => Promise.resolve(lists),
  resolveTimeZone: () => Promise.resolve('Europe/Berlin'),
})

const run = async (args: Partial<ListTasksArgs>, deps: ListTasksDeps = makeDeps()) => {
  const result = await listTasks(deps, { args: listTasksInput.parse(args), now: NOW, token: 'tok' })
  return { isError: result.isError === true, text: result.content[0]?.text ?? '' }
}

const titles = (text: string): string[] => [...text.matchAll(/^\d+\. (.+)$/gmu)].map((m) => m[1] as string)

describe('listTasksInput', () => {
  test('defaults to open tasks and takes dates or date-times with offset', () => {
    expect(listTasksInput.parse({}).status).toBe('open')
    expect(listTasksInput.safeParse({ before: '2026-12-14' }).success).toBe(true)
    expect(listTasksInput.safeParse({ before: '2026-12-14T00:00:00+01:00' }).success).toBe(true)
    expect(listTasksInput.safeParse({ before: 'next week' }).success).toBe(false)
    expect(listTasksInput.safeParse({ status: 'done' }).success).toBe(false)
  })
})

describe('listTasks', () => {
  test('reads every task list in one call, by when tasks fall due, overdue marked, undated last', async () => {
    const fetched: FetchTasksParams[] = []
    const { text } = await run({}, makeDeps(undefined, fetched))
    expect(fetched.map((f) => f.calendarUrl).sort()).toEqual([DEFAULT.url, SHOPPING.url, WORK.url].sort())
    expect(text).toStartWith('Now: 2026-12-07T15:00 (Europe/Berlin). 6 open task(s) in 3 task lists')
    expect(text).toContain('2 overdue.')
    expect(titles(text)).toEqual([
      'Call the dentist',
      'Standup notes',
      'Milk',
      'Quarterly report',
      'Plan 2027',
      'Learn the cello',
    ])
    expect(text).toContain('due: 2026-12-04 — overdue\n   priority: high\n   list: Personal')
    // Due today at 10:00 Berlin: already passed at 15:00.
    expect(text).toContain('due: 2026-12-07T10:00:00 (Europe/Berlin) — overdue')
    // Due today, as a date: falls due at midnight, so not overdue yet.
    expect(text).toContain('due: 2026-12-07\n   list: Shopping\n   notes: Oat milk')
    expect(text).toContain('priority: medium')
    expect(text).toContain('priority: low')
    expect(text).toContain('repeats: FREQ=WEEKLY;BYDAY=MO')
    expect(text).toContain('id: standup#2026-12-07')
    expect(text).not.toContain('Bread')
  })

  test('overdue: before now', async () => {
    const { text } = await run({ before: NOW.toISOString() })
    expect(titles(text)).toEqual(['Call the dentist', 'Standup notes'])
    expect(text).toContain('open task(s) due by 2026-12-07T14:00:00.000Z')
  })

  test('this week: Monday through Sunday, undated tasks out', async () => {
    const { text } = await run({ after: '2026-12-07', before: '2026-12-13' })
    expect(titles(text)).toEqual(['Standup notes', 'Milk', 'Quarterly report'])
    expect(text).toContain('open task(s) due from 2026-12-07 through 2026-12-13')
  })

  test('a date as before takes in that whole day; today is after and before both today', async () => {
    expect(titles((await run({ before: '2026-12-10' })).text)).toEqual([
      'Call the dentist',
      'Standup notes',
      'Milk',
      'Quarterly report',
    ])
    expect(titles((await run({ after: '2026-12-07', before: '2026-12-07' })).text)).toEqual(['Standup notes', 'Milk'])
  })

  test('a list that cannot be read is named, and the others are still listed', async () => {
    const deps: ListTasksDeps = {
      ...makeDeps(),
      fetchTasks: (p) =>
        p.calendarUrl === WORK.url ? Promise.reject(new Error('timeout')) : Promise.resolve(STORE[p.calendarUrl] ?? []),
    }
    const { isError, text } = await run({}, deps)
    expect(isError).toBe(false)
    expect(titles(text)).toEqual(['Call the dentist', 'Milk', 'Learn the cello'])
    expect(text).toContain('The task list(s) Work could not be read and are missing here; try again.')
  })

  test('one list by name, any case', async () => {
    const fetched: FetchTasksParams[] = []
    const { text } = await run({ list: 'shopping' }, makeDeps(undefined, fetched))
    expect(fetched.map((f) => f.calendarUrl)).toEqual([SHOPPING.url])
    expect(text).toContain('in the task list Shopping')
    expect(titles(text)).toEqual(['Milk'])
  })

  test('a name that fits a task-only list and a calendar holding tasks too reads the list', async () => {
    const workCalendar: CalendarSummary = { displayName: 'work', url: 'https://m/dav/cal/u/work-cal/' }
    const fetched: FetchTasksParams[] = []
    await run({ list: 'Work' }, makeDeps([DEFAULT, workCalendar, WORK], fetched))
    expect(fetched.map((f) => f.calendarUrl)).toEqual([WORK.url])
  })

  test('an unknown list fails, names the task lists and reads nothing', async () => {
    const fetched: FetchTasksParams[] = []
    const { isError, text } = await run({ list: 'Groceries' }, makeDeps(undefined, fetched))
    expect(isError).toBe(true)
    expect(text).toContain('No task list named "Groceries". Nothing was read.')
    expect(text).toContain('Your task lists:\n1. Personal')
    expect(text).toContain('3. Work')
    expect(fetched).toEqual([])
  })

  test('completed tasks, filtered by when they were completed', async () => {
    const all = await run({ status: 'completed' })
    expect(titles(all.text)).toEqual(['Bread'])
    expect(all.text).toContain('completed: 2026-12-05T10:00:00Z')
    expect(all.text).not.toContain('overdue')
    const thisWeek = await run({ after: '2026-12-07', status: 'completed' })
    expect(thisWeek.text).toContain('No completed task(s) completed from 2026-12-07')
  })

  test('no task lists at all', async () => {
    const { isError, text } = await run({}, makeDeps([]))
    expect(isError).toBe(false)
    expect(text).toContain('This account has no task lists')
  })

  test('a window that ends before it starts is refused', async () => {
    const { isError, text } = await run({ after: '2026-12-14', before: '2026-12-07' })
    expect(isError).toBe(true)
    expect(text).toContain('For one day, pass that date as both after and before.')
  })

  test('above 200 tasks the result is cut and says how to narrow it', async () => {
    const many = Array.from({ length: 205 }, (_, i) => todo(WORK, [`UID:t${i}`, `SUMMARY:Task ${i}`]))
    const deps: ListTasksDeps = { ...makeDeps([WORK]), fetchTasks: () => Promise.resolve(many) }
    const { text } = await run({}, deps)
    expect(titles(text)).toHaveLength(200)
    expect(text).toContain('Showing the first 200 of 205. Narrow it with after/before or one list.')
  })

  test('uses UTC when the account has no time zone', async () => {
    const deps: ListTasksDeps = { ...makeDeps(), resolveTimeZone: () => Promise.resolve(null) }
    const { text } = await run({}, deps)
    expect(text).toStartWith('Now: 2026-12-07T14:00 (UTC).')
  })
})
