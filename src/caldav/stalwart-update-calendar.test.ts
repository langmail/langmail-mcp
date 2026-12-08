// E2E for update_calendar and update_task_list against a REAL Stalwart. The unit tests prove the
// tool picks the right calendar and the client builds a PROPPATCH; this proves
// Stalwart accepts that PROPPATCH and hands the new name and color back on the
// next discovery — the round trip an agent relies on when it renames a
// calendar and then addresses it by the new name.
//
// Skips unless STALWART_ADMIN_URL is set, so a normal `bun test` run stays
// hermetic. Run locally against the shared dev compose
// (infra/dev/stalwart/docker-compose.yml, domain bootstrapped by
// `bun run stalwart:setup`):
//   STALWART_ADMIN_URL=http://127.0.0.1:9090 bun test stalwart-update-calendar

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { listTasks, listTasksInput, makeLiveDeps as makeListTasksDeps } from '../tools/list-tasks.ts'
import { makeLiveDeps, updateCalendar } from '../tools/update-calendar.ts'
import { makeLiveDeps as makeUpdateTaskListDeps, updateTaskList } from '../tools/update-task-list.ts'
import {
  type CalDavConfig,
  createCalendar,
  discoverAccount,
  fetchCalendarList,
  fetchTaskLists,
  putEvent,
} from './client.ts'

const ADMIN_URL = process.env.STALWART_ADMIN_URL
const ADMIN_AUTH =
  process.env.STALWART_ADMIN_AUTHORIZATION ?? `Basic ${Buffer.from('admin:devpassword').toString('base64')}`
const DOMAIN = 'langmail.me'
const TOKEN = 'e2e-basic-auth' // ignored — cfg.authHeaders carries Basic auth

// The last path segment of a collection URL, to get at its calendar home.
const LAST_SEGMENT_RE = /[^/]+\/$/u

const live = ADMIN_URL ? describe : describe.skip

// Minimal admin JMAP call (x:-prefixed management methods; see
// services/auth/src/stalwart/admin-client.ts for the full contract).
const adminCall = async (method: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
  const res = await fetch(`${ADMIN_URL}/jmap/`, {
    body: JSON.stringify({
      methodCalls: [[method, args, '0']],
      using: ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'],
    }),
    headers: { authorization: ADMIN_AUTH, 'content-type': 'application/json' },
    method: 'POST',
  })
  if (res.status !== 200) {
    throw new Error(`${method} returned HTTP ${res.status}`)
  }
  const body = (await res.json()) as { methodResponses?: [string, Record<string, unknown>, string][] }
  const [name, payload] = body.methodResponses?.[0] ?? []
  if (name === 'error' || !payload) {
    throw new Error(`${method} failed: ${JSON.stringify(body)}`)
  }
  return payload
}

