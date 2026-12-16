// update_booking_pages tool — changes only what the user asked on each named
// booking page (lengths, hours, approval, pause, rename, link) and reports,
// per page, what changed from what to what. Weekly hours reuse a schedule
// with the same hours or add one; an existing schedule is never changed here
// (update_booking_schedule does that when the user names one). A schedule the
// moved pages leave with no page is removed (freedSchedules), so hour changes
// do not fill Stalwart's ten. Offered only when the server has booking
// (mcp/handler.ts).

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import {
  type BookingPageRecord,
  type BookingPageUpdate,
  type BookingProfileRecord,
  type BookingSchedule,
  type BookingSetError,
  type BookingSetOutcome,
  type VideoProviderRecord,
} from '../jmap/index.ts'
import { ACCOUNT_WRITE } from './annotations.ts'
import {
  AUDIENCE_TO_STALWART,
  approvalField,
  audienceField,
  type BookingDeps,
  bookAheadField,
  DAY_MS,
  formatSchedule,
  freedSchedules,
  type HoursState,
  hoursShape,
  LEFT_TO_WEB,
  lengthsField,
  lengthsMs,
  limitField,
  MAX_SCHEDULES,
  minutesField,
  minutesMs,
  pageSettingsLines,
  removedLine,
  resolveHours,
  resolvePage,
  slugField,
  unusedSchedules,
  visibilityField,
} from './booking-common.ts'
import {
  type FormPlan,
  LOCATIONS_TEXT,
  locationsField,
  namesOf,
  needsProviders,
  planForm,
  providerNames,
  QUESTIONS_TEXT,
  questionsField,
  readProviders,
} from './booking-form.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'

const REMOVES = 'null removes it.'

const changeShape = z.strictObject({
  approval: approvalField.optional(),
  audience: audienceField
    .optional()
    .describe(
      'Who can book: anyone_with_link, signed_in (people signed in to this mail server) or organization ' +
        '(people in the user’s organization). Opening a page to anyone_with_link lets strangers put time on ' +
        'the user’s calendar: confirm with the user first, unless they said anyone may book.'
    ),
  bookAheadDays: bookAheadField.nullable().optional().describe(`How many days ahead people can book; ${REMOVES}`),
  bufferAfterMinutes: minutesField('Free time kept after each booking, in minutes; 0 for none.').optional(),
  bufferBeforeMinutes: minutesField('Free time kept before each booking, in minutes; 0 for none.').optional(),
  description: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .nullable()
    .optional()
    .describe(`Shown to bookers on the page; ${REMOVES}`),
  hours: hoursShape
    .optional()
    .describe(
      'When people can book on this page. { schedule: "<name>" } moves it to an existing schedule; ' +
        '{ weekly: […] } moves it to a schedule with the same hours and zone, or a new one. Never changes a ' +
        'schedule, so other pages keep their hours.'
    ),
  lengths: lengthsField.optional().describe('Meeting lengths in minutes, e.g. [45]; replaces the page’s lengths.'),
  locations: locationsField.optional().describe(`${LOCATIONS_TEXT} Replaces the page’s locations; [] removes them.`),
  maxPerDay: limitField(`Most bookings a day through this page; ${REMOVES}`).nullable().optional(),
  maxPerMonth: limitField(`Most bookings a month through this page; ${REMOVES}`).nullable().optional(),
  maxPerWeek: limitField(`Most bookings a week through this page; ${REMOVES}`).nullable().optional(),
  newName: z.string().trim().min(1).max(200).optional().describe('A new title for the page. The link stays the same.'),
  newSlug: slugField
    .optional()
    .describe(
      'A new last part for the page’s link, e.g. "intro-chat". The old link stops working at once, with no ' +
        'redirect, so anyone who has it can no longer book: confirm with the user first.'
    ),
  noticeMinutes: minutesField('Least notice a booking needs, in minutes (a day is 1440); 0 for none.').optional(),
  page: z
    .string()
    .trim()
    .min(1)
    .describe('The page to change: its name (any case) or slug, as list_booking_pages prints them.'),
  questions: questionsField.optional().describe(`${QUESTIONS_TEXT} Replaces the page’s questions; [] removes them.`),
  status: z
    .enum(['open', 'paused'])
    .optional()
    .describe('open: people can book. paused: the link shows the page as not available.'),
  visibility: visibilityField.optional(),
})

const updateBookingPagesShape = {
  pages: z
    .array(changeShape)
    .min(1)
    .max(25)
    .describe('One entry per page, each with only the settings to change; up to 25.'),
}

