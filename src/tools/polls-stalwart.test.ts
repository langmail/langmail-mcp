// Live-Stalwart test for meeting polls (Stalwart 1.3): pins the x:Poll and
// x:PollResponse properties jmap/polls.ts reads and the seeding path
// test-support/poll-seed.ts and the meeting-poll agent eval use, proves the
// availability check says yes and that list_meeting_polls reports a seeded
// poll right, and writes down what Stalwart does on the writes the later
// poll tools make (issues #234 to #237):
//
// - A JMAP PollResponse create emails the participant an invitation at once.
//   With votes, it counts as answered (responded; declined when every vote
//   is no); without, as invited. So a test or eval seeds answers over JMAP,
//   not through the poll's public page.
// - `remind: true` emails a reminder to every participant who has not
//   answered and has not turned reminders off. Stalwart refuses it
//   (pollReminderTooSoon) while every such participant was invited or
//   reminded less than an hour ago, so the test proves that refusal; who a
//   reminder reaches is read from Stalwart's source (remind_participants in
//   crates/scheduling/src/poll/hooks.rs at v1.3.0), not observed here.
// - `status: cancelled` emails "Poll cancelled" to every participant, answered
//   or not.
// - Setting `outcome` (with status scheduled) emails "Time chosen" to every
//   participant, answered or not, and puts the meeting on the calendar.
// - A JMAP create gets none of the account's x:CalendarSettings
//   pollDefaults: an unset property takes Stalwart's own default, so a tool
//   that wants the user's defaults must read and pass them. Stalwart's web
//   interface applies them itself; this is not a defect.
// - Destroying a poll destroys its participants.
//
// Skips unless STALWART_ADMIN_URL is set, so a normal `bun test` run stays
// hermetic. Run locally against the shared dev compose
// (infra/dev/stalwart/docker-compose.yml, domain bootstrapped by
// `bun run stalwart:setup`):
//   STALWART_ADMIN_URL=http://127.0.0.1:9090 bun test polls-stalwart

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import { makeJmapLive, type PollRecord, pollResponsesGet, pollsGet } from '../jmap/index.ts'
import { createPoll, deletePolls, type PollSeedAccount, pollJmap } from '../test-support/poll-seed.ts'
import { listMeetingPolls } from './list-meeting-polls.ts'
import { makePollAvailability } from './poll-common.ts'

const ADMIN_URL = process.env.STALWART_ADMIN_URL
const ADMIN_AUTH =
  process.env.STALWART_ADMIN_AUTHORIZATION ?? `Basic ${Buffer.from('admin:devpassword').toString('base64')}`
const DOMAIN = 'langmail.me'
const HOUR_MS = 3_600_000
// A poll's share link: <base>/poll/<linkId>.
const POLL_LINK_RE = /\/poll\/[a-z0-9]+$/u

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
  const body = (await res.json()) as { methodResponses?: [string, Record<string, unknown>, string][] }
  const [name, payload] = body.methodResponses?.[0] ?? []
  if (name === 'error' || !payload) {
    throw new Error(`${method} failed: ${JSON.stringify(body)}`)
  }
  return payload
}

interface TestAccount extends PollSeedAccount {
  address: string
  adminId: string
  mailAccountId: string
}

const makeAccount = async (localPart: string): Promise<TestAccount> => {
  const domainQuery = await adminCall('x:Domain/query', { filter: { name: DOMAIN } })
  const domainId = (domainQuery.ids as string[] | undefined)?.[0]
  if (!domainId) {
    throw new Error(`domain ${DOMAIN} missing — run 'bun run stalwart:setup' first`)
  }
  const created = await adminCall('x:Account/set', {
    create: { a1: { '@type': 'User', domainId, name: localPart, roles: { '@type': 'User' } } },
  })
  const adminId = (created.created as { a1?: { id?: string } } | undefined)?.a1?.id ?? ''
  const minted = await adminCall('x:AppPassword/set', {
    accountId: adminId,
    create: { ap1: { allowedIps: {}, description: 'mcp e2e', permissions: { '@type': 'Inherit' } } },
  })
  const secret = (minted.created as { ap1?: { secret?: string } } | undefined)?.ap1?.secret
  const address = `${localPart}@${DOMAIN}`
  const authorization = `Basic ${Buffer.from(`${address}:${secret}`).toString('base64')}`
  const session = (await (await fetch(`${ADMIN_URL}/.well-known/jmap`, { headers: { authorization } })).json()) as {
    apiUrl: string
    primaryAccounts: Record<string, string>
  }
  return {
    accountId: session.primaryAccounts['urn:stalwart:jmap'] as string,
    address,
    adminId,
    apiUrl: session.apiUrl,
    authorization,
    mailAccountId: session.primaryAccounts['urn:ietf:params:jmap:mail'] as string,
  }
}

