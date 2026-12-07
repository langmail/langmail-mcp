// Live-Stalwart e2e for tasks made from an email. The unit tests prove what
// create_task writes and what list_tasks prints; this proves Stalwart stores a
// task with its due date, alert and email link and hands them back, and that
// list_tasks finds the email of a task Apple Mail made, which carries only a
// `message:` URL, by reading Message-IDs (emailIdsByMessageId).
//
// It also pins the upstream defect that lookup works around: Stalwart answers
// an Email/query `header` condition on Message-ID with nothing
// (docs/upstream/stalwart/email-query-cannot-match-message-id.md). When that
// test fails, Stalwart can query by Message-ID and the workaround can go.
//
// Skips unless STALWART_ADMIN_URL is set, so a normal `bun test` run stays
// hermetic. Run locally against the shared dev compose
// (infra/dev/stalwart/docker-compose.yml, domain bootstrapped by
// `bun run stalwart:setup`):
//   STALWART_ADMIN_URL=http://127.0.0.1:9090 bun test tasks-stalwart

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { type CalDavConfig, discoverAccount, fetchTasks, putEvent } from '../caldav/client.ts'
import { parseTodos } from '../ical/index.ts'
import { emailIdsByMessageId, emailSource } from '../jmap/index.ts'
import { untilIndexed } from '../search-index-test-wait.ts'
import { type CreateTaskDeps, createTask, createTaskInput, makeLiveDeps as makeCreateDeps } from './create-task.ts'
import { EMAIL_LOOKUP_WINDOW, type ListTasksDeps, listTasks, listTasksInput, makeLiveDeps } from './list-tasks.ts'

const ADMIN_URL = process.env.STALWART_ADMIN_URL
const ADMIN_AUTH =
  process.env.STALWART_ADMIN_AUTHORIZATION ?? `Basic ${Buffer.from('admin:devpassword').toString('base64')}`
const DOMAIN = 'langmail.me'
const TOKEN = 'e2e-basic-auth' // ignored — the deps pin Basic auth
const USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail']
const ID_LINE_RE = /^id: (.+)$/mu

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