const updateBookingPagesInput = z.object(updateBookingPagesShape)
type UpdateBookingPagesArgs = z.infer<typeof updateBookingPagesInput>
type ChangeArgs = UpdateBookingPagesArgs['pages'][number]

interface Planned {
  // The page's settings before, as printed.
  before: Map<string, string>
  newSchedule: BookingSchedule | null
  // Said under the page, such as a video location without a provider.
  notes: string[]
  page: BookingPageRecord
  reusedSchedule: string | null
  update: BookingPageUpdate
}

type PlanOutcome = { ok: true; planned: Planned } | { ok: false; reason: string }

interface PlanState extends HoursState {
  // The schedule each accepted page moves to, by page id.
  moves: Map<string, string>
  pagesBefore: BookingPageRecord[]
  profile: BookingProfileRecord
  // Pages this call already changes, by id.
  seen: Set<string>
  // Slugs in use, and the page that has each.
  slugs: Map<string, string>
}

// A page's printed settings by what they are, so before and after compare
// line by line.
const settingsByKey = (
  page: BookingPageRecord,
  profile: BookingProfileRecord,
  providers: Map<string, string>
): Map<string, string> => {
  const lines = [`name: ${page.name}`, `slug: ${page.slug}`, `link: ${page.url ?? '(none)'}`]
  lines.push(...pageSettingsLines(page, profile, providers))
  const map = new Map<string, string>([['description', '(none)']])
  for (const line of lines) {
    const colon = line.indexOf(': ')
    const key = line.slice(0, colon)
    if (key === 'active' || key === 'paused') {
      map.set('status', line)
    } else {
      map.set(key, line.slice(colon + 2))
    }
  }
  return map
}

// Stands for a schedule this call adds when counting what a page leaves.
const NEW_SCHEDULE = '\u0000new'

const hasChange = (args: ChangeArgs): boolean => Object.keys(args).some((key) => key !== 'page')

const pageUpdate = (args: ChangeArgs, schedule: string | undefined, form: FormPlan): BookingPageUpdate => {
  const settings: NonNullable<BookingPageUpdate['settings']> = {
    bookAheadMs:
      args.bookAheadDays === undefined || args.bookAheadDays === null
        ? args.bookAheadDays
        : args.bookAheadDays * DAY_MS,
    bufferAfterMs: minutesMs(args.bufferAfterMinutes),
    bufferBeforeMs: minutesMs(args.bufferBeforeMinutes),
    maxPerDay: args.maxPerDay,
    maxPerMonth: args.maxPerMonth,
    maxPerWeek: args.maxPerWeek,
    noticeMs: minutesMs(args.noticeMinutes),
  }
  return {
    ...(args.audience ? { audience: AUDIENCE_TO_STALWART[args.audience] } : {}),
    ...(args.description === undefined ? {} : { description: args.description }),
    ...(args.lengths ? { durationsMs: lengthsMs(args.lengths) } : {}),
    ...(form.locations ? { locations: form.locations } : {}),
    ...(form.questions ? { questions: form.questions } : {}),
    ...(args.status ? { enabled: args.status === 'open' } : {}),
    ...(args.newName ? { name: args.newName } : {}),
    ...(args.approval ? { requireApproval: args.approval === 'each_booking' } : {}),
    ...(schedule ? { schedule } : {}),
    settings,
    ...(args.newSlug ? { slug: args.newSlug } : {}),
    ...(args.visibility ? { visibility: args.visibility } : {}),
  }
}

const planPage = (
  args: ChangeArgs,
  state: PlanState,
  pages: BookingPageRecord[],
  profile: BookingProfileRecord,
  providers: { list: VideoProviderRecord[] | null; names: Map<string, string> }
): PlanOutcome => {
  const match = resolvePage(pages, args.page)
  if (!match.ok) {
    return { ok: false, reason: match.text }
  }
  const page = match.page
  if (state.seen.has(page.id)) {
    return { ok: false, reason: `${page.name} is named twice in this call; put all its changes in one entry.` }
  }
  if (!hasChange(args)) {
    return { ok: false, reason: 'no setting to change was given; list_booking_pages shows its current settings.' }
  }
  if (args.newSlug && args.newSlug !== page.slug) {
    const holder = state.slugs.get(args.newSlug)
    if (holder !== undefined) {
      return { ok: false, reason: `the slug ${args.newSlug} is already used by the page ${holder}. Pass another.` }
    }
  }
  // A new schedule is none of the profile's, so the page leaves its own.
  const freed = args.hours
    ? freedSchedules(state.pagesBefore, state.profile, new Map([...state.moves, [page.id, NEW_SCHEDULE]])).length
    : 0
  const hours = resolveHours(args.hours, args.newName ?? page.name, state, { freeName: true, freed })
  if (!hours.ok) {
    return hours
  }
  const form = planForm(args, page, providers.list)
  if (!form.ok) {
    return form
  }
  state.seen.add(page.id)
  if (args.newSlug) {
    state.slugs.set(args.newSlug, args.newName ?? page.name)
  }
  if (hours.newSchedule) {
    state.schedules.push(hours.newSchedule)
  }
  if (hours.schedule !== undefined) {
    state.moves.set(page.id, hours.schedule)
  }
  return {
    ok: true,
    planned: {
      before: settingsByKey(page, profile, providers.names),
      newSchedule: hours.newSchedule,
      notes: form.value.notes,
      page,
      reusedSchedule: hours.reused,
      update: pageUpdate(args, hours.schedule, form.value),
    },
  }
}

