import { describe, expect, test } from 'bun:test'

import { type CalendarObject, type CalendarSummary } from '../caldav/types.ts'
import { parseTodos } from '../ical/index.ts'
import { type CompleteTasksDeps, completeTasks, completeTasksInput } from './complete-tasks.ts'

const NOW = new Date('2026-12-08T10:00:00Z')
const LISTS: CalendarSummary[] = [
  { components: ['VTODO'], displayName: 'Reminders', url: 'https://dav.example.com/cal/me/reminders/' },
  { components: ['VTODO'], displayName: 'Shopping', url: 'https://dav.example.com/cal/me/shopping/' },
]
const [REMINDERS, SHOPPING] = LISTS as [CalendarSummary, CalendarSummary]

const todo = (...lines: string[]): string =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VTODO', ...lines, 'END:VTODO', 'END:VCALENDAR', ''].join('\r\n')

// An in-memory CalDAV store: objects by list, ETags bumped on every write.
const store = (initial: Record<string, Record<string, string>>) => {
  const objects = new Map<string, CalendarObject[]>()
  for (const [list, byName] of Object.entries(initial)) {
    objects.set(
      list,
      Object.entries(byName).map(([name, data]) => ({ data, etag: '"1"', url: `${list}${name}` }))
    )
  }
  const writes: string[] = []
  let version = 1
  const deps: CompleteTasksDeps = {
    fetchTasks: ({ calendarUrl }) => Promise.resolve(structuredClone(objects.get(calendarUrl) ?? [])),
    listTaskLists: () => Promise.resolve(LISTS),
    putTask: ({ calendarUrl, ical }) => {
      writes.push(`create ${calendarUrl}`)
      version += 1
      objects.set(calendarUrl, [
        ...(objects.get(calendarUrl) ?? []),
        { data: ical, etag: `"${version}"`, url: `${calendarUrl}new-${version}.ics` },
      ])
      return Promise.resolve()
    },
    resolveTimeZone: () => Promise.resolve('Europe/Berlin'),
    updateTask: ({ etag, ical, url }) => {
      writes.push(`update ${url}`)
      for (const list of objects.values()) {
        const found = list.find((o) => o.url === url)
        if (found) {
          if (found.etag !== etag) {
            return Promise.reject(new Error('412'))
          }
          version += 1
          found.data = ical
          found.etag = `"${version}"`
        }
      }
      return Promise.resolve()
    },
  }
  return { deps, objects, writes }
}

const run = (deps: CompleteTasksDeps, args: Record<string, unknown>) =>
  completeTasks(deps, { args: completeTasksInput.parse(args), now: NOW, token: 't' })

const textOf = (result: { content: { text: string }[] }): string => result.content[0]?.text ?? ''

const fixture = () =>
  store({
    [REMINDERS.url]: {
      'bill.ics': todo('UID:bill', 'SUMMARY:Pay the electricity bill', 'DUE;VALUE=DATE:20261210'),
      'rent.ics': todo(
        'UID:rent',
        'SUMMARY:Pay rent',
        'DTSTART;VALUE=DATE:20261201',
        'DUE;VALUE=DATE:20261201',
        'RRULE:FREQ=MONTHLY'
      ),
      'shared.ics': todo('UID:shared', 'SUMMARY:Review the budget', 'ORGANIZER:mailto:lead@example.com'),
    },
    [SHOPPING.url]: {
      'milk.ics': todo('UID:milk', 'SUMMARY:Oat milk', 'STATUS:COMPLETED', 'COMPLETED:20261207T120000Z'),
    },
  })

