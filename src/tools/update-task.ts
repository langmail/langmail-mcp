// update_task tool — changes one of the user's tasks (a VTODO) by the id
// list_tasks prints: its title, due date, notes, priority or alert, and moves
// it to another task list. What is written is caldav/task-update.ts: only the
// properties the call names change. A move is a WebDAV MOVE (caldav/client.ts
// moveEvent), so the stored task goes over byte for byte.
//
// A task is not a calendar event (update_calendar_event); the descriptions
// point at each other.
//
// Logic sits behind a `Deps` interface so it unit-tests without live Stalwart;
// `makeLiveDeps` wires tsdav in.

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { type AccountTimeZoneResolver } from '../caldav/account-settings.ts'
import {
  type CalDavConfig,
  type FetchTasksParams,
  fetchTaskLists,
  fetchTasks,
  type MoveEventOutcome,
  type MoveEventParams,
  moveEvent,
  type UpdateEventParams,
  updateEvent,
  withTrailingSlash,
} from '../caldav/client.ts'
import { planUpdate, type TaskChanges, type UpdateOutcome } from '../caldav/task-update.ts'
import { taskEntries } from '../caldav/tasks.ts'
import {
  dateTimeWithOptionalOffsetSchema,
  isDateOnly,
  resolveInputDateTime,
  toWallClockIso,
  UTC_TIME_ZONE,
} from '../caldav/timezone.ts'
import { type CalendarObject, type CalendarSummary } from '../caldav/types.ts'
import { type TodoDue } from '../caldav/vtodo.ts'
import { parseTodos } from '../ical/index.ts'
import { ACCOUNT_WRITE } from './annotations.ts'
import { calendarLabel, resolveTaskList } from './calendar-lookup.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'
import { type Located, loadTaskIndex, resolveTaskId, type Target } from './task-lookup.ts'

const NONE = 'none'
const PRIORITY = { high: 1, low: 9, medium: 5 } as const
const NOTHING = 'Nothing was changed.'

export const updateTaskInput = z.object({
  due: z
    .union([z.literal(NONE), z.iso.date(), dateTimeWithOptionalOffsetSchema], {
      error:
        'Expected "none", a date (2026-12-14) for a task due that day, or a date-time with seconds ' +
        '(2026-12-14T17:00:00, optionally with Z or an offset like +01:00).',
    })
    .optional()
    .describe(
      'The new due date: a date (2026-12-14) for a day, or a date-time with seconds (2026-12-14T09:00:00) for a time, ' +
        'read in the user’s time zone unless it carries an offset. "none" removes the due date. Omit to keep it.'
    ),
  id: z
    .string()
    .trim()
    .min(1)
    .describe(
      'The task’s id, as list_tasks prints it. For an open repeating task (an id ending in #<date>) the ' +
        'change applies to the whole series; a completed occurrence’s id changes only that record.'
    ),
  list: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'Move the task to this task list, by its name (any case, e.g. "Work") or the URL an error printed for it. ' +
        'A list is never created.'
    ),
  notes: z
    .string()
    .max(5000)
    .optional()
    .describe('The new notes, replacing the old ones; "" clears them. Omit to keep them.'),
  priority: z
    .enum(['high', 'medium', 'low', NONE])
    .optional()
    .describe('The new priority; "none" removes it. Omit to keep it.'),
  remindAt: z
    .union([z.literal(NONE), dateTimeWithOptionalOffsetSchema], {
      error: 'Expected "none" or a date-time with seconds (2026-12-14T09:00:00, optionally with Z or an offset).',
    })
    .optional()
    .describe(
      'When the task app should alert the user, as a date-time with seconds (2026-12-14T09:00:00) read in the ' +
        'user’s time zone unless it carries ' +
        'an offset. It replaces the task’s alerts; "none" removes them. Omit to keep them.'
    ),
  title: z.string().trim().min(1).max(200).optional().describe('The new title. Omit to keep it.'),
})

export type UpdateTaskArgs = z.infer<typeof updateTaskInput>

export interface UpdateTaskDeps {
  fetchTasks: (params: FetchTasksParams) => Promise<CalendarObject[]>
  listTaskLists: (token: string) => Promise<CalendarSummary[]>
  moveTask: (params: MoveEventParams) => Promise<MoveEventOutcome>
  // The account's preferred zone, or null when none is set (then UTC).
  resolveTimeZone: AccountTimeZoneResolver
  // Rewrites a stored object under its ETag.
  updateTask: (params: UpdateEventParams) => Promise<void>
}

