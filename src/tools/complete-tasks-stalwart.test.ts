// Live-Stalwart e2e for complete_tasks. The unit tests prove what it writes;
// this proves Stalwart takes the rewritten object under its ETag and the
// completed copy beside it, and hands both back the way list_tasks reads them:
// a task ticked off with its completion time, every line another app wrote
// kept, a repeating task at its next occurrence and the occurrence's copy
// completed, and a re-run changing nothing.
//
// The check that Apple Reminders and Tasks.org show this shape is this
// round-trip: no task app runs here.
//
// Skips unless STALWART_ADMIN_URL is set, so a normal `bun test` run stays
// hermetic. Run locally against the shared dev compose
// (infra/dev/stalwart/docker-compose.yml, domain bootstrapped by
// `bun run stalwart:setup`):
//   STALWART_ADMIN_URL=http://127.0.0.1:9090 bun test complete-tasks-stalwart

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { type CalDavConfig, discoverAccount, fetchTasks, putEvent } from '../caldav/client.ts'
import { parseTodos } from '../ical/index.ts'
import { completeTasks, completeTasksInput, makeLiveDeps } from './complete-tasks.ts'
import { listTasks, listTasksInput, makeLiveDeps as makeListDeps } from './list-tasks.ts'

const ADMIN_URL = process.env.STALWART_ADMIN_URL
const ADMIN_AUTH =
  process.env.STALWART_ADMIN_AUTHORIZATION ?? `Basic ${Buffer.from('admin:devpassword').toString('base64')}`
const DOMAIN = 'langmail.me'
const TOKEN = 'e2e-basic-auth' // ignored — the deps pin Basic auth
const ZONE = 'Europe/Berlin'

const live = ADMIN_URL ? describe : describe.skip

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

const calendar = (...lines: string[]): string =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Apple Inc.//Reminders//EN', ...lines, 'END:VCALENDAR', ''].join('\r\n')