live('tasks made from an email against live Stalwart', () => {
  const run = Date.now()
  const localPart = `mcp-e2e-tasks-${run}`
  const invoiceMessageId = `invoice-${run}@billing.example.com`
  const parcelMessageId = `parcel-${run}@shop.example.net`
  let accountId = ''
  let mailAccountId = ''
  let basic = ''
  let apiUrl = ''
  let cfg: CalDavConfig
  let calendarUrl = ''
  const emails: Record<string, string> = {}

  const jmap = async (methodCalls: unknown[]) => {
    const res = await fetch(apiUrl, {
      body: JSON.stringify({ methodCalls, using: USING }),
      headers: { authorization: basic, 'content-type': 'application/json' },
      method: 'POST',
    })
    return ((await res.json()) as { methodResponses: [string, Record<string, unknown>, string][] }).methodResponses
  }

  const importEmail = async (uploadUrl: string, inboxId: string, messageId: string, subject: string) => {
    const raw = [
      'From: Example Billing <billing@example.com>',
      `To: ${localPart}@${DOMAIN}`,
      `Subject: ${subject}`,
      `Message-ID: <${messageId}>`,
      `Date: ${new Date(run - 3_600_000).toUTCString()}`,
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Please pay by Friday.',
    ].join('\r\n')
    const up = await fetch(uploadUrl.replace('{accountId}', mailAccountId), {
      body: raw,
      headers: { authorization: basic, 'content-type': 'message/rfc822' },
      method: 'POST',
    })
    const { blobId } = (await up.json()) as { blobId: string }
    const [[, result] = []] = await jmap([
      ['Email/import', { accountId: mailAccountId, emails: { i: { blobId, mailboxIds: { [inboxId]: true } } } }, '0'],
    ])
    const id = (result?.created as { i?: { id: string } } | undefined)?.i?.id
    if (!id) {
      throw new Error(`Email/import failed: ${JSON.stringify(result)}`)
    }
    return id
  }

  const createDeps = (): CreateTaskDeps => ({
    ...makeCreateDeps(cfg, () => Promise.resolve('Europe/Berlin'), {
      getSession: () => Promise.reject(new Error('unused')),
      resolveAccountId: () => Promise.reject(new Error('unused')),
    }),
    emailSource: (_token, id) => emailSource({ accountId: mailAccountId, apiUrl, authorization: basic, id }),
  })

  const listDeps = (): ListTasksDeps => ({
    ...makeLiveDeps(cfg, () => Promise.resolve('Europe/Berlin'), {
      getSession: () => Promise.reject(new Error('unused')),
      resolveAccountId: () => Promise.reject(new Error('unused')),
    }),
    emailIdsByMessageId: (_token, lookups) =>
      emailIdsByMessageId({
        accountId: mailAccountId,
        apiUrl,
        authorization: basic,
        lookups,
        window: EMAIL_LOOKUP_WINDOW,
      }),
  })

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
    basic = `Basic ${Buffer.from(`${localPart}@${DOMAIN}:${secret}`).toString('base64')}`
    cfg = { authHeaders: () => ({ authorization: basic }), serverUrl: ADMIN_URL as string }

    const session = (await (
      await fetch(`${ADMIN_URL}/.well-known/jmap`, { headers: { authorization: basic } })
    ).json()) as {
      apiUrl: string
      primaryAccounts: Record<string, string>
      uploadUrl: string
    }
    apiUrl = session.apiUrl
    mailAccountId = session.primaryAccounts['urn:ietf:params:jmap:mail'] as string
    const [[, inbox] = []] = await jmap([
      ['Mailbox/query', { accountId: mailAccountId, filter: { role: 'inbox' } }, '0'],
    ])
    const inboxId = (inbox?.ids as string[] | undefined)?.[0] ?? ''
    emails.invoice = await importEmail(session.uploadUrl, inboxId, invoiceMessageId, 'Invoice 2026-118')
    emails.parcel = await importEmail(session.uploadUrl, inboxId, parcelMessageId, 'Your parcel')

    const discovery = await discoverAccount(cfg, TOKEN)
    calendarUrl = discovery.defaultCalendarUrl as string
  })

  afterAll(async () => {
    if (accountId) {
      await adminCall('x:Account/set', { destroy: [accountId] })
    }
  })

  test('upstream: an Email/query header condition on Message-ID finds nothing', async () => {
    // Wait until the import is searchable, so an empty answer is the defect, not the index lag.
    await untilIndexed(
      async () =>
        (await jmap([['Email/query', { accountId: mailAccountId, filter: { text: 'parcel' } }, '0']]))[0]?.[1],
      (r) => ((r?.ids as string[] | undefined) ?? []).length > 0,
      'the parcel email'
    )
    const [[, byHeader] = []] = await jmap([
      ['Email/query', { accountId: mailAccountId, filter: { header: ['Message-ID', `<${parcelMessageId}>`] } }, '0'],
    ])
    expect(byHeader?.ids).toEqual([])
  })

  test('create_task from an email → Stalwart stores it → list_tasks leads back to the email', async () => {
    const created = await createTask(createDeps(), {
      args: createTaskInput.parse({
        due: '2026-12-11',
        fromEmail: emails.invoice,
        priority: 'high',
        remindAt: '2026-12-11T09:00:00',
        title: 'Pay the invoice',
      }),
      token: TOKEN,
    })
    const text = created.content[0]?.text ?? ''
    expect(created.isError).toBeFalsy()
    const uid = ID_LINE_RE.exec(text)?.[1] as string

    const stored = (await fetchTasks(cfg, { calendarUrl, token: TOKEN })).find((o) =>
      parseTodos(o.data).some((t) => t.uid === uid)
    )
    const data = stored?.data ?? ''
    expect(data).toContain('DUE;VALUE=DATE:20261211')
    expect(data).toContain('TRIGGER;VALUE=DATE-TIME:20261211T080000Z')
    expect(parseTodos(data)[0]).toMatchObject({ emailId: emails.invoice, priority: 1, title: 'Pay the invoice' })

    // A task Apple Mail made: only the message: URL.
    await putEvent(cfg, {
      calendarUrl,
      ical: [
        'BEGIN:VCALENDAR',
        'VERSION:2.0',
        'PRODID:-//Apple Inc.//Reminders//EN',
        'BEGIN:VTODO',
        `UID:apple-${run}`,
        'DTSTAMP:20261207T120000Z',
        `CREATED:${new Date(run).toISOString().replace(/[-:]/gu, '').slice(0, 15)}Z`,
        'SUMMARY:Track the parcel',
        `URL:message:%3C${parcelMessageId}%3E`,
        'END:VTODO',
        'END:VCALENDAR',
        '',
      ].join('\r\n'),
      token: TOKEN,
    })

    const listed = await listTasks(listDeps(), { args: listTasksInput.parse({}), token: TOKEN })
    const listedText = listed.content[0]?.text ?? ''
    expect(listedText).toContain(`email: ${emails.invoice}`)
    expect(listedText).toContain(`email: ${emails.parcel}`)
  })
})
