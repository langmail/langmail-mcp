import { describe, expect, test } from 'bun:test'

import { booking, emptyWrites, fakeBookingDeps, page, profile } from './booking-test-fixtures.ts'
import { deleteBookingPages } from './delete-booking-pages.ts'

const NOW = new Date('2026-06-15T08:00:00Z')
const text = (r: { content: { text: string }[] }) => r.content[0]?.text ?? ''

describe('deleteBookingPages', () => {
  test('deletes pages by name or slug', async () => {
    const writes = emptyWrites()
    const deps = fakeBookingDeps(
      [page(), page({ id: 'p2', name: 'Old demo', slug: 'old-demo' })],
      [booking({ end: '2026-06-01T09:30:00Z', pageId: 'p2', start: '2026-06-01T09:00:00Z' })],
      [],
      'Europe/Berlin',
      [],
      undefined,
      { writes }
    )
    const result = await deleteBookingPages(deps, { args: { pages: ['old demo', 'intro-call'] }, now: NOW, token: 't' })
    expect(result.isError).toBeUndefined()
    expect(writes.destroyed).toEqual([['p2', 'p1']])
    const txt = text(result)
    expect(txt).toStartWith('Deleted 2 of 2 booking page(s).')
    expect(txt).toContain(
      '1. Old demo (slug: old-demo): deleted. Its link no longer works; bookings already made stay on the calendar.'
    )
  })

  test('refuses a page with upcoming bookings, with their count and the last one, and cancels nothing', async () => {
    const writes = emptyWrites()
    const deps = fakeBookingDeps(
      [page({ name: 'Old demo', slug: 'old-demo' })],
      [
        booking({ end: '2026-06-16T09:30:00Z', start: '2026-06-16T09:00:00Z' }),
        booking({ end: '2026-06-20T10:30:00Z', id: 'b2', start: '2026-06-20T10:00:00Z', status: 'awaitingApproval' }),
        booking({ end: '2026-06-25T10:30:00Z', id: 'b3', start: '2026-06-25T10:00:00Z', status: 'cancelled' }),
      ],
      [],
      'Europe/Berlin',
      [],
      undefined,
      { writes }
    )
    const result = await deleteBookingPages(deps, { args: { pages: ['Old demo'] }, now: NOW, token: 't' })
    expect(result.isError).toBe(true)
    expect(writes.destroyed).toEqual([])
    const txt = text(result)
    expect(txt).toContain(
      'not deleted: it has 2 upcoming booking(s), the last on Sat, 20 Jun 2026, 12:00 Europe/Berlin'
    )
    expect(txt).toContain(
      '   - Tue, 16 Jun 2026, 11:00 Europe/Berlin (2026-06-16T09:00:00Z): Ben Example <ben@example.org>'
    )
    expect(txt).not.toContain('2026-06-25')
    expect(txt).toContain('the page can be paused instead')
    expect(txt).toContain('This tool never cancels a booking.')
  })

  test('a miss lists every page; Stalwart’s own refusal for upcoming bookings is worded the same way', async () => {
    const deps = fakeBookingDeps([page()], [], [], 'Europe/Berlin', [], undefined, {
      destroyOutcome: () => ({
        error: {
          description: 'Booking pages with upcoming bookings cannot be deleted until those bookings are cancelled',
          existingId: null,
          properties: [],
          type: 'invalidProperties',
        },
        ok: false,
      }),
    })
    const txt = text(await deleteBookingPages(deps, { args: { pages: ['Demo', 'Intro call'] }, now: NOW, token: 't' }))
    expect(txt).toContain(
      '1. Demo: not deleted: No booking page named Demo. Booking pages: Intro call (slug: intro-call).'
    )
    expect(txt).toContain(
      '2. Intro call (slug: intro-call): not deleted: the mail server says it has upcoming bookings.'
    )
  })
})

describe('deleteBookingPages and the schedules the pages leave', () => {
  const hours = (name: string, over = {}) => ({
    name,
    timeZone: 'Europe/Berlin',
    weeklyHours: [{ days: ['monday' as const], end: '12:00', start: '09:00' }],
    ...over,
  })

  test('removes a schedule only the deleted pages used and names it with its hours', async () => {
    const writes = emptyWrites()
    const prof = profile({
      defaultSchedule: 'Default',
      schedules: [hours('Default'), hours('Demo hours'), hours('Shared'), hours('Holidays', { timeOff: 2 })],
    })
    const deps = fakeBookingDeps(
      [
        page({ id: 'p1', name: 'Old demo', schedule: 'Demo hours', slug: 'old-demo' }),
        page({ id: 'p2', name: 'Shared one', schedule: 'Shared', slug: 'shared-one' }),
        page({ id: 'p3', name: 'Shared two', schedule: 'Shared', slug: 'shared-two' }),
        page({ id: 'p4', name: 'Holiday page', schedule: 'Holidays', slug: 'holiday' }),
        page({ id: 'p5', name: 'On default', schedule: null, slug: 'on-default' }),
      ],
      [],
      [],
      'Europe/Berlin',
      [],
      undefined,
      { profile: prof, writes }
    )
    const txt = text(
      await deleteBookingPages(deps, {
        args: { pages: ['old-demo', 'shared-one', 'holiday', 'on-default'] },
        now: NOW,
        token: 't',
      })
    )
    expect(writes.schedulePatches).toEqual([{ add: [], remove: ['Demo hours'] }])
    expect(txt).toContain('Removed the schedule(s) no page uses any more: Demo hours: Mon 09:00–12:00 (Europe/Berlin).')
    expect(prof.schedules.map((s) => s.name)).toEqual(['Default', 'Shared', 'Holidays'])
  })

  test('a page that is not deleted keeps its schedule', async () => {
    const writes = emptyWrites()
    const prof = profile({ schedules: [hours('Demo hours')] })
    const deps = fakeBookingDeps(
      [page({ id: 'p1', name: 'Old demo', schedule: 'Demo hours', slug: 'old-demo' })],
      [],
      [],
      'Europe/Berlin',
      [],
      undefined,
      {
        destroyOutcome: () => ({
          error: { description: 'no', existingId: null, properties: [], type: 'forbidden' },
          ok: false,
        }),
        profile: prof,
        writes,
      }
    )
    await deleteBookingPages(deps, { args: { pages: ['old-demo'] }, now: NOW, token: 't' })
    expect(writes.schedulePatches).toEqual([])
  })
})