live('complete_tasks against live Stalwart', () => {
  const run = Date.now()
  const localPart = `mcp-e2e-complete-${run}`
  let accountId = ''
  let cfg: CalDavConfig
  let calendarUrl = ''
  const bill = `bill-${run}`
  const rent = `rent-${run}`

  const noJmap = {
    getSession: () => Promise.reject(new Error('unused')),
    resolveAccountId: () => Promise.reject(new Error('unused')),
  }
  const deps = () => makeLiveDeps(cfg, () => Promise.resolve(ZONE))
  const complete = async (args: Record<string, unknown>): Promise<string> => {
    const result = await completeTasks(deps(), { args: completeTasksInput.parse(args), token: TOKEN })
    return result.content[0]?.text ?? ''
  }
  const list = async (status: 'open' | 'completed'): Promise<string> => {
    const result = await listTasks(
      makeListDeps(cfg, () => Promise.resolve(ZONE), noJmap),
      {
        args: listTasksInput.parse({ status }),
        token: TOKEN,
      }
    )
    return result.content[0]?.text ?? ''
  }
  const stored = async (uid: string): Promise<string> =>
    (await fetchTasks(cfg, { calendarUrl, token: TOKEN })).find((o) => parseTodos(o.data).some((t) => t.uid === uid))
      ?.data ?? ''

  beforeAll(async () => {
    const domainQuery = await adminCall('x:Domain/query', { filter: { name: DOMAIN } })
    const domainId = (domainQuery.ids as string[] | undefined)?.[0]
    if (!domainId) {
      throw new Error(`domain ${DOMAIN} missing — run 'bun run stalwart:setup' first`)
    }
    const created = await adminCall('x:Account/set', {
      create: { a1: { '@type': 'User', domainId, name: localPart, roles: { '@type': 'User' } } },
    })
    accountId = (created.created as { a1?: { id?: string } } | undefined)?.a1?.id ?? ''
    const minted = await adminCall('x:AppPassword/set', {
      accountId,
      create: { ap1: { allowedIps: {}, description: 'mcp e2e', permissions: { '@type': 'Inherit' } } },
    })
    const secret = (minted.created as { ap1?: { secret?: string } } | undefined)?.ap1?.secret
    const basic = `Basic ${Buffer.from(`${localPart}@${DOMAIN}:${secret}`).toString('base64')}`
    cfg = { authHeaders: () => ({ authorization: basic }), serverUrl: ADMIN_URL as string }
    calendarUrl = (await discoverAccount(cfg, TOKEN)).defaultCalendarUrl as string

    await putEvent(cfg, {
      calendarUrl,
      ical: calendar(
        'BEGIN:VTODO',
        `UID:${bill}`,
        'DTSTAMP:20261201T080000Z',
        'SUMMARY:Pay the electricity bill',
        'DESCRIPTION:Customer number 4711',
        'CATEGORIES:bills',
        'X-APPLE-SORT-ORDER:740000000',
        'DUE;VALUE=DATE:20261210',
        'STATUS:NEEDS-ACTION',
        'BEGIN:VALARM',
        'ACTION:DISPLAY',
        'TRIGGER;VALUE=DATE-TIME:20261210T080000Z',
        'END:VALARM',
        'END:VTODO'
      ),
      token: TOKEN,
    })
    await putEvent(cfg, {
      calendarUrl,
      ical: calendar(
        'BEGIN:VTODO',
        `UID:${rent}`,
        'DTSTAMP:20261101T080000Z',
        'SUMMARY:Pay rent',
        'DTSTART;VALUE=DATE:20261201',
        'DUE;VALUE=DATE:20261201',
        'RRULE:FREQ=MONTHLY;COUNT=12',
        'END:VTODO'
      ),
      token: TOKEN,
    })
  })

  afterAll(async () => {
    if (accountId) {
      await adminCall('x:Account/set', { destroy: [accountId] })
    }
  })

  test('ticks off a task and an occurrence; Stalwart stores both and hands them back', async () => {
    const text = await complete({ ids: [bill, `${rent}#2026-12-01`] })
    expect(text).toStartWith('Ticked off 2 of 2 task(s).')
    expect(text).toContain(`The next occurrence is open: ${rent}#2027-01-01, due 2027-01-01.`)

    const billData = await stored(bill)
    expect(parseTodos(billData)[0]).toMatchObject({ percentComplete: 100, status: 'COMPLETED' })
    for (const kept of [
      'DESCRIPTION:Customer number 4711',
      'CATEGORIES:bills',
      'X-APPLE-SORT-ORDER:740000000',
      'TRIGGER;VALUE=DATE-TIME:20261210T080000Z',
    ]) {
      expect(billData).toContain(kept)
    }

    const rentData = await stored(rent)
    expect(rentData).toContain('DUE;VALUE=DATE:20270101')
    expect(rentData).toContain('COUNT=11')
    const copy = parseTodos(await stored(`${rent}#2026-12-01`))[0]
    expect(copy).toMatchObject({ due: '2026-12-01', status: 'COMPLETED', title: 'Pay rent' })

    const open = await list('open')
    expect(open).toContain(`id: ${rent}#2027-01-01`)
    expect(open).not.toContain(`id: ${bill}`)
    const done = await list('completed')
    expect(done).toContain(`id: ${bill}`)
    expect(done).toContain(`id: ${rent}#2026-12-01`)
  })

  test('a re-run changes nothing, and a reopened task is open again', async () => {
    const before = await stored(rent)
    const again = await complete({ ids: [bill, `${rent}#2026-12-01`] })
    expect(again).toStartWith('Ticked off 0 of 2 task(s).')
    expect(await stored(rent)).toBe(before)

    const reopened = await complete({ ids: [bill], state: 'open' })
    expect(reopened).toStartWith('Reopened 1 of 1 task(s).')
    expect(parseTodos(await stored(bill))[0]?.status).toBe('NEEDS-ACTION')
    expect(await list('open')).toContain(`id: ${bill}`)
  })
})