const refusalWords = (error: BookingSetError, update: BookingPageUpdate, pages: BookingPageRecord[]): string => {
  if (error.type === 'primaryKeyViolation') {
    const holder = pages.find((p) => p.id === error.existingId)
    return `the slug ${update.slug} is already used${holder ? ` by the page ${holder.name}` : ''}. Pass another.`
  }
  if (update.audience === 'anyone' && (error.type === 'forbidden' || error.properties.includes('audience'))) {
    return (
      'this account may not publish pages that anyone with the link can book. Pass audience signed_in or ' +
      `organization, or the mail server’s admin allows it${error.description ? ` (${error.description})` : ''}.`
    )
  }
  return `the mail server refused it: ${error.description ?? error.type}.`
}

// What changed on one page, from what to what.
const changedLines = (before: Map<string, string>, after: Map<string, string>): string[] =>
  [...after].flatMap(([key, value]) => {
    const old = before.get(key)
    if (old === value || key === 'link') {
      return []
    }
    return key === 'status' ? [`${old} → ${value}`] : [`${key}: ${old ?? '(none)'} → ${value}`]
  })

const updatedLine = (
  head: string,
  planned: Planned,
  outcome: BookingSetOutcome,
  profileError: BookingSetError | null,
  after: AfterUpdate | null,
  pagesBefore: BookingPageRecord[]
): string => {
  if (!outcome.ok) {
    if (profileError && outcome.error === profileError) {
      return `${head}: not changed: the mail server refused its new schedule: ${profileError.description ?? profileError.type}.`
    }
    return `${head}: not changed: ${refusalWords(outcome.error, planned.update, pagesBefore)}`
  }
  const record = after?.pages.find((p) => p.id === planned.page.id)
  if (!(after && record)) {
    return `${head}: updated, but it could not be read back; list_booking_pages shows its settings.`
  }
  const now = settingsByKey(record, after.profile, after.providers)
  const changes = changedLines(planned.before, now)
  const lines = [
    `${head}: ${changes.length > 0 ? 'updated' : 'nothing changed; it already had these settings'}`,
    ...changes.map((c) => `   ${c}`),
    `   link: ${record.url ?? '(none)'}`,
  ]
  if (planned.newSchedule) {
    lines.push(`   on a new schedule, ${planned.newSchedule.name}; no other page’s hours changed`)
  } else if (planned.reusedSchedule) {
    lines.push(`   now uses the schedule ${planned.reusedSchedule}, which has these hours; it was not changed`)
  }
  lines.push(...planned.notes.map((n) => `   ${n}`))
  if (planned.update.enabled === true && !record.enabled) {
    lines.push(
      record.audience === 'anyone'
        ? '   still paused: the mail server keeps it paused, which it does when this account may not publish ' +
            'pages anyone with the link can book. Pass audience signed_in or organization, or the mail ' +
            'server’s admin allows it.'
        : '   still paused: the mail server kept it paused.'
    )
  }
  return lines.join('\n')
}

interface AfterUpdate {
  pages: BookingPageRecord[]
  profile: BookingProfileRecord
  providers: Map<string, string>
}

const PROFILE_OFF =
  'The user’s booking profile is off, so no page link works, open or not. The user turns it on in the mail ' +
  'server’s web interface, Account › Scheduling, which reopens every open page.'

// The providers a call's video locations name, read once, and the names
// the pages print. A failed read is not tried again: the pages print
// provider ids instead.
const pageProviders = async (
  deps: BookingDeps,
  token: string,
  entries: ChangeArgs[],
  pages: BookingPageRecord[]
): Promise<{ list: VideoProviderRecord[] | null; names: Map<string, string> }> => {
  if (!needsProviders(entries)) {
    return { list: null, names: await providerNames(deps, token, pages) }
  }
  const list = await readProviders(deps, token)
  return { list, names: list ? namesOf(list) : new Map() }
}

