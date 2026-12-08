// Integration tests for the CalDAV adapter against a *real* server.
//
// Our unit tests mock the tool `Deps`, so the tsdav-backed client in
// client.ts — REPORT/multiget, PUT/DELETE, URL + filename handling — is
// never exercised. That's exactly where the "delete 404s" bug lived: we
// assumed the stored object is named `${uid}.ics`. These tests drive the
// live client against Radicale (started in CI) over Basic auth, including
// the filename≠UID regression.
//
// They skip unless CALDAV_BASE_URL / _USERNAME / _PASSWORD are set, so the
// normal `bun test` run stays hermetic. CI sets them; see the caldav job in
// .github/workflows/release.yml. Run locally with:
//   CALDAV_BASE_URL=http://127.0.0.1:5232 CALDAV_USERNAME=test \
//   CALDAV_PASSWORD=test bun test caldav-integration

import { beforeAll, describe, expect, test } from 'bun:test'
import { createCalendarObject } from 'tsdav'

import { parseEvents } from '../ical/index.ts'
import { deleteCalendarEvent, makeLiveDeps as makeDeleteDeps } from '../tools/delete-calendar-event.ts'
import { listCalendarEvents, makeLiveDeps as makeListDeps } from '../tools/list-calendar-events.ts'
import { listTasks, listTasksInput, makeLiveDeps as makeListTasksDeps } from '../tools/list-tasks.ts'
import { makeLiveDeps as makeRespondDeps, respondToEvent } from '../tools/respond-to-event.ts'
import {
  type CalDavConfig,
  createCalendar,
  deleteEvent,
  fetchCalendarList,
  fetchEvent,
  fetchEvents,
  fetchTaskLists,
  putEvent,
  updateEvent,
  withTrailingSlash,
} from './client.ts'
import { buildInvite } from './ical.ts'
import { spliceOccurrenceOverride } from './occurrence.ts'

const BASE = process.env.CALDAV_BASE_URL
const USER = process.env.CALDAV_USERNAME
const PASS = process.env.CALDAV_PASSWORD

// The credential threaded through the client is ignored by Basic auth; the
// header comes from cfg.authHeaders. Use a marker so a stray Bearer is obvious.
const TOKEN = 'integration-basic-auth'

const UUID_ICS_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.ics$/u

const live = BASE && USER && PASS ? describe : describe.skip

