import { describe, expect, test } from 'bun:test'

import { type UpdateCalendarParams } from '../caldav/client.ts'
import { type CalendarSummary } from '../caldav/types.ts'
import { updateTaskList, updateTaskListInput } from './update-task-list.ts'

const ERRANDS: CalendarSummary = { components: ['VTODO'], displayName: 'Errands', url: 'https://m/dav/cal/u/errands/' }
const WORK_LIST: CalendarSummary = { components: ['VTODO'], displayName: 'Work', url: 'https://m/dav/cal/u/work-list/' }
const WORK_CAL: CalendarSummary = { components: ['VEVENT'], displayName: 'Work', url: 'https://m/dav/cal/u/work-cal/' }
const HOLIDAYS: CalendarSummary = { components: ['VEVENT'], displayName: 'Holidays', url: 'https://m/dav/cal/u/hol/' }
// The default calendar, which declares no component set and so holds both.
const PERSONAL: CalendarSummary = { displayName: 'Personal', url: 'https://m/dav/cal/u/default/' }

const ALL = [ERRANDS, WORK_LIST, WORK_CAL, HOLIDAYS, PERSONAL]

const makeDeps = (collections: CalendarSummary[], captured: UpdateCalendarParams[] = []) => ({
  listCollections: () => Promise.resolve(collections),
  updateCollection: (p: UpdateCalendarParams) => {
    captured.push(p)
    return Promise.resolve()
  },
})

const text = (result: { content: { text: string }[] }): string => result.content[0]?.text ?? ''

describe('updateTaskListInput schema', () => {
  test('requires a list', () => {
    expect(updateTaskListInput.safeParse({ name: 'Shopping' }).success).toBe(false)
  })

  test('rejects a list reference or new name of only spaces', () => {
    expect(updateTaskListInput.safeParse({ list: '   ', name: 'Shopping' }).success).toBe(false)
    expect(updateTaskListInput.safeParse({ list: 'Errands', name: '  ' }).success).toBe(false)
  })

  test('rejects a malformed color', () => {
    expect(updateTaskListInput.safeParse({ color: 'red', list: 'Work' }).success).toBe(false)
  })
})