export const updateBookingPages = async (
  deps: BookingDeps,
  ctx: { args: UpdateBookingPagesArgs; token: string }
): Promise<ToolResult> => {
  const { args, token } = ctx
  const [pages, profile, accountZone] = await Promise.all([
    deps.pages(token),
    deps.profile(token),
    deps.timeZone(token),
  ])
  const pagesBefore = [...pages]
  const state: PlanState = {
    accountZone: accountZone ?? 'UTC',
    moves: new Map(),
    pagesBefore,
    // As read: what the call removes is worked out against it after the writes.
    profile: { ...profile, schedules: [...profile.schedules] },
    schedules: [...profile.schedules],
    seen: new Set(),
    slugs: new Map(pages.map((p) => [p.slug, p.name])),
    unused: unusedSchedules(pages, profile),
  }
  const { list, names } = await pageProviders(deps, token, args.pages, pages)
  const outcomes = args.pages.map((entry) => planPage(entry, state, pagesBefore, profile, { list, names }))
  const toUpdate = new Map<number, Planned>()
  outcomes.forEach((outcome, i) => {
    if (outcome.ok) {
      toUpdate.set(i, outcome.planned)
    }
  })

  const lines: string[] = []
  let updated = 0
  const notes: string[] = []
  // The schedules the mail server took, also when the page they were for was
  // then refused.
  let added: BookingSchedule[] = []
  let removed: BookingSchedule[] = []
  if (toUpdate.size > 0) {
    const write = await writePages(deps, token, [...toUpdate.values()], state)
    added = write.added
    removed = write.removed
    notes.push(...write.notes)
    let after: AfterUpdate | null = null
    try {
      const [pagesAfter, profileAfter] = await Promise.all([deps.pages(token), deps.profile(token)])
      after = { pages: pagesAfter, profile: profileAfter, providers: names }
    } catch {
      // Each changed page says it could not be read back.
    }
    for (const [i, planned] of toUpdate) {
      const outcome = write.outcomes.get(planned.page.id) ?? {
        error: { description: 'no answer', existingId: null, properties: [], type: 'unknown' },
        ok: false,
      }
      updated += outcome.ok ? 1 : 0
      lines[i] = updatedLine(
        `${i + 1}. ${planned.page.name} (slug: ${planned.page.slug})`,
        planned,
        outcome,
        write.profileError,
        after,
        pagesBefore
      )
    }
    const opened = [...toUpdate.values()].some((p) => p.update.enabled === true)
    if (updated > 0 && opened && !(after?.profile ?? profile).enabled) {
      notes.push(PROFILE_OFF)
    }
  }
  outcomes.forEach((outcome, i) => {
    if (!outcome.ok) {
      lines[i] = `${i + 1}. ${args.pages[i]?.page}: not changed: ${outcome.reason}`
    }
  })

  const parts = [`Updated ${updated} of ${args.pages.length} booking page(s).`, lines.join('\n\n'), ...notes]
  if (added.length > 0) {
    parts.push(`New schedule(s) added: ${added.map((s) => `${s.name}: ${formatSchedule(s)}`).join('; ')}.`)
  }
  if (removed.length > 0) {
    parts.push(removedLine(removed))
  }
  parts.push(LEFT_TO_WEB)
  const text = parts.join('\n\n')
  return updated > 0 ? textResult(text) : errorResult(text)
}

interface PagesWrite {
  // The new schedules that stayed on the profile.
  added: BookingSchedule[]
  notes: string[]
  outcomes: Map<string, BookingSetOutcome>
  profileError: BookingSetError | null
  removed: BookingSchedule[]
}