const subjects = async (account: TestAccount): Promise<string[]> => {
  const res = await fetch(account.apiUrl, {
    body: JSON.stringify({
      methodCalls: [
        ['Email/query', { accountId: account.mailAccountId }, '0'],
        [
          'Email/get',
          {
            '#ids': { name: 'Email/query', path: '/ids', resultOf: '0' },
            accountId: account.mailAccountId,
            properties: ['subject'],
          },
          '1',
        ],
      ],
      using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'],
    }),
    headers: { authorization: account.authorization, 'content-type': 'application/json' },
    method: 'POST',
  })
  const body = (await res.json()) as { methodResponses: [string, { list?: { subject?: string }[] }, string][] }
  return body.methodResponses[1]?.[1].list?.map((e) => e.subject ?? '') ?? []
}

// Waits until the account has a message whose subject contains `text` for
// the poll titled `title`; local delivery is asynchronous.
const waitForMail = async (account: TestAccount, text: string, title: string): Promise<boolean> => {
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline) {
    if ((await subjects(account)).some((s) => s.includes(text) && s.includes(title))) {
      return true
    }
    await Bun.sleep(300)
  }
  return false
}

// Two days out at 09:00 UTC, and the days after.
const startsFrom = (count: number): Date[] => {
  const first = new Date()
  first.setUTCDate(first.getUTCDate() + 2)
  first.setUTCHours(9, 0, 0, 0)
  return Array.from({ length: count }, (_, i) => new Date(first.getTime() + i * 24 * HOUR_MS))
}