live('caldav client against a live server', () => {
  const base = BASE as string
  const user = USER as string
  const basic = `Basic ${btoa(`${user}:${PASS as string}`)}`
  const cfg: CalDavConfig = { authHeaders: () => ({ authorization: basic }), serverUrl: base }
  const calendarUrl = withTrailingSlash(`${base}/${user}/mcp-it`)

  const invite = (uid: string, title: string, rrule?: string): string =>
    buildInvite({
      attendees: ['guest@example.com'],
      end: new Date('2026-06-12T10:30:00Z'),
      organizer: `${user}@example.com`,
      start: new Date('2026-06-12T10:00:00Z'),
      title,
      uid,
      ...(rrule ? { rrule } : {}),
    })

  beforeAll(async () => {
    // Provision the calendar collection. 201 = created; 405/409 = already
    // exists (idempotent). Anything else is a real setup failure (bad URL or
    // auth) worth surfacing here rather than as confusing 404s in every test.
    const res = await fetch(calendarUrl, { headers: { authorization: basic }, method: 'MKCALENDAR' })
    if (!res.ok && res.status !== 405 && res.status !== 409) {
      throw new Error(`MKCALENDAR ${calendarUrl} failed: ${res.status}`)
    }
  })

  test('create → fetch → update → delete round-trips', async () => {
    const uid = `lifecycle-${Date.now()}@mcp-it`
    await putEvent(cfg, { calendarUrl, ical: invite(uid, 'Original'), token: TOKEN })

    const created = await fetchEvent(cfg, { calendarUrl, token: TOKEN, uid })
    expect(created).not.toBeNull()
    expect(created?.data).toContain('SUMMARY:Original')

    await updateEvent(cfg, {
      ical: invite(uid, 'Updated'),
      token: TOKEN,
      url: created?.url ?? '',
      ...(created?.etag ? { etag: created.etag } : {}),
    })

    const updated = await fetchEvent(cfg, { calendarUrl, token: TOKEN, uid })
    expect(updated?.data).toContain('SUMMARY:Updated')

    await deleteEvent(cfg, {
      token: TOKEN,
      url: updated?.url ?? '',
      ...(updated?.etag ? { etag: updated.etag } : {}),
    })
    expect(await fetchEvent(cfg, { calendarUrl, token: TOKEN, uid })).toBeNull()
  })

  // Recurrence (RRULE) round-trip against the real server: a recurring VEVENT
  // must survive the PUT, come back with its RRULE intact, surface as `repeats:`
  // through the list tool, and re-rule cleanly on update. Unit tests only prove
  // we *emit* the RRULE — this proves Radicale stores and returns it unmangled.
  test('recurring event round-trips its RRULE through create → list → update → delete', async () => {
    const uid = `recurring-${Date.now()}@mcp-it`
    await putEvent(cfg, { calendarUrl, ical: invite(uid, 'Weekly sync', 'FREQ=WEEKLY;BYDAY=TH'), token: TOKEN })

    const created = await fetchEvent(cfg, { calendarUrl, token: TOKEN, uid })
    expect(created?.data).toContain('RRULE:FREQ=WEEKLY;BYDAY=TH')

    // The list tool parses the stored RRULE back out and renders it as `repeats:`.
    const list = await listCalendarEvents(makeListDeps(cfg), { args: { calendarUrl }, token: TOKEN })
    expect(list.content[0]?.text).toContain('repeats: FREQ=WEEKLY;BYDAY=TH')

    // Re-rule the whole series (here: weekdays, bounded by COUNT). The new rule
    // must replace the old one, not accumulate a second RRULE line.
    await updateEvent(cfg, {
      ical: invite(uid, 'Weekly sync', 'FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=12'),
      token: TOKEN,
      url: created?.url ?? '',
      ...(created?.etag ? { etag: created.etag } : {}),
    })

    const updated = await fetchEvent(cfg, { calendarUrl, token: TOKEN, uid })
    expect(updated?.data).toContain('RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=12')
    expect(updated?.data).not.toContain('FREQ=WEEKLY;BYDAY=TH')

    await deleteEvent(cfg, {
      token: TOKEN,
      url: updated?.url ?? '',
      ...(updated?.etag ? { etag: updated.etag } : {}),
    })
    expect(await fetchEvent(cfg, { calendarUrl, token: TOKEN, uid })).toBeNull()
  })

  // Cancelling one occurrence must NOT DELETE the resource: the master and the
  // other occurrences live in the same object. Prove against the real server
  // that the delete tool PUTs an EXDATE back (keeping the resource), that the
  // cancelled instant is excluded, and that a whole-series delete still 404s the
  // resource. (Radicale does no scheduling, so iMIP fan-out is out of scope
  // here — the Stalwart e2e covers that the PUT is accepted by the scheduler.)
  test('cancels one occurrence via EXDATE (PUT, not DELETE); whole-series delete still 404s', async () => {
    const uid = `cancel-occurrence-${Date.now()}@mcp-it`
    // Weekly on Tuesdays from 2026-06-16, so 2026-06-23T10:00:00Z is occurrence #2.
    await putEvent(cfg, { calendarUrl, ical: invite(uid, 'Weekly sync', 'FREQ=WEEKLY;BYDAY=TU'), token: TOKEN })

    const occurrence = '2026-06-23T10:00:00Z'
    const cancelled = await deleteCalendarEvent(makeDeleteDeps(cfg), {
      args: { calendarUrl, recurrenceId: occurrence, uid },
      token: TOKEN,
    })
    expect(cancelled.isError).toBeUndefined()
    expect(cancelled.content[0]?.text).toContain('cancelled')

    // The resource survives and now carries the EXDATE alongside the untouched
    // master RRULE — and no override for the cancelled instant.
    const afterCancel = await fetchEvent(cfg, { calendarUrl, token: TOKEN, uid })
    expect(afterCancel).not.toBeNull()
    expect(afterCancel?.data).toContain('EXDATE:20260623T100000Z')
    expect(afterCancel?.data).toContain('RRULE:FREQ=WEEKLY;BYDAY=TU')
    expect(afterCancel?.data).not.toContain('RECURRENCE-ID:20260623T100000Z')

    // Whole-series delete (no recurrenceId) removes the resource entirely.
    const wholeSeries = await deleteCalendarEvent(makeDeleteDeps(cfg), { args: { calendarUrl, uid }, token: TOKEN })
    expect(wholeSeries.isError).toBeUndefined()
    expect(await fetchEvent(cfg, { calendarUrl, token: TOKEN, uid })).toBeNull()
  })

  // The edited-then-cancelled shape: an occurrence is first overridden (a
  // RECURRENCE-ID VEVENT spliced beside the master), then cancelled. The cancel
  // must drop that override (so no orphan dangles beside the EXDATE) — unlike the
  // plain-series test above, here an override genuinely exists first, so the
  // "override is gone" assertion actually bites.
  test('cancelling an overridden occurrence drops the override and adds an EXDATE', async () => {
    const uid = `cancel-override-${Date.now()}@mcp-it`
    await putEvent(cfg, { calendarUrl, ical: invite(uid, 'Weekly sync', 'FREQ=WEEKLY;BYDAY=TU'), token: TOKEN })

    const occurrence = '2026-06-23T10:00:00Z'
    // Splice an override for that occurrence and PUT it back, so the stored object
    // carries master + one RECURRENCE-ID override.
    const series = await fetchEvent(cfg, { calendarUrl, token: TOKEN, uid })
    const override = buildInvite({
      attendees: ['guest@example.com'],
      end: new Date('2026-06-23T12:00:00Z'),
      organizer: `${user}@example.com`,
      recurrenceId: new Date(occurrence),
      sequence: 1,
      start: new Date('2026-06-23T11:00:00Z'),
      title: 'Weekly sync (moved)',
      uid,
    })
    await updateEvent(cfg, {
      ical: spliceOccurrenceOverride(series?.data ?? '', override, occurrence),
      token: TOKEN,
      url: series?.url ?? '',
      ...(series?.etag ? { etag: series.etag } : {}),
    })
    const withOverride = await fetchEvent(cfg, { calendarUrl, token: TOKEN, uid })
    expect(withOverride?.data).toContain('RECURRENCE-ID:20260623T100000Z')

    // Cancel that occurrence: the override is dropped and an EXDATE takes its place.
    const cancelled = await deleteCalendarEvent(makeDeleteDeps(cfg), {
      args: { calendarUrl, recurrenceId: occurrence, uid },
      token: TOKEN,
    })
    expect(cancelled.isError).toBeUndefined()

    const afterCancel = await fetchEvent(cfg, { calendarUrl, token: TOKEN, uid })
    expect(afterCancel?.data).toContain('EXDATE:20260623T100000Z')
    expect(afterCancel?.data).not.toContain('RECURRENCE-ID:20260623T100000Z')
    const events = parseEvents(afterCancel?.data ?? '')
    expect(events).toHaveLength(1)
    expect(events[0]?.recurrence).toBeDefined()

    await deleteEvent(cfg, {
      token: TOKEN,
      url: afterCancel?.url ?? '',
      ...(afterCancel?.etag ? { etag: afterCancel.etag } : {}),
    })
  })

  test('finds and deletes an event whose filename differs from its UID (regression)', async () => {
    const uid = `mismatch-${Date.now()}@mcp-it`
    // Store under a server-style name unrelated to the UID — the exact shape
    // that used to 404 because the client guessed `${uid}.ics`.
    const filename = `server-named-${Date.now()}.ics`
    await createCalendarObject({
      calendar: { url: calendarUrl },
      filename,
      headers: { authorization: basic },
      iCalString: invite(uid, 'Mismatch'),
    })

    const found = await fetchEvent(cfg, { calendarUrl, token: TOKEN, uid })
    expect(found).not.toBeNull()
    // Matched on the parsed UID, not the filename: the real href is the
    // server-chosen name, which bears no relation to the UID.
    expect(found?.url).toContain(filename)

    await deleteEvent(cfg, {
      token: TOKEN,
      url: found?.url ?? '',
      ...(found?.etag ? { etag: found.etag } : {}),
    })
    expect(await fetchEvent(cfg, { calendarUrl, token: TOKEN, uid })).toBeNull()
  })

  // putEvent used to name the resource `${uid}.ics`, and our UIDs carried a
  // domain, so every created event landed under a name containing a raw `@`.
  //
  // What this proves is that the name *we* send survives a real server's
  // storage and comes back in the href unchanged — the CI server is Radicale,
  // which has none of Stalwart's encoding behaviour, so it cannot prove
  // anything about Stalwart or Apple. The guard that we never derive the name
  // from the payload is the hermetic `putEvent` test in client.test.ts.
  test('stores a created event under a URL-safe name containing no "@" (regression)', async () => {
    const uid = `resource-name-${Date.now()}@mcp-it`
    await putEvent(cfg, { calendarUrl, ical: invite(uid, 'Resource name'), token: TOKEN })

    const stored = await fetchEvent(cfg, { calendarUrl, token: TOKEN, uid })
    expect(stored).not.toBeNull()

    const href = stored?.url ?? ''
    const resourceName = href.slice(href.lastIndexOf('/') + 1)
    expect(resourceName).not.toContain('@')
    expect(resourceName).not.toContain('%40')
    // And it is unrelated to the UID, per RFC 4791 §5.3.2 / §11.
    expect(resourceName).not.toContain('resource-name-')
    expect(resourceName).toMatch(UUID_ICS_RE)

    await deleteEvent(cfg, { token: TOKEN, url: href, ...(stored?.etag ? { etag: stored.etag } : {}) })
  })

  test('fetchEvents lists every stored event regardless of filename', async () => {
    const a = `multi-a-${Date.now()}@mcp-it`
    const b = `multi-b-${Date.now()}@mcp-it`
    await putEvent(cfg, { calendarUrl, ical: invite(a, 'A'), token: TOKEN })
    await createCalendarObject({
      calendar: { url: calendarUrl },
      filename: `b-${Date.now()}.ics`,
      headers: { authorization: basic },
      iCalString: invite(b, 'B'),
    })

    const data = (await fetchEvents(cfg, { calendarUrl, token: TOKEN })).map((o) => o.data).join('\n')
    expect(data).toContain(a)
    expect(data).toContain(b)

    for (const uid of [a, b]) {
      const obj = await fetchEvent(cfg, { calendarUrl, token: TOKEN, uid })
      await deleteEvent(cfg, { token: TOKEN, url: obj?.url ?? '', ...(obj?.etag ? { etag: obj.etag } : {}) })
    }
  })

  // End-to-end through the actual MCP tools (discover → resolve → collection
  // query → parse/format) — the same "Collection query" path that 404s when
  // the live server is unhealthy. Drives the tools the agent calls, not just
  // the client functions.
  test('list_calendar_events tool returns seeded events with their UIDs', async () => {
    const uid = `tool-list-${Date.now()}@mcp-it`
    await putEvent(cfg, { calendarUrl, ical: invite(uid, 'Tool Listed'), token: TOKEN })

    const result = await listCalendarEvents(makeListDeps(cfg), { args: { calendarUrl }, token: TOKEN })
    expect(result.isError).toBeUndefined()
    const text = result.content[0]?.text ?? ''
    expect(text).toContain('Tool Listed')
    expect(text).toContain(`uid: ${uid}`)

    const obj = await fetchEvent(cfg, { calendarUrl, token: TOKEN, uid })
    await deleteEvent(cfg, { token: TOKEN, url: obj?.url ?? '', ...(obj?.etag ? { etag: obj.etag } : {}) })
  })

  // The read half of the attendee-edit fix: a stored event's attendees must
  // survive the PUT and come back through the list tool, so a caller can read
  // the current membership from Langmail instead of an external mirror. Unit
  // tests prove we parse attendees; this proves Radicale stores and returns them.
  test('list_calendar_events surfaces the stored attendees so they read from Langmail', async () => {
    const uid = `attendees-${Date.now()}@mcp-it`
    await putEvent(cfg, {
      calendarUrl,
      ical: buildInvite({
        attendees: ['kai@atelier.example', 'mika.sandor@example.com', 'jo.brightwater@example.com'],
        end: new Date('2026-06-12T10:30:00Z'),
        organizer: `${user}@example.com`,
        start: new Date('2026-06-12T10:00:00Z'),
        title: 'Attendee readback',
        uid,
      }),
      token: TOKEN,
    })

    const result = await listCalendarEvents(makeListDeps(cfg), { args: { calendarUrl }, token: TOKEN })
    const text = result.content[0]?.text ?? ''
    expect(text).toContain('attendees:')
    expect(text).toContain('kai@atelier.example')
    expect(text).toContain('mika.sandor@example.com')
    expect(text).toContain('jo.brightwater@example.com')

    const obj = await fetchEvent(cfg, { calendarUrl, token: TOKEN, uid })
    await deleteEvent(cfg, { token: TOKEN, url: obj?.url ?? '', ...(obj?.etag ? { etag: obj.etag } : {}) })
  })

  test('listing a calendar with no events returns an empty result, not an error', async () => {
    // A dedicated, never-populated collection guarantees emptiness regardless
    // of test ordering — mirrors the reported repro (delete all → list → []).
    const emptyUrl = withTrailingSlash(`${base}/${user}/mcp-it-empty`)
    const res = await fetch(emptyUrl, { headers: { authorization: basic }, method: 'MKCALENDAR' })
    if (!res.ok && res.status !== 405 && res.status !== 409) {
      throw new Error(`MKCALENDAR ${emptyUrl} failed: ${res.status}`)
    }

    expect(await fetchEvents(cfg, { calendarUrl: emptyUrl, token: TOKEN })).toEqual([])

    const result = await listCalendarEvents(makeListDeps(cfg), { args: { calendarUrl: emptyUrl }, token: TOKEN })
    expect(result.isError).toBeUndefined()
    expect(result.content[0]?.text).toContain('No events found')
  })

  // MKCALENDAR path: the new collection lands under the principal's
  // calendar-home-set, carries the requested display name, and is immediately
  // discoverable by fetchCalendarList — i.e. usable by create_calendar_event.
  test('createCalendar makes a discoverable collection with the requested name', async () => {
    const name = `Marketing ${Date.now()}`
    const url = await createCalendar(cfg, { color: '#FF6600', name, token: TOKEN })
    expect(url).toContain(base)

    const calendars = await fetchCalendarList(cfg, TOKEN)
    const created = calendars.find((c) => withTrailingSlash(c.url) === withTrailingSlash(url))
    expect(created).toBeDefined()
    expect(created?.displayName).toBe(name)

    // Clean up the collection so repeated local runs don't accumulate calendars
    // (the event tests delete what they create; keep parity).
    await fetch(url, { headers: { authorization: basic }, method: 'DELETE' })
  })

  test('delete_calendar_event tool removes an event addressed by UID (filename differs)', async () => {
    const uid = `tool-del-${Date.now()}@mcp-it`
    await createCalendarObject({
      calendar: { url: calendarUrl },
      filename: `tool-del-named-${Date.now()}.ics`,
      headers: { authorization: basic },
      iCalString: invite(uid, 'Tool Delete'),
    })

    const result = await deleteCalendarEvent(makeDeleteDeps(cfg), { args: { calendarUrl, uid }, token: TOKEN })
    expect(result.isError).toBeUndefined()
    expect(result.content[0]?.text).toContain('deleted')
    expect(await fetchEvent(cfg, { calendarUrl, token: TOKEN, uid })).toBeNull()
  })

  // The respond_to_event "CI moment": PUT an event whose ATTENDEE is our user
  // with PARTSTAT=NEEDS-ACTION, run the tool against the live server, and
  // assert the stored object now reads PARTSTAT=ACCEPTED. discover is stubbed
  // to a fixed address — Radicale doesn't expose calendar-user-address-set, so
  // the real discovery yields no organizer (other tool tests sidestep it the
  // same way); fetchEvent / updateEvent are the real client.
  test('respond_to_event flips the stored PARTSTAT to ACCEPTED', async () => {
    const uid = `rsvp-${Date.now()}@mcp-it`
    const me = `${user}@example.com`
    await putEvent(cfg, {
      calendarUrl,
      ical: buildInvite({
        attendees: [me],
        end: new Date('2026-06-12T10:30:00Z'),
        organizer: 'organizer@example.com',
        start: new Date('2026-06-12T10:00:00Z'),
        title: 'Invite to RSVP',
        uid,
      }),
      token: TOKEN,
    })

    const seeded = await fetchEvent(cfg, { calendarUrl, token: TOKEN, uid })
    expect(seeded?.data).toContain('PARTSTAT=NEEDS-ACTION')

    const deps = {
      ...makeRespondDeps(cfg),
      discover: () =>
        Promise.resolve({
          calendars: [{ displayName: '', url: calendarUrl }],
          defaultCalendarUrl: calendarUrl,
          organizer: me,
        }),
    }
    const result = await respondToEvent(deps, { args: { calendarUrl, response: 'accept', uid }, token: TOKEN })
    expect(result.isError).toBeUndefined()
    expect(result.content[0]?.text).toContain('Invite to RSVP')

    const updated = await fetchEvent(cfg, { calendarUrl, token: TOKEN, uid })
    expect(updated?.data).toContain('PARTSTAT=ACCEPTED')
    expect(updated?.data).not.toContain('PARTSTAT=NEEDS-ACTION')

    await deleteEvent(cfg, { token: TOKEN, url: updated?.url ?? '', ...(updated?.etag ? { etag: updated.etag } : {}) })
  })

  // A task app's list is a collection that holds only VTODOs. It is a task
  // list (list_tasks reads it), never a calendar: list_calendars and the event
  // tools must not see it, and the event listing must not show its tasks.
  test('a task-only collection is a task list: list_tasks reads it, the calendar side never sees it', async () => {
    const listUrl = withTrailingSlash(`${base}/${user}/mcp-it-tasks-${Date.now()}`)
    const mk = await fetch(listUrl, {
      body:
        '<?xml version="1.0" encoding="utf-8"?><C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">' +
        '<D:set><D:prop><D:displayname>Groceries</D:displayname><C:supported-calendar-component-set>' +
        '<C:comp name="VTODO"/></C:supported-calendar-component-set></D:prop></D:set></C:mkcalendar>',
      headers: { authorization: basic, 'content-type': 'application/xml' },
      method: 'MKCALENDAR',
    })
    expect(mk.status).toBe(201)
    try {
      await createCalendarObject({
        calendar: { url: listUrl },
        filename: 'oat-milk.ics',
        headers: { authorization: basic },
        iCalString: [
          'BEGIN:VCALENDAR',
          'VERSION:2.0',
          'PRODID:-//Example Corp//Tasks//EN',
          'BEGIN:VTODO',
          'UID:oat-milk@mcp-it',
          'DTSTAMP:20261201T090000Z',
          'SUMMARY:Oat milk',
          'DUE;VALUE=DATE:20261210',
          'PRIORITY:1',
          'DESCRIPTION:Two cartons',
          'END:VTODO',
          'END:VCALENDAR',
          '',
        ].join('\r\n'),
      })

      const taskLists = await fetchTaskLists(cfg, TOKEN)
      expect(taskLists.map((l) => withTrailingSlash(l.url))).toContain(listUrl)
      const calendars = await fetchCalendarList(cfg, TOKEN)
      expect(calendars.map((c) => withTrailingSlash(c.url))).not.toContain(listUrl)

      // No task here names an email, so the JMAP side is never reached.
      const noJmap = {
        getSession: () => Promise.reject(new Error('no JMAP')),
        resolveAccountId: () => Promise.reject(new Error('no JMAP')),
      }
      const deps = { ...makeListTasksDeps(cfg, () => Promise.resolve('UTC'), noJmap) }
      const result = await listTasks(deps, {
        args: listTasksInput.parse({ list: 'groceries' }),
        now: new Date('2026-12-07T12:00:00Z'),
        token: TOKEN,
      })
      const text = result.content[0]?.text ?? ''
      expect(text).toContain('1. Oat milk\n   due: 2026-12-10\n   priority: high\n   list: Groceries')
      expect(text).toContain('notes: Two cartons')
      expect(text).toContain('id: oat-milk@mcp-it')

      // The event side reads VEVENTs only, so the task is no event even when
      // the collection is named directly.
      expect(await fetchEvents(cfg, { calendarUrl: listUrl, token: TOKEN })).toEqual([])
    } finally {
      await fetch(listUrl, { headers: { authorization: basic }, method: 'DELETE' })
    }
  })
})