describe('updateTaskList', () => {
  test('renames a task-only list picked by its name, in any case', async () => {
    const captured: UpdateCalendarParams[] = []
    const result = await updateTaskList(makeDeps(ALL, captured), {
      args: { list: 'errands', name: 'Shopping' },
      token: 'tok',
    })

    expect(result.isError).toBeUndefined()
    expect(captured).toEqual([{ color: undefined, name: 'Shopping', token: 'tok', url: ERRANDS.url }])
    expect(text(result)).toBe(`Task list "Errands" updated: name → "Shopping".\nlistUrl: ${ERRANDS.url}`)
  })

  test('recolors the Work task list, never the Work calendar beside it', async () => {
    const captured: UpdateCalendarParams[] = []
    const result = await updateTaskList(makeDeps(ALL, captured), {
      args: { color: '#D83B2E', list: 'Work' },
      token: 'tok',
    })

    expect(result.isError).toBeUndefined()
    expect(captured).toEqual([{ color: '#D83B2E', name: undefined, token: 'tok', url: WORK_LIST.url }])
    expect(text(result)).toContain('color → #D83B2E')
    expect(text(result)).not.toContain('also the calendar')
  })

  test('a calendar that holds tasks too yields its name to the task-only list', async () => {
    // Stalwart's own calendars declare both components.
    const workBoth: CalendarSummary = { displayName: 'Work', url: 'https://m/dav/cal/u/work-both/' }
    const captured: UpdateCalendarParams[] = []
    const result = await updateTaskList(makeDeps([workBoth, WORK_LIST], captured), {
      args: { color: '#D83B2E', list: 'work' },
      token: 'tok',
    })
    expect(result.isError).toBeUndefined()
    expect(captured[0]?.url).toBe(WORK_LIST.url)
  })

  test('two lists that hold only tasks with one name still ask for the URL', async () => {
    const twin: CalendarSummary = { components: ['VTODO'], displayName: 'Work', url: 'https://m/dav/cal/u/w2/' }
    const workBoth: CalendarSummary = { displayName: 'Work', url: 'https://m/dav/cal/u/work-both/' }
    const captured: UpdateCalendarParams[] = []
    const result = await updateTaskList(makeDeps([workBoth, WORK_LIST, twin], captured), {
      args: { color: '#D83B2E', list: 'Work' },
      token: 'tok',
    })
    expect(result.isError).toBe(true)
    expect(captured).toHaveLength(0)
    expect(text(result)).toContain('3 task lists are named "Work"')
  })

  test('picks a list by URL, without the trailing slash', async () => {
    const captured: UpdateCalendarParams[] = []
    await updateTaskList(makeDeps(ALL, captured), {
      args: { list: 'https://m/dav/cal/u/errands', name: 'Shopping' },
      token: 'tok',
    })
    expect(captured[0]?.url).toBe(ERRANDS.url)
  })

  test('renames the default calendar when it holds tasks, and says it is that calendar too', async () => {
    const captured: UpdateCalendarParams[] = []
    const result = await updateTaskList(makeDeps(ALL, captured), {
      args: { list: 'Personal', name: 'Home' },
      token: 'tok',
    })

    expect(result.isError).toBeUndefined()
    expect(captured[0]?.url).toBe(PERSONAL.url)
    expect(text(result)).toContain('It is also the calendar "Personal", which changed with it.')
  })

  test('a task-only list may take a calendar’s name', async () => {
    const captured: UpdateCalendarParams[] = []
    const result = await updateTaskList(makeDeps(ALL, captured), {
      args: { list: 'Errands', name: 'holidays' },
      token: 'tok',
    })
    expect(result.isError).toBeUndefined()
    expect(captured).toHaveLength(1)
  })

  test('a task-only list may take the name of a calendar that holds tasks too', async () => {
    // Stalwart's own calendars declare no component set.
    const workBoth: CalendarSummary = { displayName: 'Work', url: 'https://m/dav/cal/u/work-both/' }
    const captured: UpdateCalendarParams[] = []
    const result = await updateTaskList(makeDeps([ERRANDS, workBoth], captured), {
      args: { list: 'Errands', name: 'Work' },
      token: 'tok',
    })
    expect(result.isError).toBeUndefined()
    expect(captured[0]?.url).toBe(ERRANDS.url)
  })

  test('a list that is also a calendar may take a task-only list’s name, but not a calendar’s', async () => {
    const captured: UpdateCalendarParams[] = []
    const ok = await updateTaskList(makeDeps(ALL, captured), {
      args: { list: 'Personal', name: 'Errands' },
      token: 'tok',
    })
    expect(ok.isError).toBeUndefined()
    const refused = await updateTaskList(makeDeps(ALL, captured), {
      args: { list: 'Personal', name: 'Work' },
      token: 'tok',
    })
    expect(refused.isError).toBe(true)
    expect(text(refused)).toContain(`a calendar is already named "Work" (${WORK_CAL.url})`)
    expect(captured).toHaveLength(1)
  })

  test('refuses a name another task list has, and changes nothing', async () => {
    const captured: UpdateCalendarParams[] = []
    const result = await updateTaskList(makeDeps(ALL, captured), {
      args: { color: '#D83B2E', list: 'Errands', name: ' WORK ' },
      token: 'tok',
    })

    expect(result.isError).toBe(true)
    expect(captured).toHaveLength(0)
    expect(text(result)).toContain(`Another task list is already named "Work" (${WORK_LIST.url}). Nothing was changed.`)
    expect(text(result)).toContain('update_task_list')
  })

  test('refuses a calendar’s name for a list that is also a calendar', async () => {
    const captured: UpdateCalendarParams[] = []
    const result = await updateTaskList(makeDeps([ERRANDS, HOLIDAYS, PERSONAL], captured), {
      args: { list: 'Personal', name: 'Holidays' },
      token: 'tok',
    })

    expect(result.isError).toBe(true)
    expect(captured).toHaveLength(0)
    expect(text(result)).toContain(`a calendar is already named "Holidays" (${HOLIDAYS.url}). Nothing was changed.`)
    expect(text(result)).toContain('update_calendar')
  })

  test('a recolor without a new name skips the name check', async () => {
    const captured: UpdateCalendarParams[] = []
    const result = await updateTaskList(makeDeps(ALL, captured), {
      args: { color: '#2E6FD8', list: 'Personal' },
      token: 'tok',
    })
    expect(result.isError).toBeUndefined()
    expect(captured).toHaveLength(1)
  })

  test('on a miss lists every task list with its URL and changes nothing', async () => {
    const captured: UpdateCalendarParams[] = []
    const result = await updateTaskList(makeDeps(ALL, captured), {
      args: { list: 'Groceries', name: 'Shopping' },
      token: 'tok',
    })

    expect(result.isError).toBe(true)
    expect(captured).toHaveLength(0)
    const msg = text(result)
    expect(msg).toContain('No task list named "Groceries". Nothing was changed.')
    expect(msg).toContain(`Errands — ${ERRANDS.url}`)
    expect(msg).toContain(`Work — ${WORK_LIST.url}`)
    expect(msg).toContain(`Personal — ${PERSONAL.url}`)
    expect(msg).not.toContain(HOLIDAYS.url)
    expect(msg).not.toContain('update_calendar')
  })

  test('a calendar that holds only events is named as one, pointing at update_calendar', async () => {
    const captured: UpdateCalendarParams[] = []
    const result = await updateTaskList(makeDeps(ALL, captured), {
      args: { color: '#2E6FD8', list: 'holidays' },
      token: 'tok',
    })

    expect(result.isError).toBe(true)
    expect(captured).toHaveLength(0)
    const msg = text(result)
    expect(msg).toContain('No task list named "holidays". Nothing was changed.')
    expect(msg).toContain(`Errands — ${ERRANDS.url}`)
    expect(msg).toContain('"Holidays" is a calendar, not a task list: rename or recolor it with update_calendar.')
  })

  test('an ambiguous list name gets no calendar hint, even when a calendar has that name too', async () => {
    const twin: CalendarSummary = { components: ['VTODO'], displayName: 'Holidays', url: 'https://m/dav/cal/u/h2/' }
    const twin2: CalendarSummary = { components: ['VTODO'], displayName: 'Holidays', url: 'https://m/dav/cal/u/h3/' }
    const result = await updateTaskList(makeDeps([HOLIDAYS, twin, twin2]), {
      args: { list: 'Holidays', name: 'Trips' },
      token: 'tok',
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('2 task lists are named "Holidays"')
    expect(text(result)).not.toContain('update_calendar')
  })

  test('an account with no task lists says where they come from', async () => {
    const result = await updateTaskList(makeDeps([HOLIDAYS]), {
      args: { list: 'Errands', name: 'Shopping' },
      token: 'tok',
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('This account has no task lists.')
  })

  test('two lists with one name ask for the URL', async () => {
    const twin: CalendarSummary = { components: ['VTODO'], displayName: 'errands', url: 'https://m/dav/cal/u/e2/' }
    const captured: UpdateCalendarParams[] = []
    const result = await updateTaskList(makeDeps([ERRANDS, twin], captured), {
      args: { list: 'Errands', name: 'Shopping' },
      token: 'tok',
    })
    expect(result.isError).toBe(true)
    expect(captured).toHaveLength(0)
    expect(text(result)).toContain('2 task lists are named "Errands"')
  })

  test('requires a name or a color', async () => {
    const captured: UpdateCalendarParams[] = []
    const result = await updateTaskList(makeDeps(ALL, captured), { args: { list: 'Errands' }, token: 'tok' })
    expect(result.isError).toBe(true)
    expect(captured).toHaveLength(0)
    expect(text(result)).toContain('Pass name, color, or both')
  })

  test('a refused PROPPATCH reports that nothing changed', async () => {
    const deps = {
      listCollections: () => Promise.resolve(ALL),
      updateCollection: () => Promise.reject(new Error('caldav PROPPATCH returned 403')),
    }
    const result = await updateTaskList(deps, { args: { list: 'Errands', name: 'Shopping' }, token: 'tok' })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(
      'Could not update task list "Errands": caldav PROPPATCH returned 403. Nothing was changed.'
    )
  })
})
