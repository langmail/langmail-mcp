import { describe, expect, test } from 'bun:test'

import { type BookingSchedule } from '../jmap/index.ts'
import { emptyWrites, fakeBookingDeps, page, profile } from './booking-test-fixtures.ts'
import { deleteBookingSchedules } from './delete-booking-schedules.ts'

const text = (r: { content: { text: string }[] }) => r.content[0]?.text ?? ''

const hours = (name: string, over: Partial<BookingSchedule> = {}): BookingSchedule => ({
  name,
  timeZone: 'Europe/Berlin',
  weeklyHours: [{ days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'], end: '17:00', start: '09:00' }],
  ...over,
})

const setup = (patchRefused = false) => {
  const writes = emptyWrites()
  const prof = profile({
    defaultSchedule: 'Work hours',
    schedules: [
      hours('Work hours'),
      hours('Coffee'),
      hours('Old hours', { weeklyHours: [{ days: ['monday'], end: '12:00', start: '08:00' }] }),
      hours('Summer hours', { dateOverrides: 3, timeOff: 1 }),
      hours('Hosts'),
    ],
  })
  const deps = fakeBookingDeps(
    [
      page({ id: 'p1', name: 'Intro call', schedule: null, slug: 'intro-call' }),
      page({ id: 'p2', name: 'Coffee chat', schedule: 'Coffee', slug: 'coffee-chat' }),
      page({ hostSchedules: ['Hosts'], id: 'p3', name: 'Round robin', schedule: 'Coffee', slug: 'round-robin' }),
    ],
    [],
    [],
    'Europe/Berlin',
    [],
    undefined,
    {
      ...(patchRefused
        ? { patchError: () => ({ description: 'no', existingId: null, properties: [], type: 'forbidden' }) }
        : {}),
      profile: prof,
      writes,
    }
  )
  return { deps, prof, writes }
}

describe('deleteBookingSchedules', () => {
  test('removes unused schedules and refuses the default and those pages use, each with its own outcome', async () => {
    const { deps, prof, writes } = setup()
    const result = await deleteBookingSchedules(deps, {
      args: { schedules: ['old HOURS', 'Summer hours', 'Coffee', 'Work hours', 'Hosts', 'Nope', 'old hours'] },
      token: 't',
    })
    expect(result.isError).toBeUndefined()
    expect(writes.schedulePatches).toEqual([{ add: [], remove: ['Old hours', 'Summer hours'] }])
    expect(prof.schedules.map((s) => s.name)).toEqual(['Work hours', 'Coffee', 'Hosts'])
    const txt = text(result)
    expect(txt).toStartWith('Removed 2 of 7 schedule(s).')
    expect(txt).toContain('1. Old hours: removed. It had Mon 08:00–12:00 (Europe/Berlin).')
    expect(txt).toContain(
      '2. Summer hours: removed. It had Mon–Fri 09:00–17:00 (Europe/Berlin). Its 3 date override(s) and 1 time-off period(s) went with it.'
    )
    expect(txt).toContain('3. Coffee: not removed: pages use it: Coffee chat, Round robin.')
    expect(txt).toContain('4. Work hours: not removed: it is the default schedule')
    expect(txt).toContain('5. Hosts: not removed: pages use it: Round robin.')
    expect(txt).toContain('6. Nope: not removed: no schedule has this name. Schedules: Work hours:')
    expect(txt).toContain('7. old hours: named twice; see above.')
    expect(txt).toContain('The user has 3 of the 10 schedules the mail server keeps.')
  })

  test('is an error when nothing was removed', async () => {
    const { deps } = setup(true)
    const result = await deleteBookingSchedules(deps, { args: { schedules: ['Old hours'] }, token: 't' })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(
      '1. Old hours: not removed: the mail server refused it: no. list_booking_pages shows the schedules as they are.'
    )
  })
})