// Writes the pages and removes the schedules they leave with no page. Removal
// waits for the pages, since a page whose schedule is gone silently takes the
// default schedule's hours. Only when the new schedules would not fit under
// the ten does it remove as many as needed with the request that adds them,
// and if a page that left one is then refused, it puts that one back, taking
// out the new schedules no page took so the count fits again.
const writePages = async (
  deps: BookingDeps,
  token: string,
  planned: Planned[],
  state: PlanState
): Promise<PagesWrite> => {
  const { pagesBefore, profile } = state
  const schedules = planned.flatMap((p) => p.newSchedule ?? [])
  const freed = freedSchedules(pagesBefore, profile, state.moves)
  const excess = profile.schedules.length + schedules.length - MAX_SCHEDULES
  // Only a schedule every leaving page of which brings a new schedule: if
  // such a page is refused, its new one goes and the old one fits back.
  const newNames = new Set(schedules.map((s) => s.name))
  const leavers = (name: string) =>
    pagesBefore.filter((p) => (p.schedule ?? profile.defaultSchedule) === name && state.moves.has(p.id))
  const early =
    excess > 0
      ? freed.filter((s) => leavers(s.name).every((p) => newNames.has(state.moves.get(p.id) ?? ''))).slice(0, excess)
      : []
  const result = await deps.updatePages(token, {
    pages: new Map(planned.map((p) => [p.page.id, p.update])),
    removeSchedules: early.map((s) => s.name),
    schedules,
  })
  const added = result.profileError ? [] : schedules
  const removedEarly = result.profileError ? [] : early
  const movedOk = new Map([...state.moves].filter(([id]) => result.pages.get(id)?.ok === true))
  const freedNow = freedSchedules(pagesBefore, profile, movedOk)
  const isIn = (list: BookingSchedule[], s: BookingSchedule) => list.some((o) => o.name === s.name)
  const toRemove = freedNow.filter((s) => !isIn(removedEarly, s))
  const toRestore = removedEarly.filter((s) => !isIn(freedNow, s))
  const taken = new Set(movedOk.values())
  const stray = toRestore.length > 0 ? added.filter((s) => !taken.has(s.name)) : []
  const restore = toRestore.map(({ name, timeZone, weeklyHours }) => ({ name, timeZone, weeklyHours }))
  const remove = [...toRemove, ...stray].map((s) => s.name)
  const refused =
    restore.length > 0 || remove.length > 0 ? await deps.patchSchedules(token, { add: restore, remove }) : null
  const notes: string[] = []
  if (refused) {
    const why = refused.description ?? refused.type
    if (toRemove.length > 0) {
      notes.push(
        `The schedule(s) ${toRemove.map((s) => s.name).join(', ')} no page uses any more could not be removed: ` +
          `${why}. delete_booking_schedules removes them.`
      )
    }
    for (const lost of toRestore) {
      const pagesOnIt = leavers(lost.name).filter((p) => !movedOk.has(p.id))
      notes.push(
        `The schedule ${lost.name} (${formatSchedule(lost)}) was removed to make room, then the change to ` +
          `${pagesOnIt.map((p) => p.name).join(', ')} was refused, and it could not be put back: ${why}. ` +
          `Those pages now take the default schedule's hours: give them their hours again with update_booking_pages.`
      )
    }
  }
  return {
    added: refused ? added : added.filter((s) => !isIn(stray, s)),
    notes,
    outcomes: result.pages,
    profileError: result.profileError,
    removed: [...removedEarly.filter((s) => isIn(freedNow, s)), ...(refused ? [] : toRemove)],
  }
}

// --- MCP registration ----------------------------------------------------

export const registerUpdateBookingPages = (server: McpServer, deps: BookingDeps, getToken: () => string): void => {
  server.registerTool(
    'update_booking_pages',
    {
      annotations: ACCOUNT_WRITE,
      description:
        'Change booking pages the user names ("make the intro call 45 minutes", "pause my consulting page", ' +
        '"make the coffee chat a video call", "ask what they want to discuss", ' +
        '"rename it to Office hours"): one entry per page, up to 25, each with only the settings to change; ' +
        'everything left out stays exactly as it was. Settings are in the user’s units, as ' +
        'create_booking_pages takes them; a list (lengths, locations, questions) replaces the old one, and ' +
        'null removes a limit. A question that keeps its label keeps the answers bookings gave to it. ' +
        'The result says, per page, what changed from what to what, and gives its link. newName keeps the ' +
        'link; newSlug moves it at once with no redirect, and audience anyone_with_link lets strangers book: ' +
        'confirm either with the user first. Weekly hours move only this page, to a schedule with those ' +
        'hours or a new one, and never change hours other pages use; a schedule the page leaves with no ' +
        'page is removed, and the result names it with its hours. To change a named schedule’s hours ' +
        '("change my Work hours to 10 to 6"), use update_booking_schedule. To make a page, use ' +
        'create_booking_pages, to remove one, delete_booking_pages; list_booking_pages shows the pages.',
      inputSchema: z.object(updateBookingPagesShape),
      title: 'Update booking pages',
    },
    (args) => updateBookingPages(deps, { args: updateBookingPagesInput.parse(args), token: getToken() })
  )
}
