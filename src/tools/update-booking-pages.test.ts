import { describe, expect, test } from 'bun:test'

import { type BookingSchedule } from '../jmap/index.ts'
import { emptyWrites, fakeBookingDeps, page, profile } from './booking-test-fixtures.ts'
import { updateBookingPages } from './update-booking-pages.ts'

const workHours: BookingSchedule = {
  name: 'Work hours',
  timeZone: 'Europe/Berlin',
  weeklyHours: [{ days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'], end: '17:00', start: '09:00' }],
}

const setup = (
  over: {
    keptPaused?: boolean
    profileError?: boolean
    pages?: ReturnType<typeof page>[]
    profileEnabled?: boolean
    schedules?: BookingSchedule[]
  } = {}
) => {
  const writes = emptyWrites()
  const prof = profile({ enabled: over.profileEnabled ?? true, schedules: [...(over.schedules ?? [])] })
  const pages = over.pages ?? [
    page(),
    page({ id: 'p2', name: 'Coffee chat', schedule: 'Work hours', slug: 'coffee-chat' }),
    page({ id: 'p3', name: 'Consulting', schedule: 'Work hours', slug: 'consulting' }),
  ]
  const deps = fakeBookingDeps(pages, [], [], 'Europe/Berlin', [], undefined, {
    keptPaused: over.keptPaused,
    profile: prof,
    ...(over.profileError
      ? {
          profileError: {
            description: 'too many schedules',
            existingId: null,
            properties: [],
            type: 'invalidProperties',
          },
        }
      : {}),
    writes,
  })
  return { deps, pages, prof, writes }
}

const text = (r: { content: { text: string }[] }) => r.content[0]?.text ?? ''

describe('updateBookingPages', () => {
  test('changes only the settings given and reports each from → to', async () => {
    const { deps, writes } = setup({ schedules: [workHours] })
    const result = await updateBookingPages(deps, {
      args: { pages: [{ approval: 'each_booking', lengths: [45], page: 'intro call' }] },
      token: 't',
    })
    expect(result.isError).toBeUndefined()
    const update = writes.updated[0]?.pages.get('p1')
    expect(update).toEqual({
      durationsMs: [2_700_000],
      requireApproval: true,
      settings: {
        bookAheadMs: undefined,
        bufferAfterMs: undefined,
        bufferBeforeMs: undefined,
        maxPerDay: undefined,
        maxPerMonth: undefined,
        maxPerWeek: undefined,
        noticeMs: undefined,
      },
    })
    const txt = text(result)
    expect(txt).toStartWith('Updated 1 of 1 booking page(s).')
    expect(txt).toContain('1. Intro call (slug: intro-call): updated')
    expect(txt).toContain('   lengths: 30 min, 60 min → 45 min')
    expect(txt).toContain('   approval: bookings are confirmed at once → each booking waits for the user’s approval')
    expect(txt).toContain('   link: https://mail.example.com/book/example.com/alex/intro-call')
    expect(txt).not.toContain('notice:')
    expect(txt).toEndWith('Account › Scheduling › Booking Pages.')
  })

  test('pauses one page and renames another, keeping the slug', async () => {
    const { deps, pages } = setup({ schedules: [workHours] })
    const txt = text(
      await updateBookingPages(deps, {
        args: {
          pages: [
            { page: 'consulting', status: 'paused' },
            { newName: 'Office hours', page: 'coffee-chat' },
          ],
        },
        token: 't',
      })
    )
    expect(txt).toContain(
      '1. Consulting (slug: consulting): updated\n   active: open for bookings → paused: the link shows the page as not available'
    )
    expect(txt).toContain('2. Coffee chat (slug: coffee-chat): updated\n   name: Coffee chat → Office hours\n   link:')
    expect(pages.find((p) => p.id === 'p2')).toMatchObject({ name: 'Office hours', slug: 'coffee-chat' })
  })

  test('weekly hours move the page to a new schedule and leave the shared one alone', async () => {
    const { deps, prof, writes } = setup({ schedules: [workHours] })
    const txt = text(
      await updateBookingPages(deps, {
        args: {
          pages: [
            { hours: { weekly: [{ days: ['monday', 'friday'], from: '10:00', to: '16:00' }] }, page: 'Coffee chat' },
          ],
        },
        token: 't',
      })
    )
    expect(writes.updated[0]?.schedules).toEqual([
      {
        name: 'Coffee chat',
        timeZone: 'Europe/Berlin',
        weeklyHours: [{ days: ['monday', 'friday'], end: '16:00', start: '10:00' }],
      },
    ])
    expect(writes.updated[0]?.pages.get('p2')?.schedule).toBe('Coffee chat')
    expect(prof.schedules.find((s) => s.name === 'Work hours')).toEqual(workHours)
    expect(writes.scheduleChanges).toEqual([])
    expect(txt).toContain(
      'hours: schedule Work hours: Mon–Fri 09:00–17:00 (Europe/Berlin) → schedule Coffee chat: Mon, Fri 10:00–16:00 (Europe/Berlin)'
    )
    expect(txt).toContain('on a new schedule, Coffee chat; no other page’s hours changed')
  })

  test('a refused new schedule keeps that page as it was and lists no new schedule', async () => {
    const { deps, pages } = setup({ profileError: true, schedules: [workHours] })
    const result = await updateBookingPages(deps, {
      args: {
        pages: [
          { hours: { weekly: [{ days: ['monday'], from: '10:00', to: '16:00' }] }, page: 'Coffee chat' },
          { newName: 'Office hours', page: 'Consulting' },
        ],
      },
      token: 't',
    })
    const txt = text(result)
    expect(txt).toStartWith('Updated 1 of 2 booking page(s).')
    expect(txt).toContain(
      '1. Coffee chat (slug: coffee-chat): not changed: the mail server refused its new schedule: too many schedules.'
    )
    expect(txt).not.toContain('New schedule(s)')
    expect(pages.find((p) => p.id === 'p2')?.schedule).toBe('Work hours')
  })

  test('a new schedule whose default name is taken gets a number', async () => {
    const taken: BookingSchedule = { ...workHours, name: 'Coffee chat' }
    const { deps, writes } = setup({ schedules: [workHours, taken] })
    await updateBookingPages(deps, {
      args: { pages: [{ hours: { weekly: [{ days: ['monday'], from: '10:00', to: '16:00' }] }, page: 'Coffee chat' }] },
      token: 't',
    })
    expect(writes.updated[0]?.schedules.map((s) => s.name)).toEqual(['Coffee chat 2'])
  })

  test('weekly hours equal to a schedule reuse it unchanged', async () => {
    const { deps, writes } = setup({ pages: [page()], schedules: [workHours] })
    const txt = text(
      await updateBookingPages(deps, {
        args: {
          pages: [
            {
              hours: {
                weekly: [
                  { days: ['friday', 'monday', 'tuesday', 'wednesday', 'thursday'], from: '09:00', to: '17:00' },
                ],
              },
              page: 'intro-call',
            },
          ],
        },
        token: 't',
      })
    )
    expect(writes.updated[0]?.schedules).toEqual([])
    expect(writes.updated[0]?.pages.get('p1')?.schedule).toBe('Work hours')
    expect(txt).toContain('now uses the schedule Work hours, which has these hours; it was not changed')
  })

  test('null removes a limit and book ahead; 0 minutes is no notice', async () => {
    const { deps, writes } = setup({ pages: [page({ maxPerDay: 3 })] })
    const txt = text(
      await updateBookingPages(deps, {
        args: { pages: [{ bookAheadDays: null, maxPerDay: null, noticeMinutes: 0, page: 'Intro call' }] },
        token: 't',
      })
    )
    expect(writes.updated[0]?.pages.get('p1')?.settings).toMatchObject({
      bookAheadMs: null,
      maxPerDay: null,
      noticeMs: null,
    })
    expect(txt).toContain('limits: 3 a day → none')
    expect(txt).toContain('book ahead: up to 60 days → no limit')
    expect(txt).toContain('notice: at least 4 h → none')
  })

  test('a new slug moves the link; one in use is refused', async () => {
    const { deps, writes } = setup()
    const txt = text(
      await updateBookingPages(deps, {
        args: {
          pages: [
            { newSlug: 'intro-chat', page: 'Intro call' },
            { newSlug: 'consulting', page: 'Coffee chat' },
          ],
        },
        token: 't',
      })
    )
    expect(txt).toContain(
      'slug: intro-call → intro-chat\n   link: https://mail.example.com/book/example.com/alex/intro-chat'
    )
    expect(txt).toContain(
      '2. Coffee chat: not changed: the slug consulting is already used by the page Consulting. Pass another.'
    )
    expect([...(writes.updated[0]?.pages.keys() ?? [])]).toEqual(['p1'])
  })

  test('a page not found lists every page, and nothing is written', async () => {
    const { deps, writes } = setup()
    const result = await updateBookingPages(deps, {
      args: { pages: [{ page: 'Demo', status: 'paused' }] },
      token: 't',
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(
      '1. Demo: not changed: No booking page named Demo. Booking pages: Intro call (slug: intro-call); Coffee chat (slug: coffee-chat); Consulting (slug: consulting).'
    )
    expect(writes.updated).toEqual([])
  })

  test('refuses an entry with nothing to change and a page named twice', async () => {
    const { deps } = setup()
    const txt = text(
      await updateBookingPages(deps, {
        args: {
          pages: [
            { page: 'Consulting' },
            { page: 'Intro call', status: 'paused' },
            { lengths: [15], page: 'intro-call' },
          ],
        },
        token: 't',
      })
    )
    expect(txt).toContain('1. Consulting: not changed: no setting to change was given; list_booking_pages shows')
    expect(txt).toContain('3. intro-call: not changed: Intro call is named twice in this call')
  })

  test('says when the mail server keeps an opened page paused', async () => {
    const { deps } = setup({ keptPaused: true, pages: [page({ enabled: false })] })
    const txt = text(
      await updateBookingPages(deps, { args: { pages: [{ page: 'Intro call', status: 'open' }] }, token: 't' })
    )
    expect(txt).toContain('nothing changed; it already had these settings')
    expect(txt).toContain('still paused: the mail server keeps it paused')
  })

  test('opening a page while the profile is off says no link works', async () => {
    const { deps } = setup({ pages: [page({ enabled: false })], profileEnabled: false })
    const txt = text(
      await updateBookingPages(deps, { args: { pages: [{ page: 'Intro call', status: 'open' }] }, token: 't' })
    )
    expect(txt).toContain('The user’s booking profile is off, so no page link works')
  })

  test('replaces the questions and locations, keeping the key of a question whose label stays', async () => {
    const writes = emptyWrites()
    const pages = [page()]
    const deps = fakeBookingDeps(pages, [], [], 'Europe/Berlin', [], undefined, {
      profile: profile(),
      videoProviders: [{ description: 'Team calls', enabled: true, id: 'v1', type: 'Jitsi' }],
      writes,
    })
    const result = await updateBookingPages(deps, {
      args: {
        pages: [
          {
            locations: [{ type: 'video' }],
            page: 'intro-call',
            questions: [
              { label: 'What is it about?', type: 'short_text' },
              { label: 'What would you like to discuss?', type: 'long_text' },
            ],
          },
        ],
      },
      token: 't',
    })
    expect(result.isError).toBeUndefined()
    const update = writes.updated[0]?.pages.get('p1')
    expect(update?.questions?.map((q) => [q.key, q.kind])).toEqual([
      ['topic', 'shortText'],
      ['what-would-you-like-to-discuss', 'longText'],
    ])
    expect(update?.locations?.map((l) => [l.kind, l.video])).toEqual([['Video', { kind: 'default' }]])
    expect(Object.keys(update ?? {}).sort()).toEqual(['locations', 'questions', 'settings'])
    const txt = text(result)
    expect(txt).toContain('   locations: none → video (the user’s default provider)')
    expect(txt).toContain(
      '   questions: What is it about? (short_text, optional) → What is it about? (short_text, optional); ' +
        'What would you like to discuss? (long_text, optional)'
    )
  })

  test('a provider the account does not have refuses that page only, naming the providers', async () => {
    const writes = emptyWrites()
    const deps = fakeBookingDeps(
      [page(), page({ id: 'p2', name: 'Coffee chat', slug: 'coffee-chat' })],
      [],
      [],
      'Europe/Berlin',
      [],
      undefined,
      {
        profile: profile(),
        videoProviders: [{ description: 'Team calls', enabled: true, id: 'v1', type: 'Jitsi' }],
        writes,
      }
    )
    const result = await updateBookingPages(deps, {
      args: {
        pages: [
          { locations: [{ provider: 'Zoom', type: 'video' }], page: 'intro call' },
          { locations: [{ provider: 'jitsi', type: 'video' }], page: 'coffee chat' },
        ],
      },
      token: 't',
    })
    const txt = text(result)
    expect(txt).toStartWith('Updated 1 of 2 booking page(s).')
    expect(txt).toContain(
      '1. intro call: not changed: the account has no video provider named Zoom. Video providers: Team calls (Jitsi).'
    )
    expect(txt).toContain('   locations: none → video via Team calls (Jitsi)')
    expect([...(writes.updated[0]?.pages.keys() ?? [])]).toEqual(['p2'])
  })
})

// Schedules named for what they hold, each Mon–Fri with its own hours.
const hoursSchedule = (name: string, start: string, over: Partial<BookingSchedule> = {}): BookingSchedule => ({
  name,
  timeZone: 'Europe/Berlin',
  weeklyHours: [{ days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'], end: '18:00', start }],
  ...over,
})

const weekdays = (from: string, to: string) => ({
  weekly: [{ days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'] as const, from, to }].map((w) => ({
    ...w,
    days: [...w.days],
  })),
})

describe('updateBookingPages and the schedules a page leaves', () => {
  // Coffee chat alone on Coffee, Team sync on Team, and fillers each used by a page.
  const full = (count: number, extra: BookingSchedule[] = []) => {
    const fillers = Array.from({ length: count - 2 - extra.length }, (_, i) =>
      hoursSchedule(`Filler ${i + 1}`, `0${i}:30`.slice(-5))
    )
    const pages = [
      page({ id: 'p1', name: 'Coffee chat', schedule: 'Coffee', slug: 'coffee-chat' }),
      page({ id: 'p2', name: 'Team sync', schedule: 'Team', slug: 'team-sync' }),
      ...fillers.map((f, i) => page({ id: `f${i}`, name: `Page ${i}`, schedule: f.name, slug: `page-${i}` })),
    ]
    const schedules = [hoursSchedule('Coffee', '09:00'), hoursSchedule('Team', '10:00'), ...fillers, ...extra]
    return setup({ pages, schedules })
  }

  test('changing the hours of a page alone on its schedule twelve times from nine schedules is never refused', async () => {
    const { deps, prof } = full(9)
    for (let i = 0; i < 12; i += 1) {
      const result = await updateBookingPages(deps, {
        args: { pages: [{ hours: weekdays(`1${i % 10}:00`, `2${i % 4}:00`), page: 'Coffee chat' }] },
        token: 't',
      })
      expect(result.isError).toBeUndefined()
      expect(text(result)).toContain('Removed the schedule(s) no page uses any more:')
      expect(prof.schedules).toHaveLength(9)
    }
  })

  test('at ten schedules, the schedule the page leaves makes room in the same request', async () => {
    const { deps, prof, writes } = full(10)
    const txt = text(
      await updateBookingPages(deps, {
        args: { pages: [{ hours: weekdays('10:00', '16:00'), page: 'Coffee chat' }] },
        token: 't',
      })
    )
    expect(writes.updated[0]?.removeSchedules).toEqual(['Coffee'])
    expect(writes.schedulePatches).toEqual([])
    expect(prof.schedules).toHaveLength(10)
    expect(prof.schedules.map((s) => s.name)).toContain('Coffee chat')
    expect(txt).toContain('Removed the schedule(s) no page uses any more: Coffee: Mon–Fri 09:00–18:00 (Europe/Berlin).')
  })

  test('below ten, the schedule is removed only after the page moved', async () => {
    const { deps, prof, writes } = full(5)
    await updateBookingPages(deps, {
      args: { pages: [{ hours: weekdays('10:00', '16:00'), page: 'Coffee chat' }] },
      token: 't',
    })
    expect(writes.updated[0]?.removeSchedules).toEqual([])
    expect(writes.schedulePatches).toEqual([{ add: [], remove: ['Coffee'] }])
    expect(prof.schedules.map((s) => s.name)).not.toContain('Coffee')
  })

  test('a page that is refused keeps its schedule', async () => {
    const writes = emptyWrites()
    const prof = profile({ schedules: [hoursSchedule('Coffee', '09:00')] })
    const pages = [page({ id: 'p1', name: 'Coffee chat', schedule: 'Coffee', slug: 'coffee-chat' })]
    const deps = fakeBookingDeps(pages, [], [], 'Europe/Berlin', [], undefined, {
      profile: prof,
      updateOutcome: () => ({
        error: { description: 'no', existingId: null, properties: [], type: 'forbidden' },
        ok: false,
      }),
      writes,
    })
    const txt = text(
      await updateBookingPages(deps, {
        args: { pages: [{ hours: weekdays('10:00', '16:00'), page: 'Coffee chat' }] },
        token: 't',
      })
    )
    expect(writes.schedulePatches).toEqual([])
    expect(prof.schedules.map((s) => s.name)).toContain('Coffee')
    expect(txt).not.toContain('Removed the schedule')
  })

  test('at ten, a schedule removed to make room is put back when its page is refused, and the unused new one goes', async () => {
    const { deps, prof, writes } = full(10)
    const before = prof.schedules.map((s) => s.name).sort()
    const refusing = fakeBookingDeps(
      [page({ id: 'p1', name: 'Coffee chat', schedule: 'Coffee', slug: 'coffee-chat' })],
      [],
      [],
      'Europe/Berlin',
      [],
      undefined,
      {
        profile: prof,
        updateOutcome: () => ({
          error: { description: 'no', existingId: null, properties: [], type: 'forbidden' },
          ok: false,
        }),
        writes,
      }
    )
    // The other pages still use their schedules.
    const others = await deps.pages('t')
    const withOthers: typeof refusing = {
      ...refusing,
      pages: async () => [...(await refusing.pages('t')), ...others.filter((p) => p.id !== 'p1')],
    }
    const txt = text(
      await updateBookingPages(withOthers, {
        args: { pages: [{ hours: weekdays('10:00', '16:00'), page: 'Coffee chat' }] },
        token: 't',
      })
    )
    expect(writes.updated[0]?.removeSchedules).toEqual(['Coffee'])
    expect(writes.schedulePatches).toEqual([{ add: [hoursSchedule('Coffee', '09:00')], remove: ['Coffee chat'] }])
    expect(prof.schedules.map((s) => s.name).sort()).toEqual(before)
    expect(txt).not.toContain('Removed the schedule')
    expect(txt).not.toContain('New schedule(s)')
  })

  test('keeps the default, a schedule with time off or date overrides, and one another page still uses', async () => {
    const prof = profile({
      defaultSchedule: 'Default',
      schedules: [
        hoursSchedule('Default', '08:00'),
        hoursSchedule('Holidays', '09:00', { timeOff: 1 }),
        hoursSchedule('Special', '09:30', { dateOverrides: 2 }),
        hoursSchedule('Shared', '10:00'),
      ],
    })
    const writes = emptyWrites()
    const pages = [
      page({ id: 'a', name: 'On default', schedule: null, slug: 'a' }),
      page({ id: 'b', name: 'On holidays', schedule: 'Holidays', slug: 'b' }),
      page({ id: 'c', name: 'On special', schedule: 'Special', slug: 'c' }),
      page({ id: 'd', name: 'Shared one', schedule: 'Shared', slug: 'd' }),
      page({ id: 'e', name: 'Shared two', schedule: 'Shared', slug: 'e' }),
    ]
    const deps = fakeBookingDeps(pages, [], [], 'Europe/Berlin', [], undefined, { profile: prof, writes })
    const txt = text(
      await updateBookingPages(deps, {
        args: {
          pages: [
            { hours: weekdays('11:00', '12:00'), page: 'a' },
            { hours: weekdays('11:00', '13:00'), page: 'b' },
            { hours: weekdays('11:00', '14:00'), page: 'c' },
            { hours: weekdays('11:00', '15:00'), page: 'd' },
          ],
        },
        token: 't',
      })
    )
    expect(writes.schedulePatches).toEqual([])
    expect(prof.schedules.map((s) => s.name)).toEqual(
      expect.arrayContaining(['Default', 'Holidays', 'Special', 'Shared'])
    )
    expect(txt).not.toContain('Removed the schedule')
  })

  test('keeps a schedule another page moves onto in the same call, and one a team page names for a host', async () => {
    const prof = profile({
      schedules: [hoursSchedule('Coffee', '09:00'), hoursSchedule('Team', '10:00'), hoursSchedule('Hosts', '11:00')],
    })
    const writes = emptyWrites()
    const pages = [
      page({ id: 'a', name: 'Coffee chat', schedule: 'Coffee', slug: 'a' }),
      page({ id: 'b', name: 'Team sync', schedule: 'Team', slug: 'b' }),
      page({ hostSchedules: ['Hosts'], id: 'c', name: 'Round robin', schedule: 'Hosts', slug: 'c' }),
    ]
    const deps = fakeBookingDeps(pages, [], [], 'Europe/Berlin', [], undefined, { profile: prof, writes })
    await updateBookingPages(deps, {
      args: {
        pages: [
          { hours: weekdays('12:00', '13:00'), page: 'a' },
          { hours: { schedule: 'Coffee' }, page: 'b' },
          { hours: weekdays('12:00', '14:00'), page: 'c' },
        ],
      },
      token: 't',
    })
    // Team is left by its only page; Coffee and Hosts are still used.
    expect(writes.schedulePatches).toEqual([{ add: [], remove: ['Team'] }])
  })

  test('a schedule no page used before the call stays', async () => {
    const { deps, prof, writes } = setup({
      pages: [page({ id: 'p1', name: 'Coffee chat', schedule: 'Coffee', slug: 'coffee-chat' })],
      schedules: [hoursSchedule('Coffee', '09:00'), hoursSchedule('Spare', '10:00')],
    })
    await updateBookingPages(deps, {
      args: { pages: [{ hours: weekdays('11:00', '12:00'), page: 'Coffee chat' }] },
      token: 't',
    })
    expect(writes.schedulePatches).toEqual([{ add: [], remove: ['Coffee'] }])
    expect(prof.schedules.map((s) => s.name)).toContain('Spare')
  })

  test('at ten with nothing to free, the refusal names the unused schedules and delete_booking_schedules', async () => {
    const schedules = [
      ...Array.from({ length: 8 }, (_, i) => hoursSchedule(`Filler ${i + 1}`, `0${i}:30`)),
      hoursSchedule('Old hours', '07:15'),
      hoursSchedule('Summer', '07:45', { timeOff: 1 }),
    ]
    const pages = [
      page({ id: 'p1', name: 'Anytime', schedule: null, slug: 'anytime' }),
      ...Array.from({ length: 8 }, (_, i) =>
        page({ id: `f${i}`, name: `Page ${i}`, schedule: `Filler ${i + 1}`, slug: `p${i}` })
      ),
    ]
    const { deps, writes } = setup({ pages, schedules })
    const result = await updateBookingPages(deps, {
      args: { pages: [{ hours: weekdays('10:00', '16:00'), page: 'Anytime' }] },
      token: 't',
    })
    expect(result.isError).toBe(true)
    expect(writes.updated).toEqual([])
    expect(text(result)).toContain(
      'the user already has 10 schedules, the most the mail server keeps, so no new one can be made. 2 of them no ' +
        'page uses (Old hours, Summer): delete_booking_schedules removes them, after the user says yes.'
    )
  })
})

describe('updateBookingPages early removal', () => {
  test('does not remove first a schedule whose page moves onto an existing schedule', async () => {
    const schedules = Array.from({ length: 10 }, (_, i) => hoursSchedule(`S${i}`, `0${i}:00`))
    const pages = [
      page({ id: 'a', name: 'Alone', schedule: 'S0', slug: 'a' }),
      page({ id: 'b', name: 'Anytime', schedule: null, slug: 'b' }),
      ...schedules.slice(1).map((s, i) => page({ id: `f${i}`, name: `F${i}`, schedule: s.name, slug: `f${i}` })),
    ]
    const { deps, writes } = setup({ pages, schedules })
    await updateBookingPages(deps, {
      args: {
        pages: [
          { hours: { schedule: 'S1' }, page: 'Alone' },
          { hours: weekdays('10:00', '16:00'), page: 'Anytime' },
        ],
      },
      token: 't',
    })
    // S0 is not taken out with the add, so the mail server refuses the eleventh.
    expect(writes.updated[0]?.removeSchedules).toEqual([])
  })
})