live('update_calendar against live Stalwart — PROPPATCH round trip', () => {
  const localPart = `mcp-e2e-cal-${Date.now()}`
  let accountId: string
  let cfg: CalDavConfig
  let defaultUrl: string
  let basic: string

  beforeAll(async () => {
    const domainQuery = await adminCall('x:Domain/query', { filter: { name: DOMAIN } })
    const domainId = (domainQuery.ids as string[] | undefined)?.[0]
    if (!domainId) {
      throw new Error(`domain ${DOMAIN} missing — run 'bun run stalwart:setup' first`)
    }

    const created = await adminCall('x:Account/set', {
      create: { a1: { '@type': 'User', domainId, name: localPart, roles: { '@type': 'User' } } },
    })
    const account = (created.created as { a1?: { id?: string } } | undefined)?.a1
    if (!account?.id) {
      throw new Error(`account not created: ${JSON.stringify(created)}`)
    }
    accountId = account.id

    const minted = await adminCall('x:AppPassword/set', {
      accountId,
      create: { ap1: { allowedIps: {}, description: 'mcp e2e', permissions: { '@type': 'Inherit' } } },
    })
    const secret = (minted.created as { ap1?: { secret?: string } } | undefined)?.ap1?.secret
    if (!secret) {
      throw new Error(`app password not created: ${JSON.stringify(minted)}`)
    }
    basic = `Basic ${Buffer.from(`${localPart}@${DOMAIN}:${secret}`).toString('base64')}`
    cfg = { authHeaders: () => ({ authorization: basic }), serverUrl: ADMIN_URL as string }

    const discovery = await discoverAccount(cfg, TOKEN)
    if (!discovery.defaultCalendarUrl) {
      throw new Error(`discovery found no default calendar: ${JSON.stringify(discovery)}`)
    }
    defaultUrl = discovery.defaultCalendarUrl
  })

  afterAll(async () => {
    // Throwaway principal; destroying it also drops its calendar data.
    if (accountId) {
      await adminCall('x:Account/set', { destroy: [accountId] })
    }
  })

  test('renames and recolors the default calendar picked by its current name', async () => {
    const before = (await fetchCalendarList(cfg, TOKEN)).find((c) => c.url === defaultUrl)
    expect(before?.displayName).toBeTruthy()

    const result = await updateCalendar(makeLiveDeps(cfg), {
      args: { calendar: before?.displayName ?? '', color: '#2E6FD8', name: 'Business' },
      token: TOKEN,
    })
    expect(result.isError).toBeUndefined()

    const after = (await fetchCalendarList(cfg, TOKEN)).find((c) => c.url === defaultUrl)
    expect(after?.displayName).toBe('Business')
    expect(after?.color?.toUpperCase()).toStartWith('#2E6FD8')
  })

  test('recolors a calendar picked by URL and leaves its name alone', async () => {
    const url = await createCalendar(cfg, { name: 'Side project', token: TOKEN })

    const result = await updateCalendar(makeLiveDeps(cfg), {
      args: { calendar: url, color: '#7FA6C9' },
      token: TOKEN,
    })
    expect(result.isError).toBeUndefined()

    const after = (await fetchCalendarList(cfg, TOKEN)).find((c) => c.url === url)
    expect(after?.displayName).toBe('Side project')
    expect(after?.color?.toUpperCase()).toStartWith('#7FA6C9')
  })

  // A task app's list holds only VTODOs; a calendar of the same name sits
  // beside it. update_task_list renames and recolors the list, list_tasks
  // shows the new name, and the calendar keeps its own.
  test('update_task_list renames and recolors a task-only list and leaves the same-named calendar alone', async () => {
    const listUrl = `${defaultUrl.replace(LAST_SEGMENT_RE, '')}mcp-e2e-errands-${Date.now()}/`
    const mk = await fetch(listUrl, {
      body:
        '<?xml version="1.0" encoding="utf-8"?><C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">' +
        '<D:set><D:prop><D:displayname>Work</D:displayname><C:supported-calendar-component-set>' +
        '<C:comp name="VTODO"/></C:supported-calendar-component-set></D:prop></D:set></C:mkcalendar>',
      headers: { authorization: basic, 'content-type': 'application/xml' },
      method: 'MKCALENDAR',
    })
    expect(mk.status).toBe(201)
    const workCalendar = await createCalendar(cfg, { color: '#7FA6C9', name: 'Work', token: TOKEN })
    await putEvent(cfg, {
      calendarUrl: listUrl,
      ical: [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Example Corp//Tasks//EN',
        'BEGIN:VTODO',
        'UID:oat-milk@mcp-e2e',
        'DTSTAMP:20261201T090000Z',
        'SUMMARY:Oat milk',
        'END:VTODO',
        'END:VCALENDAR',
        '',
      ].join('\r\n'),
      token: TOKEN,
    })

    const result = await updateTaskList(makeUpdateTaskListDeps(cfg), {
      args: { color: '#D83B2E', list: 'work', name: 'Shopping' },
      token: TOKEN,
    })
    expect(result.content[0]?.text).toStartWith('Task list "Work" updated')

    const list = (await fetchTaskLists(cfg, TOKEN)).find((l) => l.url === listUrl)
    expect(list?.displayName).toBe('Shopping')
    expect(list?.color?.toUpperCase()).toStartWith('#D83B2E')
    const calendar = (await fetchCalendarList(cfg, TOKEN)).find((c) => c.url === workCalendar)
    expect(calendar?.displayName).toBe('Work')
    expect(calendar?.color?.toUpperCase()).toStartWith('#7FA6C9')

    // No task here names an email, so the JMAP side is never reached.
    const noJmap = {
      getSession: () => Promise.reject(new Error('no JMAP')),
      resolveAccountId: () => Promise.reject(new Error('no JMAP')),
    }
    const listed = await listTasks(
      makeListTasksDeps(cfg, () => Promise.resolve('UTC'), noJmap),
      {
        args: listTasksInput.parse({ list: 'shopping' }),
        token: TOKEN,
      }
    )
    expect(listed.content[0]?.text).toContain('1. Oat milk\n   list: Shopping')
  })
})