export interface UpdateTaskContext {
  args: UpdateTaskArgs
  // Injectable for tests; the registration passes the wall clock.
  now?: Date
  token: string
}

const FIELDS = ['title', 'due', 'notes', 'priority', 'remindAt', 'list'] as const

// Whether the call changes the task itself, not only its list.
const changesFields = (args: UpdateTaskArgs): boolean => FIELDS.some((f) => f !== 'list' && args[f] !== undefined)

const formatWall = (at: Date, timeZone: string): string => `${toWallClockIso(at, timeZone)} (${timeZone})`

const changesOf = (args: UpdateTaskArgs, timeZone: string): TaskChanges => {
  const due = (value: string): TodoDue =>
    isDateOnly(value) ? { date: value } : { at: resolveInputDateTime(value, timeZone, false), timeZone }
  return {
    ...(args.title === undefined ? {} : { title: args.title }),
    ...(args.notes === undefined ? {} : { notes: args.notes }),
    ...(args.priority === undefined ? {} : { priority: args.priority === NONE ? null : PRIORITY[args.priority] }),
    ...(args.due === undefined ? {} : { due: args.due === NONE ? null : due(args.due) }),
    ...(args.remindAt === undefined
      ? {}
      : { alertAt: args.remindAt === NONE ? null : resolveInputDateTime(args.remindAt, timeZone, false) }),
  }
}

const named = (id: string, title?: string): string => (title ? `${id} "${title}"` : id)

const refusal = (id: string, outcome: Exclude<UpdateOutcome, { kind: 'changed' }>): string => {
  switch (outcome.kind) {
    case 'not-found':
      return `No task with id ${id}. ${NOTHING} Use list_tasks to find the task’s id.`
    case 'assigned':
      return (
        `The task ${named(id, outcome.title)} is assigned (it has an organizer or attendees), and changing it ` +
        `could send mail. ${NOTHING} The user can change it in their task app.`
      )
    case 'relative-alarm':
      return (
        `The task ${named(id, outcome.title)} has an alert set relative to its due date, which would be left ` +
        `with nothing to go by. ${NOTHING} Pass remindAt too: a time for the alert, or "none".`
      )
    default: {
      const why = {
        overrides: 'some of its occurrences were changed or skipped on their own',
        remove: 'a repeating task needs a date to repeat from',
        rule: 'its repeat rule fixes the days it falls on',
        until: 'its repeat rule ends on a fixed date',
      }[outcome.reason]
      return (
        `The due date of the repeating task ${named(id, outcome.title)} cannot be changed here: ${why}. ` +
        `${NOTHING} The user can change it in their task app.`
      )
    }
  }
}

// The id of a repeating task's open occurrence after its due date moved: the
// date in it moved too, and complete_tasks takes only the open occurrence's id.
const idAfter = (ical: string, uid: string, id: string, timeZone: string): string =>
  taskEntries(parseTodos(ical), 'open', timeZone).find((e) => e.id.startsWith(`${uid}#`))?.id ?? id

// The last path segment, verbatim, as move_calendar_events keeps it.
const resourceName = (url: string): string => url.slice(url.lastIndexOf('/') + 1)

const moveRefusal = (outcome: Exclude<MoveEventOutcome, { kind: 'moved' }>, dest: CalendarSummary): string => {
  switch (outcome.kind) {
    case 'uidConflict':
      return `the list ${calendarLabel(dest)} already holds a task with this id`
    case 'nameConflict':
      return `the list ${calendarLabel(dest)} already has a task stored under the same name`
    case 'forbidden':
      return `this account may not move tasks to the list ${calendarLabel(dest)}`
    default:
      return outcome.status === 0 ? 'the server gave no answer' : `the server answered HTTP ${outcome.status}`
  }
}

type Moved = { kind: 'moved' } | { kind: 'same' } | { kind: 'refused'; reason: string } | { kind: 'unknown' }