live('meeting polls against live Stalwart', () => {
  const stamp = Date.now()
  let owner: TestAccount
  let ben: TestAccount
  let carla: TestAccount
  const pollIds: string[] = []
  // Fixed once, so a run across midnight UTC checks the times it seeded.
  const starts = startsFrom(3)
  const seed = async (title: string): Promise<string> => {
    const id = await createPoll(owner, {
      minutes: 60,
      participants: [
        { email: 'anna@example.com', name: 'Anna Example', votes: { 0: 'yes' } },
        { email: ben.address, name: 'Ben Example', votes: { 0: 'ifNeedBe', 1: 'no' } },
        { email: carla.address, name: 'Carla Example' },
      ],
      starts,
      title,
    })
    pollIds.push(id)
    return id
  }
  const call = async () => ({ authorization: owner.authorization, session: await sessionOf(owner) })
  const read = async (id: string): Promise<PollRecord> => {
    const found = (await pollsGet(await call())).find((p) => p.id === id)
    if (!found) {
      throw new Error(`poll ${id} not found`)
    }
    return { ...found, responses: (await pollResponsesGet(await call(), [id])).get(id) ?? [] }
  }
  const sessionOf = (account: TestAccount) => makeJmapLive(ADMIN_URL as string).getSession(account.authorization)

  beforeAll(async () => {
    owner = await makeAccount(`mcp-e2e-poll-owner-${stamp}`)
    ben = await makeAccount(`mcp-e2e-poll-ben-${stamp}`)
    carla = await makeAccount(`mcp-e2e-poll-carla-${stamp}`)
  })

  afterAll(async () => {
    if (owner) {
      await deletePolls(owner, pollIds).catch(() => undefined)
    }
    for (const account of [owner, ben, carla]) {
      if (account?.adminId) {
        await adminCall('x:Account/set', { destroy: [account.adminId] }).catch(() => undefined)
      }
    }
  })

  test('the server says it has polls', async () => {
    expect(await makePollAvailability(makeJmapLive(ADMIN_URL as string))(owner.authorization)).toBe(true)
  })

  test('a seeded poll reads back with its times, link and every participant’s answers', async () => {
    const id = await seed('Kickoff')
    const poll = await read(id)
    const isoStarts = starts.map((d) => d.toISOString().replace('.000Z', 'Z'))
    expect(poll).toMatchObject({
      kind: 'times',
      participation: 'openLink',
      status: 'open',
      title: 'Kickoff',
    })
    expect(poll.url).toMatch(POLL_LINK_RE)
    expect(poll.options).toEqual(
      isoStarts.map((start, i) => ({ durationMs: HOUR_MS, key: `t${i}`, kind: 'slot' as const, start }))
    )
    const byName = Object.fromEntries(poll.responses.map((r) => [r.name, r]))
    expect(byName['Anna Example']).toMatchObject({ source: 'invited', status: 'responded', votes: { t0: 'yes' } })
    expect(byName['Ben Example']).toMatchObject({ status: 'responded', votes: { t0: 'ifNeedBe', t1: 'no' } })
    expect(byName['Carla Example']).toMatchObject({ email: carla.address, status: 'invited', votes: {} })
  })

  test('list_meeting_polls answers "how is the kickoff poll going" from it', async () => {
    const text = (
      await listMeetingPolls(
        {
          polls: async () => pollsGet(await call()),
          responses: async (_token, ids) => pollResponsesGet(await call(), ids),
          timeZone: async () => null,
        },
        { args: { poll: 'kickoff' }, token: 'unused' }
      )
    ).content[0]?.text
    expect(text).toContain('Kickoff (id ')
    expect(text).toContain('1 h: yes: Anna Example; if need be: Ben Example')
    expect(text).toContain('1 h: no: Ben Example; left blank: Anna Example')
    expect(text).toContain(`Not answered: Carla Example <${carla.address}>`)
    expect(text).toContain('Anyone else with the link can answer too.')
  })

  test('adding a participant emails them an invitation', async () => {
    expect(await waitForMail(ben, 'invited you to a poll', 'Kickoff')).toBe(true)
    expect(await waitForMail(carla, 'invited you to a poll', 'Kickoff')).toBe(true)
  })

  test('a reminder within an hour of the invitation is refused', async () => {
    const id = pollIds[0] as string
    const set = await pollJmap(owner, 'x:Poll/set', { update: { [id]: { remind: true } } })
    expect((set.notUpdated as Record<string, { type: string }>)[id]?.type).toBe('pollReminderTooSoon')
  })

  test('cancelling a poll emails every participant, answered or not', async () => {
    const id = await seed('Cancel check')
    const set = await pollJmap(owner, 'x:Poll/set', { update: { [id]: { status: 'cancelled' } } })
    expect(Object.keys((set.updated as Record<string, unknown>) ?? {})).toEqual([id])
    expect(await waitForMail(ben, 'Poll cancelled', 'Cancel check')).toBe(true)
    expect(await waitForMail(carla, 'Poll cancelled', 'Cancel check')).toBe(true)
    expect((await read(id)).status).toBe('cancelled')
  })

  test('choosing a time emails every participant, answered or not, and records the time', async () => {
    const id = await seed('Choose check')
    const set = await pollJmap(owner, 'x:Poll/set', {
      update: { [id]: { outcome: { option: 't0' }, status: 'scheduled' } },
    })
    expect(Object.keys((set.updated as Record<string, unknown>) ?? {})).toEqual([id])
    expect(await waitForMail(ben, 'Time chosen', 'Choose check')).toBe(true)
    expect(await waitForMail(carla, 'Time chosen', 'Choose check')).toBe(true)
    const poll = await read(id)
    expect(poll.status).toBe('scheduled')
    expect(poll.outcome?.start).toBe(starts[0]?.toISOString().replace('.000Z', 'Z') ?? '')
  })

  test('a JMAP create ignores the account’s poll defaults', async () => {
    const update = await pollJmap(owner, 'x:CalendarSettings/set', {
      update: { singleton: { 'pollDefaults/allowIfNeedBe': false, 'pollDefaults/participation': 'invitedOnly' } },
    })
    expect(Object.keys((update.updated as Record<string, unknown>) ?? {})).toEqual(['singleton'])
    const id = await createPoll(owner, { minutes: 30, participants: [], starts: startsFrom(1), title: 'Defaults' })
    pollIds.push(id)
    const poll = await read(id)
    expect(poll.allowIfNeedBe).toBe(true)
    expect(poll.participation).toBe('openLink')
  })

  test('destroying a poll destroys its participants', async () => {
    const id = await seed('Destroy check')
    await deletePolls(owner, [id])
    pollIds.splice(pollIds.indexOf(id), 1)
    const left = await pollJmap(owner, 'x:PollResponse/query', { filter: { pollId: id } })
    expect(left.ids).toEqual([])
  })
})
