import { describe, expect, test } from 'bun:test'

import { type PutEventParams } from '../caldav/client.ts'
import { type CalendarSummary } from '../caldav/types.ts'
import { parseTodos } from '../ical/index.ts'
import { type EmailSourceRecord } from '../jmap/index.ts'
import {
  type CreateTaskArgs,
  type CreateTaskDeps,
  createTask,
  createTaskInput,
  defaultTaskList,
} from './create-task.ts'

const DEFAULT: CalendarSummary = {
  components: ['VEVENT', 'VTODO'],
  displayName: 'Personal',
  url: 'https://m/dav/cal/u/default/',
}
const WORK_CAL: CalendarSummary = {
  components: ['VEVENT', 'VTODO'],
  displayName: 'Work',
  url: 'https://m/dav/cal/u/work/',
}
const REMINDERS: CalendarSummary = { components: ['VTODO'], displayName: 'Reminders', url: 'https://m/dav/cal/u/rem/' }
const SHOPPING: CalendarSummary = { components: ['VTODO'], displayName: 'Shopping', url: 'https://m/dav/cal/u/shop/' }

const NOW = new Date('2026-12-07T14:00:00Z')

const INVOICE: EmailSourceRecord = {
  from: [{ email: 'billing@example.com', name: 'Example Billing' }],
  id: 'Minvoice',
  messageId: ['inv-1@billing.example.com'],
  receivedAt: '2026-12-06T23:30:00Z',
  subject: 'Invoice 2026-118',
}

const makeDeps = (
  lists: CalendarSummary[],
  puts: PutEventParams[],
  emails: EmailSourceRecord[] = []
): CreateTaskDeps => ({
  emailSource: (_token, id) => Promise.resolve(emails.find((e) => e.id === id) ?? null),
  listTaskLists: () => Promise.resolve(lists),
  putTask: (p) => {
    puts.push(p)
    return Promise.resolve()
  },
  resolveTimeZone: () => Promise.resolve('Europe/Berlin'),
})

const run = async (args: Partial<CreateTaskArgs>, deps: CreateTaskDeps) => {
  const result = await createTask(deps, {
    args: createTaskInput.parse({ title: 'Pay the invoice', ...args }),
    now: NOW,
    token: 'tok',
  })
  return { isError: result.isError === true, text: result.content[0]?.text ?? '' }
}

describe('createTaskInput', () => {
  test('takes a date or a date-time for due, and a date-time for remindAt', () => {
    expect(createTaskInput.safeParse({ due: '2026-12-11', title: 't' }).success).toBe(true)
    expect(createTaskInput.safeParse({ due: '2026-12-11T09:00:00', title: 't' }).success).toBe(true)
    expect(createTaskInput.safeParse({ remindAt: '2026-12-11', title: 't' }).success).toBe(false)
    expect(createTaskInput.safeParse({ priority: 'urgent', title: 't' }).success).toBe(false)
    expect(createTaskInput.safeParse({ title: '  ' }).success).toBe(false)
  })
})

describe('defaultTaskList', () => {
  test('the only task-only list, else the default calendar', () => {
    expect(defaultTaskList([WORK_CAL, DEFAULT, REMINDERS])).toBe(REMINDERS)
    expect(defaultTaskList([WORK_CAL, DEFAULT, REMINDERS, SHOPPING])).toBe(DEFAULT)
    expect(defaultTaskList([WORK_CAL, DEFAULT])).toBe(DEFAULT)
    expect(defaultTaskList([SHOPPING, REMINDERS])).toBe(SHOPPING)
    expect(defaultTaskList([])).toBeUndefined()
  })
})