const move = async (deps: UpdateTaskDeps, token: string, located: Located, dest: CalendarSummary): Promise<Moved> => {
  if (withTrailingSlash(located.list.url) === withTrailingSlash(dest.url)) {
    return { kind: 'same' }
  }
  try {
    const outcome = await deps.moveTask({
      destination: `${withTrailingSlash(dest.url)}${resourceName(located.object.url)}`,
      token,
      url: located.object.url,
    })
    return outcome.kind === 'moved' ? outcome : { kind: 'refused', reason: moveRefusal(outcome, dest) }
  } catch {
    // The exchange broke off, possibly after the server moved it.
    return { kind: 'unknown' }
  }
}

interface Written {
  alerts: Date[]
  // The id list_tasks prints for the task afterwards.
  id: string
  located: Located
  moved?: Moved
  title: string
}

const resultText = (
  args: UpdateTaskArgs,
  w: Written,
  dest: CalendarSummary | undefined,
  ctx: { now: Date; timeZone: string }
): string => {
  const { timeZone } = ctx
  const fieldsChanged = changesFields(args)
  const moved = w.moved
  const head = (() => {
    const where = calendarLabel(w.located.list)
    if (!(moved && dest)) {
      return `Task "${w.title}" updated in the list ${where}.`
    }
    const verb = fieldsChanged ? 'updated' : 'left as it was'
    switch (moved.kind) {
      case 'moved':
        return `Task "${w.title}" ${fieldsChanged ? 'updated and ' : ''}moved from ${where} to the list ${calendarLabel(dest)}.`
      case 'same':
        return `Task "${w.title}" ${verb}; it is in the list ${where} already.`
      case 'refused':
        return `Task "${w.title}" ${verb}, but not moved to ${calendarLabel(dest)}: ${moved.reason}. It is still in the list ${where}.`
      default:
        return (
          `Task "${w.title}" ${verb}, but the move to ${calendarLabel(dest)} broke off and may or may not have ` +
          'happened; check with list_tasks before trying again.'
        )
    }
  })()
  const lines = [head]
  if (args.title !== undefined) {
    lines.push(`title: ${args.title}`)
  }
  if (args.due !== undefined) {
    lines.push(
      `due: ${args.due === NONE || isDateOnly(args.due) ? args.due : formatWall(resolveInputDateTime(args.due, timeZone, false), timeZone)}`
    )
  }
  if (args.priority !== undefined) {
    lines.push(`priority: ${args.priority}`)
  }
  if (args.notes !== undefined) {
    lines.push(args.notes ? 'notes: replaced' : 'notes: cleared')
  }
  if (args.remindAt !== undefined || (args.due !== undefined && w.alerts.length > 0)) {
    const kept = args.remindAt === undefined ? ' (unchanged; pass remindAt to move it)' : ''
    const alerts = w.alerts.map((at) => {
      const past = at.getTime() <= ctx.now.getTime() ? ' — already passed, so it will not alert' : ''
      return `${formatWall(at, timeZone)}${past}${kept}`
    })
    lines.push(`alert: ${alerts.length > 0 ? alerts.join(', ') : 'none'}`)
  }
  lines.push(w.id === args.id ? `id: ${w.id}` : `id: ${w.id} (its next occurrence moved, so this is its id now)`)
  return lines.join('\n')
}

// The one stored task an id names, or the error to return.
const findTask = async (
  deps: UpdateTaskDeps,
  token: string,
  lists: CalendarSummary[],
  id: string
): Promise<{ error: ToolResult } | { located: Located; target: Target }> => {
  const index = await loadTaskIndex(deps.fetchTasks, token, lists)
  if (index.failed.length === lists.length) {
    return { error: errorResult('None of the task lists could be read. Nothing was changed; try again.') }
  }
  const target = await resolveTaskId(index, id)
  const [located, ...more] = target.located
  if (!located) {
    const unread =
      index.failed.length > 0
        ? ` The task list(s) ${index.failed.map(calendarLabel).join(', ')} could not be read; it may be there.`
        : ''
    return { error: errorResult(`${refusal(id, { kind: 'not-found' })}${unread}`) }
  }
  if (more.length > 0) {
    return {
      error: errorResult(
        `A task with id ${id} is in more than one list (${target.located.map((l) => calendarLabel(l.list)).join(', ')}). ` +
          `${NOTHING} The user can change it in their task app.`
      ),
    }
  }
  return { located, target }
}

