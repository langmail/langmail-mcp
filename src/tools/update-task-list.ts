// update_task_list tool — renames and/or recolors one of the principal's task
// lists (a CalDAV collection that holds VTODOs, caldav/client.ts holdsTasks)
// with the same PROPPATCH of `displayname` and `calendar-color` as
// update_calendar.
//
// A task list that holds only tasks is not a calendar, so update_calendar never
// sees it. The default calendar holds tasks too in most accounts: it is then
// both, and renaming it here renames the calendar, which the result says. The
// list is picked by its name or URL among the task lists only, so a "Work"
// calendar next to a "Work" task list is never touched by a call meant for the
// list.
//
// Like the other CalDAV tools, the logic sits behind a `Deps` interface so it
// unit-tests without live Stalwart; `makeLiveDeps` wires tsdav in.

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import {
  type CalDavConfig,
  fetchCollections,
  holdsEvents,
  holdsTasks,
  type UpdateCalendarParams,
  updateCalendar as updateCollection,
} from '../caldav/client.ts'
import { type CalendarSummary } from '../caldav/types.ts'
import { ACCOUNT_WRITE } from './annotations.ts'
import {
  calendarLabel,
  matchCalendars,
  normalizeCalendarName,
  type ResolvedCalendar,
  resolveCalendar,
} from './calendar-lookup.ts'
import { colorSchema } from './create-calendar.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'

const updateTaskListShape = {
  color: colorSchema.optional().describe('New color as a hex value, e.g. "#D83B2E". Omit to keep the current color.'),
  list: z
    .string()
    .trim()
    .min(1)
    .describe(
      'The task list to change: its current name (any case, e.g. "Errands"), as list_tasks shows it after ' +
        '"list:", or the URL a list_tasks or update_task_list error printed for it. Use the URL when two task ' +
        'lists share a name.'
    ),
  name: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('New name; must differ from every other task list’s name. Omit to keep the current name.'),
}

export const updateTaskListInput = z.object(updateTaskListShape)

export type UpdateTaskListArgs = z.infer<typeof updateTaskListInput>

export interface UpdateTaskListDeps {
  // Every collection, calendars and task lists alike.
  listCollections: (token: string) => Promise<CalendarSummary[]>
  updateCollection: (params: UpdateCalendarParams) => Promise<void>
}

export interface UpdateTaskListContext {
  args: UpdateTaskListArgs
  token: string
}

const NOTHING = 'Nothing was changed.'

const describeChanges = (args: UpdateTaskListArgs): string =>
  [
    ...(args.name === undefined ? [] : [`name → "${args.name}"`]),
    ...(args.color === undefined ? [] : [`color → ${args.color}`]),
  ].join(', ')

const sameName = (a: CalendarSummary, name: string): boolean =>
  normalizeCalendarName(a.displayName) === normalizeCalendarName(name)

// Why the new name cannot be taken, or null when it can.
const nameTaken = (collections: CalendarSummary[], target: CalendarSummary, name: string): ToolResult | null => {
  const others = collections.filter((c) => c.url !== target.url && sameName(c, name))
  const list = others.find(holdsTasks)
  if (list) {
    return errorResult(
      `Another task list is already named "${list.displayName}" (${list.url}). ${NOTHING} Pick a different ` +
        'name, or rename that task list first with update_task_list.'
    )
  }
  // A list that is also a calendar must not take a calendar's name either:
  // that would make every later update_calendar call by that name ambiguous.
  const calendar = holdsEvents(target) ? others.find(holdsEvents) : undefined
  if (calendar) {
    return errorResult(
      `The task list "${calendarLabel(target)}" is also a calendar, and a calendar is already named ` +
        `"${calendar.displayName}" (${calendar.url}). ${NOTHING} Pick a different name, or rename that calendar ` +
        'first with update_calendar.'
    )
  }
  return null
}

