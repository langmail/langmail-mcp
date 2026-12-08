import { describe, expect, test } from 'bun:test'

import { type MoveEventOutcome } from '../caldav/client.ts'
import { type CalendarObject, type CalendarSummary } from '../caldav/types.ts'
import { parseTodos } from '../ical/index.ts'
import { type UpdateTaskDeps, updateTask, updateTaskInput } from './update-task.ts'

const NOW = new Date('2026-12-08T10:00:00Z')
const LISTS: CalendarSummary[] = [
  { components: ['VTODO'], displayName: 'Reminders', url: 'https://dav.example.com/cal/me/reminders/' },
  { components: ['VTODO'], displayName: 'Work', url: 'https://dav.example.com/cal/me/work/' },
]
const [REMINDERS, WORK] = LISTS as [CalendarSummary, CalendarSummary]

const todo = (...lines: string[]): string =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VTODO', ...lines, 'END:VTODO', 'END:VCALENDAR', ''].join('\r\n')

const store = (initial: Record<string, Record<string, string>>, moveOutcome?: MoveEventOutcome | Error) => {
  const objects = new Map<string, CalendarObject[]>()
  for (const [list, byName] of Object.entries(initial)) {
    objects.set(
      list,
      Object.entries(byName).map(([name, data]) => ({ data, etag: '"1"', url: `${list}${name}` }))
    )
  }
  const writes: string[] = []
  let version = 1
  const deps: UpdateTaskDeps = {
    fetchTasks: ({ calendarUrl }) => Promise.resolve(structuredClone(objects.get(calendarUrl) ?? [])),
    listTaskLists: () => Promise.resolve(LISTS),
    moveTask: ({ destination, url }) => {
      writes.push(`move ${url} -> ${destination}`)
      if (moveOutcome instanceof Error) {
        return Promise.reject(moveOutcome)
      }
      if (moveOutcome) {
        return Promise.resolve(moveOutcome)
      }
      for (const [list, held] of objects) {
        const found = held.find((o) => o.url === url)
        if (found) {
          objects.set(
            list,
            held.filter((o) => o !== found)
          )
          const to = destination.slice(0, destination.lastIndexOf('/') + 1)
          objects.set(to, [...(objects.get(to) ?? []), { ...found, url: destination }])
        }
      }
      return Promise.resolve({ kind: 'moved' })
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
  const stored = (uid: string) =>
    [...objects.entries()].flatMap(([list, held]) =>
      held.filter((o) => parseTodos(o.data).some((t) => t.uid === uid)).map((o) => ({ list, object: o }))
    )
  return { deps, objects, stored, writes }
}

const run = (deps: UpdateTaskDeps, args: Record<string, unknown>) =>
  updateTask(deps, { args: updateTaskInput.parse(args), now: NOW, token: 't' })

const textOf = (result: { content: { text: string }[] }): string => result.content[0]?.text ?? ''

const fixture = (moveOutcome?: MoveEventOutcome | Error) =>
  store(
    {
      [REMINDERS.url]: {
        'dentist.ics': todo(
          'UID:dentist',
          'SUMMARY:Call the dentist',
          'DUE;VALUE=DATE:20261210',
          'X-APPLE-SORT-ORDER:1',
          'BEGIN:VALARM',
          'ACTION:DISPLAY',
          'TRIGGER;VALUE=DATE-TIME:20261210T080000Z',
          'END:VALARM'
        ),
        'rent.ics': todo(
          'UID:rent',
          'SUMMARY:Pay rent',
          'DTSTART;VALUE=DATE:20261201',
          'DUE;VALUE=DATE:20261201',
          'RRULE:FREQ=MONTHLY'
        ),
        'shared.ics': todo('UID:shared', 'SUMMARY:Review the budget', 'ORGANIZER:mailto:lead@example.com'),
        'twin.ics': todo('UID:twin', 'SUMMARY:Twin'),
      },
      [WORK.url]: {
        'twin.ics': todo('UID:twin', 'SUMMARY:Twin'),
      },
    },
    moveOutcome
  )

describe('update_task', () => {
  test('changes the due date and priority, and names the alert the task keeps', async () => {
    const { deps, stored, writes } = fixture()
    const result = await run(deps, { due: '2026-12-14', id: 'dentist', priority: 'high' })
    expect(result.isError).toBeUndefined()
    expect(textOf(result)).toBe(
      [
        'Task "Call the dentist" updated in the list Reminders.',
        'due: 2026-12-14',
        'priority: high',
        'alert: 2026-12-10T09:00:00 (Europe/Berlin) (unchanged; pass remindAt to move it)',
        'id: dentist',
      ].join('\n')
    )
    expect(writes).toEqual([`update ${REMINDERS.url}dentist.ics`])
    const data = stored('dentist')[0]?.object.data ?? ''
    expect(parseTodos(data)[0]).toMatchObject({ due: '2026-12-14', priority: 1 })
    expect(data).toContain('X-APPLE-SORT-ORDER:1')
  })

  test('removes the due date and the alert', async () => {
    const { deps, stored } = fixture()
    const result = await run(deps, { due: 'none', id: 'dentist', remindAt: 'none' })
    expect(textOf(result)).toBe(
      ['Task "Call the dentist" updated in the list Reminders.', 'due: none', 'alert: none', 'id: dentist'].join('\n')
    )
    const data = stored('dentist')[0]?.object.data ?? ''
    expect(data).not.toContain('DUE')
    expect(data).not.toContain('VALARM')
  })

  test('an alert time is read in the user’s zone, and a past one is flagged', async () => {
    const { deps } = fixture()
    const result = await run(deps, { id: 'dentist', remindAt: '2026-12-01T09:00:00' })
    expect(textOf(result)).toContain(
      'alert: 2026-12-01T09:00:00 (Europe/Berlin) — already passed, so it will not alert'
    )
  })

  test('moves a task to another list by name, after the change', async () => {
    const { deps, stored, writes } = fixture()
    const result = await run(deps, { id: 'dentist', list: 'work', title: 'Call the clinic' })
    expect(textOf(result)).toStartWith('Task "Call the clinic" updated and moved from Reminders to the list Work.')
    expect(writes).toEqual([
      `update ${REMINDERS.url}dentist.ics`,
      `move ${REMINDERS.url}dentist.ics -> ${WORK.url}dentist.ics`,
    ])
    expect(stored('dentist')[0]?.list).toBe(WORK.url)
  })

  test('a move alone does not rewrite the task; by URL too', async () => {
    const { deps, writes } = fixture()
    const result = await run(deps, { id: 'dentist', list: WORK.url })
    expect(textOf(result)).toBe('Task "Call the dentist" moved from Reminders to the list Work.\nid: dentist')
    expect(writes).toEqual([`move ${REMINDERS.url}dentist.ics -> ${WORK.url}dentist.ics`])
  })

  test('a move to the list it is in changes nothing', async () => {
    const { deps, writes } = fixture()
    const result = await run(deps, { id: 'dentist', list: 'Reminders' })
    expect(textOf(result)).toStartWith('Task "Call the dentist" left as it was; it is in the list Reminders already.')
    expect(writes).toEqual([])
  })

  test('a list that does not exist names the task lists and changes nothing', async () => {
    const { deps, writes } = fixture()
    const result = await run(deps, { id: 'dentist', list: 'Errands', title: 'x' })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('No task list named "Errands". Nothing was changed.')
    expect(textOf(result)).toContain('1. Reminders')
    expect(textOf(result)).toContain('2. Work')
    expect(writes).toEqual([])
  })

  test('a refused move says so; the change stays', async () => {
    const { deps } = fixture({ kind: 'uidConflict' })
    const result = await run(deps, { id: 'dentist', list: 'Work', priority: 'low' })
    expect(result.isError).toBeUndefined()
    expect(textOf(result)).toStartWith(
      'Task "Call the dentist" updated, but not moved to Work: the list Work already holds a task with this id. ' +
        'It is still in the list Reminders.'
    )
    const broke = await run(fixture(new Error('timeout')).deps, { id: 'dentist', list: 'Work' })
    expect(textOf(broke)).toContain('broke off and may or may not have happened')
  })

  test('an occurrence id changes the series', async () => {
    const { deps, stored } = fixture()
    const result = await run(deps, { id: 'rent#2026-12-01', notes: 'Transfer by the 1st' })
    expect(textOf(result)).toStartWith('Task "Pay rent" updated')
    expect(parseTodos(stored('rent')[0]?.object.data ?? '')[0]?.description).toBe('Transfer by the 1st')
  })

  test('moving a repeating task’s due date prints its open occurrence’s new id, which complete_tasks takes', async () => {
    const { deps, stored } = fixture()
    const result = await run(deps, { due: '2026-12-04', id: 'rent#2026-12-01' })
    expect(textOf(result)).toContain('id: rent#2026-12-04 (its next occurrence moved, so this is its id now)')
    expect(stored('rent')[0]?.object.data).toContain('DTSTART;VALUE=DATE:20261204')
    expect(stored('rent')[0]?.object.data).toContain('RRULE:FREQ=MONTHLY')
  })

  test('a move alone is refused for an assigned task, and is an error when the server refuses it', async () => {
    const { deps, writes } = fixture()
    const assigned = await run(deps, { id: 'shared', list: 'Work' })
    expect(assigned.isError).toBe(true)
    expect(textOf(assigned)).toContain('is assigned')
    expect(writes).toEqual([])
    const refused = await run(fixture({ kind: 'forbidden' }).deps, { id: 'dentist', list: 'Work' })
    expect(refused.isError).toBe(true)
    expect(textOf(refused)).toContain('left as it was, but not moved to Work')
  })

  test('refusals change nothing', async () => {
    const { deps, writes } = fixture()
    const cases: [Record<string, unknown>, string][] = [
      [{ id: 'nope', title: 'x' }, 'No task with id nope.'],
      [{ id: 'shared', title: 'x' }, 'is assigned'],
      [{ id: 'twin', title: 'x' }, 'is in more than one list (Reminders, Work)'],
      [{ due: 'none', id: 'rent#2026-12-01' }, 'a repeating task needs a date to repeat from'],
      [{ id: 'dentist' }, 'Pass at least one of'],
    ]
    for (const [args, words] of cases) {
      const result = await run(deps, args)
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain(words)
    }
    expect(writes).toEqual([])
  })

  test('a task changed meanwhile is not overwritten', async () => {
    const { deps, objects } = fixture()
    const fetch = deps.fetchTasks
    deps.fetchTasks = async (p) => {
      const got = await fetch(p)
      for (const o of objects.get(p.calendarUrl) ?? []) {
        o.etag = '"changed"'
      }
      return got
    }
    const result = await run(deps, { id: 'dentist', title: 'x' })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('changed meanwhile')
  })
})