describe('createTask', () => {
  test('writes the task with its fields on the default list, and names the list', async () => {
    const puts: PutEventParams[] = []
    const { isError, text } = await run(
      { due: '2026-12-11T17:00:00', notes: 'Bank transfer', priority: 'high', remindAt: '2026-12-11T09:00:00' },
      makeDeps([DEFAULT, REMINDERS], puts)
    )
    expect(isError).toBe(false)
    expect(puts).toHaveLength(1)
    expect(puts[0]?.calendarUrl).toBe(REMINDERS.url)
    const ical = puts[0]?.ical ?? ''
    expect(ical).toContain('DUE;TZID=Europe/Berlin:20261211T170000')
    // 09:00 in Berlin is 08:00 UTC.
    expect(ical).toContain('TRIGGER;VALUE=DATE-TIME:20261211T080000Z')
    const [todo] = parseTodos(ical)
    expect(todo).toMatchObject({ description: 'Bank transfer', priority: 1, title: 'Pay the invoice' })
    expect(text).toContain('Task "Pay the invoice" added to the list Reminders.')
    expect(text).toContain('due: 2026-12-11T17:00:00 (Europe/Berlin)')
    expect(text).toContain('alert: 2026-12-11T09:00:00 (Europe/Berlin)\n')
    expect(text).toContain('priority: high')
    expect(text).toContain(`id: ${todo?.uid}`)
  })

  test('a due date stays a date; a date-time with an offset keeps its instant', async () => {
    const puts: PutEventParams[] = []
    await run({ due: '2026-12-11' }, makeDeps([DEFAULT], puts))
    expect(puts[0]?.ical).toContain('DUE;VALUE=DATE:20261211')
    await run({ due: '2026-12-11T09:00:00Z' }, makeDeps([DEFAULT], puts))
    expect(puts[1]?.ical).toContain('DUE;TZID=Europe/Berlin:20261211T100000')
  })

  test('a list by name, in any case', async () => {
    const puts: PutEventParams[] = []
    const { text } = await run({ list: 'shopping' }, makeDeps([DEFAULT, REMINDERS, SHOPPING], puts))
    expect(puts[0]?.calendarUrl).toBe(SHOPPING.url)
    expect(text).toContain('added to the list Shopping.')
  })

  test('a task-only list that shares a calendar’s name is the one picked', async () => {
    const puts: PutEventParams[] = []
    const workList: CalendarSummary = {
      components: ['VTODO'],
      displayName: 'Work',
      url: 'https://m/dav/cal/u/worklist/',
    }
    await run({ list: 'Work' }, makeDeps([DEFAULT, WORK_CAL, workList], puts))
    expect(puts[0]?.calendarUrl).toBe(workList.url)
  })

  test('a list that does not exist fails, names the task lists and creates nothing', async () => {
    const puts: PutEventParams[] = []
    const { isError, text } = await run({ list: 'Groceries' }, makeDeps([DEFAULT, SHOPPING], puts))
    expect(isError).toBe(true)
    expect(text).toContain('No task list named "Groceries". Nothing was created.')
    expect(text).toContain(`Shopping — ${SHOPPING.url}`)
    expect(text).toContain(`Personal — ${DEFAULT.url}`)
    expect(puts).toEqual([])
  })

  test('an account with no task lists gets an error and nothing is written', async () => {
    const puts: PutEventParams[] = []
    const { isError, text } = await run({}, makeDeps([], puts))
    expect(isError).toBe(true)
    expect(text).toContain('Nothing was created.')
    expect(puts).toEqual([])
  })

  test('from an email: the message: URL, the email id and a line in the notes', async () => {
    const puts: PutEventParams[] = []
    const { text } = await run(
      { fromEmail: 'Minvoice', notes: 'Pay by transfer' },
      makeDeps([DEFAULT], puts, [INVOICE])
    )
    const ical = puts[0]?.ical ?? ''
    expect(ical).toContain('URL:message:%3Cinv-1@billing.example.com%3E')
    expect(ical).toContain('X-JMAP-EMAIL-ID:Minvoice')
    // Received 00:30 on the 7th in Berlin.
    expect(parseTodos(ical)[0]?.description).toBe(
      'Pay by transfer\n\nFrom Example Billing <billing@example.com>: Invoice 2026-118 (2026-12-07)'
    )
    expect(text).toContain('email: Minvoice')
  })

  test('an email with no Message-ID still gets its id and notes line, with no URL', async () => {
    const puts: PutEventParams[] = []
    await run({ fromEmail: 'Mx' }, makeDeps([DEFAULT], puts, [{ id: 'Mx', messageId: null, subject: 'Hi' }]))
    const ical = puts[0]?.ical ?? ''
    expect(ical).not.toContain('URL:')
    expect(ical).toContain('X-JMAP-EMAIL-ID:Mx')
    expect(parseTodos(ical)[0]?.description).toBe('From unknown sender: Hi')
  })

  test('an unknown email id fails and creates nothing', async () => {
    const puts: PutEventParams[] = []
    const { isError, text } = await run({ fromEmail: 'Mnope' }, makeDeps([DEFAULT], puts))
    expect(isError).toBe(true)
    expect(text).toContain('No message with id Mnope. Nothing was created.')
    expect(puts).toEqual([])
  })

  test('an alert time already passed is said so', async () => {
    const puts: PutEventParams[] = []
    const { text } = await run({ remindAt: '2026-12-01T09:00:00' }, makeDeps([DEFAULT], puts))
    expect(text).toContain('already passed, so it will not alert')
  })
})
