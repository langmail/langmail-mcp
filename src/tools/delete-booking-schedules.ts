// delete_booking_schedules tool — removes booking schedules by name: the
// ones no page uses, such as leftovers from the web interface or from
// before update_booking_pages removed the schedules it frees. A schedule a
// page uses, and the default schedule, are refused, never removed. A removed
// schedule's date overrides and time off go with it. Offered only when the
// server has booking (mcp/handler.ts).

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { type BookingSchedule } from '../jmap/index.ts'
import { ACCOUNT_DESTRUCTIVE } from './annotations.ts'
import { type BookingDeps, formatSchedule, listSchedules, MAX_SCHEDULES, scheduleUsers } from './booking-common.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'

const deleteBookingSchedulesShape = {
  schedules: z
    .array(z.string().trim().min(1))
    .min(1)
    .max(MAX_SCHEDULES)
    .describe('The schedules to remove: each one’s name (any case), as list_booking_pages prints it.'),
}

const deleteBookingSchedulesInput = z.object(deleteBookingSchedulesShape)
type DeleteBookingSchedulesArgs = z.infer<typeof deleteBookingSchedulesInput>

// What goes with a schedule besides its weekly hours.
const extras = (schedule: BookingSchedule): string => {
  const parts = [
    schedule.dateOverrides ? `${schedule.dateOverrides} date override(s)` : null,
    schedule.timeOff ? `${schedule.timeOff} time-off period(s)` : null,
  ].filter(Boolean)
  return parts.length > 0 ? ` Its ${parts.join(' and ')} went with it.` : ''
}

export const deleteBookingSchedules = async (
  deps: BookingDeps,
  ctx: { args: DeleteBookingSchedulesArgs; token: string }
): Promise<ToolResult> => {
  const { args, token } = ctx
  const [pages, profile] = await Promise.all([deps.pages(token), deps.profile(token)])
  const users = scheduleUsers(pages, profile)
  const count = profile.schedules.length
  const lines: string[] = []
  const targets = new Map<string, { index: number; schedule: BookingSchedule }>()
  args.schedules.forEach((wanted, index) => {
    const head = `${index + 1}. ${wanted}`
    const schedule = profile.schedules.find((s) => s.name.toLowerCase() === wanted.toLowerCase())
    if (!schedule) {
      lines[index] = `${head}: not removed: no schedule has this name. ${
        profile.schedules.length > 0 ? listSchedules(profile.schedules) : 'The user has no schedules.'
      }`
    } else if (targets.has(schedule.name)) {
      lines[index] = `${head}: named twice; see above.`
    } else if (schedule.name === profile.defaultSchedule) {
      lines[index] =
        `${index + 1}. ${schedule.name}: not removed: it is the default schedule, whose hours every page without ` +
        'a schedule of its own takes. The user picks another default in the mail server’s web interface, ' +
        'Account › Scheduling.'
    } else if (users.has(schedule.name)) {
      lines[index] =
        `${index + 1}. ${schedule.name}: not removed: pages use it: ${users.get(schedule.name)?.join(', ')}. ` +
        'Move them to other hours first with update_booking_pages, or change its hours with update_booking_schedule.'
    } else {
      targets.set(schedule.name, { index, schedule })
    }
  })

  let removed = 0
  if (targets.size > 0) {
    const refused = await deps.patchSchedules(token, { add: [], remove: [...targets.keys()] })
    for (const { index, schedule } of targets.values()) {
      const head = `${index + 1}. ${schedule.name}`
      lines[index] = refused
        ? `${head}: not removed: the mail server refused it: ${refused.description ?? refused.type}. ` +
          'list_booking_pages shows the schedules as they are.'
        : `${head}: removed. It had ${formatSchedule(schedule)}.${extras(schedule)}`
    }
    removed = refused ? 0 : targets.size
  }
  const left = count - removed
  const text = [
    `Removed ${removed} of ${args.schedules.length} schedule(s).`,
    lines.join('\n'),
    `The user has ${left} of the ${MAX_SCHEDULES} schedules the mail server keeps.`,
  ].join('\n\n')
  return removed > 0 ? textResult(text) : errorResult(text)
}

// --- MCP registration ----------------------------------------------------

export const registerDeleteBookingSchedules = (server: McpServer, deps: BookingDeps, getToken: () => string): void => {
  server.registerTool(
    'delete_booking_schedules',
    {
      annotations: ACCOUNT_DESTRUCTIVE,
      description:
        'Remove booking schedules (the named weekly hours booking pages take) that no page uses, by name; up ' +
        'to 10 per call ("clean up the schedules I’m not using"). The mail server keeps at most 10, so this ' +
        'makes room for new hours. list_booking_pages’ Schedules section marks each unused one "used by no ' +
        'page" and shows its date overrides and time off. A removed schedule is gone for good, with its date ' +
        'overrides and time off: name the schedules to the user, with any overrides or time off they lose, ' +
        'and get their yes before calling, even when they asked to clean up. A schedule a page uses is ' +
        'refused and the result names those pages; the default schedule is refused too. The result gives each ' +
        'schedule’s outcome and the hours a removed one had. To change a schedule’s hours, use ' +
        'update_booking_schedule; to move a page to other hours, update_booking_pages, which removes the ' +
        'schedule it leaves by itself.',
      inputSchema: z.object(deleteBookingSchedulesShape),
      title: 'Delete booking schedules',
    },
    (args) => deleteBookingSchedules(deps, { args: deleteBookingSchedulesInput.parse(args), token: getToken() })
  )
}