describe('complete_tasks', () => {
  test('reports each id in a batch, and is not an error when one succeeded', async () => {
    const { deps, writes } = fixture()
    const result = await run(deps, { ids: ['bill', 'rent#2026-12-01', 'milk', 'shared', 'nope', 'bill'] })
    expect(result.isError).toBeUndefined()
    expect(textOf(result)).toBe(
      [
        'Ticked off 2 of 5 task(s).',
        '- bill "Pay the electricity bill": done.',
        '- rent#2026-12-01 "Pay rent": done. The next occurrence is open: rent#2027-01-01, due 2027-01-01.',
        '- milk "Oat milk": already done, unchanged.',
        '- shared "Review the budget": refused, it is assigned (it has an organizer or attendees), and changing ' +
          'it could send mail. The user can tick it off in their task app.',
        "- nope: not found. Use list_tasks to find the task's id (status: completed for tasks ticked off).",
      ].join('\n')
    )
    // The series is rewritten before its copy is created.
    expect(writes).toEqual([
      `update ${REMINDERS.url}bill.ics`,
      `update ${REMINDERS.url}rent.ics`,
      `create ${REMINDERS.url}`,
    ])
  })

  test('running the same request again changes nothing', async () => {
    const { deps, writes } = fixture()
    await run(deps, { ids: ['bill', 'rent#2026-12-01'] })
    writes.length = 0
    const again = await run(deps, { ids: ['bill', 'rent#2026-12-01'] })
    expect(textOf(again)).toBe(
      [
        'Ticked off 0 of 2 task(s).',
        '- bill "Pay the electricity bill": already done, unchanged.',
        '- rent#2026-12-01 "Pay rent": already done, unchanged.',
      ].join('\n')
    )
    expect(again.isError).toBeUndefined()
    expect(writes).toEqual([])
  })

  test('two occurrences of one task in one call: the open one, then the next, which the series reaches after a re-read', async () => {
    const { deps, objects } = fixture()
    const result = await run(deps, { ids: ['rent#2026-12-01', 'rent#2027-01-01'] })
    expect(textOf(result)).toContain('- rent#2027-01-01 "Pay rent": done. The next occurrence is open: rent#2027-02-01')
    const reminders = objects.get(REMINDERS.url) ?? []
    const uids = reminders.flatMap((o) => parseTodos(o.data).map((t) => t.uid))
    expect(uids).toContain('rent#2026-12-01')
    expect(uids).toContain('rent#2027-01-01')
  })

  test('reopens a task, and a completed occurrence through its copy', async () => {
    const { deps } = fixture()
    await run(deps, { ids: ['rent#2026-12-01'] })
    const result = await run(deps, { ids: ['milk', 'rent#2026-12-01', 'bill'], state: 'open' })
    expect(textOf(result)).toBe(
      [
        'Reopened 2 of 3 task(s).',
        '- milk "Oat milk": reopened.',
        '- rent#2026-12-01 "Pay rent": reopened.',
        '- bill "Pay the electricity bill": already open, unchanged.',
      ].join('\n')
    )
  })

  test('is an error when no id succeeded', async () => {
    const { deps } = fixture()
    const result = await run(deps, { ids: ['nope', 'shared'] })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toStartWith('Ticked off 0 of 2 task(s).')
  })

  test('refuses an id that is in two lists', async () => {
    const twice = todo('UID:dup', 'SUMMARY:Twice')
    const { deps, writes } = store({ [REMINDERS.url]: { 'a.ics': twice }, [SHOPPING.url]: { 'b.ics': twice } })
    const result = await run(deps, { ids: ['dup'] })
    expect(textOf(result)).toContain('in more than one list (Reminders, Shopping)')
    expect(result.isError).toBe(true)
    expect(writes).toEqual([])
  })

  test('a write the server refuses is reported for that id', async () => {
    const { deps } = fixture()
    const result = await run({ ...deps, updateTask: () => Promise.reject(new Error('412')) }, { ids: ['bill', 'milk'] })
    expect(textOf(result)).toContain('- bill "Pay the electricity bill": not changed, the server refused the write')
    expect(result.isError).toBeUndefined()
  })

  test('a copy that cannot be written still reports the occurrence done, and says what is missing', async () => {
    const { deps } = fixture()
    const result = await run({ ...deps, putTask: () => Promise.reject(new Error('507')) }, { ids: ['rent#2026-12-01'] })
    expect(result.isError).toBeUndefined()
    expect(textOf(result)).toBe(
      [
        'Ticked off 1 of 1 task(s).',
        '- rent#2026-12-01 "Pay rent": done. The next occurrence is open: rent#2027-01-01, due 2027-01-01. Its ' +
          'completed record could not be written, so list_tasks will not show it among the completed tasks.',
      ].join('\n')
    )
  })

  test('a list that cannot be read is named', async () => {
    const { deps } = fixture()
    const result = await run(
      {
        ...deps,
        fetchTasks: (p) => (p.calendarUrl === SHOPPING.url ? Promise.reject(new Error('down')) : deps.fetchTasks(p)),
      },
      { ids: ['milk'] }
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('The task list(s) Shopping could not be read')
  })

  test('an account without task lists is an error', async () => {
    const { deps } = fixture()
    const result = await run({ ...deps, listTaskLists: () => Promise.resolve([]) }, { ids: ['bill'] })
    expect(result.isError).toBe(true)
  })

  test('takes 1 to 50 ids', () => {
    expect(completeTasksInput.safeParse({ ids: [] }).success).toBe(false)
    expect(completeTasksInput.safeParse({ ids: Array.from({ length: 51 }, (_, i) => `t${i}`) }).success).toBe(false)
    expect(completeTasksInput.parse({ ids: ['a'] }).state).toBe('done')
  })
})
