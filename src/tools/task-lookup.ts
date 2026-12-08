// Finding a task by the id list_tasks prints, across every task list, for the
// tools that write tasks (complete_tasks, update_task). An id is the task's
// UID, or for an occurrence of a repeating task the UID plus that occurrence's
// date (`<uid>#2026-12-10`).

import { type FetchTasksParams } from '../caldav/client.ts'
import { type CalendarObject, type CalendarSummary } from '../caldav/types.ts'
import { parseTodos } from '../ical/index.ts'

// An occurrence of a repeating task, as list_tasks prints its id.
const OCCURRENCE_ID_RE = /^(.+)#(\d{4}-\d{2}-\d{2})$/u

export interface Located {
  list: CalendarSummary
  object: CalendarObject
}

// Every task object of every list, by the UIDs it holds. A list that cannot be
// read is left out and named in the result.
export interface TaskIndex {
  failed: CalendarSummary[]
  find: (uid: string) => Promise<Located[]>
  // A list written to is read again before the next id is looked up.
  markStale: (list: CalendarSummary) => void
}

export const loadTaskIndex = async (
  fetchTasks: (params: FetchTasksParams) => Promise<CalendarObject[]>,
  token: string,
  lists: CalendarSummary[]
): Promise<TaskIndex> => {
  const byList = new Map<string, Located[]>()
  const stale = new Set<CalendarSummary>()
  const failed: CalendarSummary[] = []
  const read = async (list: CalendarSummary): Promise<boolean> => {
    try {
      const objects = await fetchTasks({ calendarUrl: list.url, token })
      byList.set(
        list.url,
        objects.map((object) => ({ list, object }))
      )
      return true
    } catch {
      return false
    }
  }
  await Promise.all(
    lists.map(async (list) => {
      if (!(await read(list))) {
        failed.push(list)
      }
    })
  )
  return {
    failed,
    find: async (uid) => {
      // A list that cannot be read again keeps what was read before: a write
      // to an object changed since fails on its ETag rather than going astray.
      await Promise.all(
        [...stale].map(async (list) => {
          if (await read(list)) {
            stale.delete(list)
          }
        })
      )
      return [...byList.values()].flatMap((located) =>
        located.filter(({ object }) => parseTodos(object.data).some((t) => t.uid === uid)).slice(0, 1)
      )
    },
    markStale: (list) => {
      stale.add(list)
    },
  }
}

export interface Target {
  // The occurrence's date, for an id that names one.
  date?: string
  located: Located[]
  uid: string
}

// The task an id names: a task with that UID (a one-off task, a repeating
// one, or the completed copy of an occurrence), else the occurrence of a
// repeating task.
export const resolveTaskId = async (index: TaskIndex, id: string): Promise<Target> => {
  const exact = await index.find(id)
  const occurrence = OCCURRENCE_ID_RE.exec(id)
  if (exact.length > 0 || !occurrence) {
    return { located: exact, uid: id }
  }
  const [, uid = '', date = ''] = occurrence
  return { date, located: await index.find(uid), uid }
}