// A calendar can hold tasks too (Stalwart's calendars declare both), so a
// "Work" calendar and a task app's "Work" list are both task lists. Asked for
// the list, the user means the one that holds only tasks, so a name that
// matches several picks it when it is the only such one.
const resolveTaskList = (taskLists: CalendarSummary[], ref: string): ResolvedCalendar => {
  const matches = matchCalendars(taskLists, ref)
  const tasksOnly = matches.filter((c) => !holdsEvents(c))
  const [only] = tasksOnly
  if (matches.length > 1 && only && tasksOnly.length === 1) {
    return { calendar: only, ok: true }
  }
  return resolveCalendar(taskLists, ref, {
    argName: 'list',
    none: 'This account has no task lists. Task lists come from a task app synced with the account, such as Apple Reminders or Tasks.org.',
    nothingDone: NOTHING,
    noun: 'task list',
  })
}

export const updateTaskList = async (deps: UpdateTaskListDeps, ctx: UpdateTaskListContext): Promise<ToolResult> => {
  const { args, token } = ctx
  if (args.name === undefined && args.color === undefined) {
    return errorResult('Nothing to change. Pass name, color, or both.')
  }

  const collections = await deps.listCollections(token)
  const taskLists = collections.filter(holdsTasks)
  const resolved = resolveTaskList(taskLists, args.list)
  if (!resolved.ok) {
    // A calendar that holds only events is no task list; point at its tool.
    const [calendar] = matchCalendars(
      collections.filter((c) => !holdsTasks(c)),
      args.list
    )
    if (!calendar) {
      return resolved.error
    }
    const [miss] = resolved.error.content
    return errorResult(
      `${miss?.text ?? ''}\n"${calendarLabel(calendar)}" is a calendar, not a task list: rename or recolor it ` +
        'with update_calendar.'
    )
  }
  const target = resolved.calendar

  if (args.name !== undefined) {
    const taken = nameTaken(collections, target, args.name)
    if (taken) {
      return taken
    }
  }

  try {
    await deps.updateCollection({ color: args.color, name: args.name, token, url: target.url })
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    // PROPPATCH is all-or-nothing (RFC 4918 §9.2), so a refusal changed nothing.
    return errorResult(
      `Could not update task list "${calendarLabel(target)}": ${reason}. ${NOTHING} The task list may be ` +
        'read-only for this account, such as a list someone else shares with it.'
    )
  }

  const alsoCalendar = holdsEvents(target)
    ? `\nIt is also the calendar "${calendarLabel(target)}", which changed with it.`
    : ''
  return textResult(
    `Task list "${calendarLabel(target)}" updated: ${describeChanges(args)}.\nlistUrl: ${target.url}${alsoCalendar}`
  )
}

// --- live-deps wiring ----------------------------------------------------

export const makeLiveDeps = (cfg: CalDavConfig): UpdateTaskListDeps => ({
  listCollections: (token) => fetchCollections(cfg, token),
  updateCollection: (params) => updateCollection(cfg, params),
})

// --- MCP registration ----------------------------------------------------

export const registerUpdateTaskList = (
  server: McpServer,
  deps: UpdateTaskListDeps,
  // Bearer threaded per request — see mcp/handler.ts.
  getToken: () => string
): void => {
  server.registerTool(
    'update_task_list',
    {
      annotations: ACCOUNT_WRITE,
      description:
        'Renames or recolors one of the user’s task lists — a list in their task or reminders app, such as ' +
        '"Errands" or "Groceries" — the list itself, not a task on it. Use this when the user wants to rename ' +
        'a task list or change its color; name the list the way list_tasks shows it, or by its URL. Returns ' +
        'the changes made and the list’s URL; when no task list matches, the error lists every task list with ' +
        'its URL, and nothing is changed. A task list is not a calendar: to rename or recolor a calendar, use ' +
        'update_calendar, even when a task list has the same name. Safe to re-run.',
      inputSchema: z.object(updateTaskListShape),
      title: 'Update task list',
    },
    (args) => {
      const parsed = updateTaskListInput.parse(args)
      return updateTaskList(deps, { args: parsed, token: getToken() })
    }
  )
}