// Writes the patched object back under its ETag; false when the server refused.
const put = async (deps: UpdateTaskDeps, token: string, located: Located, ical: string): Promise<boolean> => {
  try {
    await deps.updateTask({
      ical,
      token,
      url: located.object.url,
      ...(located.object.etag ? { etag: located.object.etag } : {}),
    })
    return true
  } catch {
    return false
  }
}

export const updateTask = async (deps: UpdateTaskDeps, ctx: UpdateTaskContext): Promise<ToolResult> => {
  const { args, token } = ctx
  if (!FIELDS.some((f) => args[f] !== undefined)) {
    return errorResult(`Pass at least one of ${FIELDS.join(', ')} to change. ${NOTHING}`)
  }
  const [lists, zone] = await Promise.all([deps.listTaskLists(token), deps.resolveTimeZone(token)])
  const timeZone = zone ?? UTC_TIME_ZONE
  if (lists.length === 0) {
    return errorResult(`This account has no task lists, so there is no task to change. ${NOTHING}`)
  }
  const destination = args.list === undefined ? undefined : resolveTaskList(lists, args.list, NOTHING)
  if (destination && !destination.ok) {
    return destination.error
  }
  const dest = destination?.calendar
  const found = await findTask(deps, token, lists, args.id)
  if ('error' in found) {
    return found.error
  }
  const { located, target } = found
  const now = ctx.now ?? new Date()
  const plan = planUpdate({
    changes: changesOf(args, timeZone),
    ical: located.object.data,
    now,
    timeZone,
    uid: target.uid,
  })
  if (plan.outcome.kind !== 'changed') {
    return errorResult(refusal(args.id, plan.outcome))
  }
  const fieldsChanged = changesFields(args)
  if (fieldsChanged && !(await put(deps, token, located, plan.update ?? ''))) {
    return errorResult('The server refused the change, or the task changed meanwhile. Nothing was changed; try again.')
  }
  const moved = dest ? await move(deps, token, located, dest) : undefined
  const written: Written = {
    alerts: plan.outcome.alerts,
    id: args.due === undefined ? args.id : idAfter(plan.update ?? '', target.uid, args.id, timeZone),
    located,
    title: plan.outcome.title,
    ...(moved ? { moved } : {}),
  }
  const text = resultText(args, written, dest, { now, timeZone })
  // A call that only moved the task, and did not move it, changed nothing.
  const notMoved = moved?.kind === 'refused' || moved?.kind === 'unknown'
  return !fieldsChanged && notMoved ? errorResult(text) : textResult(text)
}

// --- live-deps wiring ----------------------------------------------------

export const makeLiveDeps = (cfg: CalDavConfig, resolveTimeZone: AccountTimeZoneResolver): UpdateTaskDeps => ({
  fetchTasks: (params) => fetchTasks(cfg, params),
  listTaskLists: (token) => fetchTaskLists(cfg, token),
  moveTask: (params) => moveEvent(cfg, params),
  resolveTimeZone,
  updateTask: (params) => updateEvent(cfg, params),
})

// --- MCP registration ----------------------------------------------------

export const registerUpdateTask = (
  server: McpServer,
  deps: UpdateTaskDeps,
  // Bearer threaded per request — see mcp/handler.ts.
  getToken: () => string
): void => {
  server.registerTool(
    'update_task',
    {
      annotations: ACCOUNT_WRITE,
      description:
        'Change one of the user’s tasks, the items in their task or reminders app (Apple Reminders, Tasks.org, ' +
        'Thunderbird and other CalDAV task apps): its title, due date, notes, priority or alert, or move it to ' +
        'another task list. Use it for "push the dentist call to next Monday", "make that high priority", ' +
        '"move it to my Work list", "drop the due date". Takes the id list_tasks prints, so call list_tasks ' +
        'first to find it. Pass only what changes: everything else on the task stays as it is. due, priority ' +
        'and remindAt take "none" to remove them, and notes: "" clears the notes. For a repeating task the ' +
        'change applies to the whole series. The result names what changed and the list the task is in. To ' +
        'tick a task off, use complete_tasks. Something on the calendar, such as an appointment, is a calendar ' +
        'event: change it with update_calendar_event. Nobody is notified.',
      inputSchema: updateTaskInput,
      title: 'Update task',
    },
    (args) => updateTask(deps, { args: updateTaskInput.parse(args), token: getToken() })
  )
}
