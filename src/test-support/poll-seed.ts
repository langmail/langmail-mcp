// Seeds meeting polls into a Stalwart 1.3 account, for the poll Stalwart test
// and the meeting-poll agent eval, over JMAP with the owner's credential: a
// poll is an x:Poll create, each participant an x:PollResponse create, with
// votes when they answered. What Stalwart makes of that, and that it emails
// each participant (so use example.com or the dev Stalwart's own accounts):
// tools/polls-stalwart.test.ts.

const USING = ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap']

export interface PollSeedAccount {
  // The account's `urn:stalwart:jmap` id.
  accountId: string
  apiUrl: string
  // `Basic …` for the owner.
  authorization: string
}

export type SeedAnswer = 'yes' | 'ifNeedBe' | 'no'

export interface SeedParticipant {
  email: string
  name: string
  // Answer per time, by its index in `starts`; left out: not answered.
  votes?: Record<number, SeedAnswer>
}

export interface SeedPoll {
  minutes: number
  participants: SeedParticipant[]
  // openLink (Stalwart's default) or invitedOnly.
  participation?: 'openLink' | 'invitedOnly'
  starts: Date[]
  title: string
}

export const pollJmap = async (
  account: PollSeedAccount,
  method: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> => {
  const res = await fetch(account.apiUrl, {
    body: JSON.stringify({ methodCalls: [[method, { accountId: account.accountId, ...args }, '0']], using: USING }),
    headers: { authorization: account.authorization, 'content-type': 'application/json' },
    method: 'POST',
  })
  const body = (await res.json()) as { methodResponses: [string, Record<string, unknown>, string][] }
  const [name, payload] = body.methodResponses[0] ?? []
  if (name !== method || !payload) {
    throw new Error(`${method} failed: ${JSON.stringify(body)}`)
  }
  return payload
}

const iso = (d: Date): string => d.toISOString().replace('.000Z', 'Z')

// Creates the poll and its participants; returns the poll's id.
export const createPoll = async (account: PollSeedAccount, poll: SeedPoll): Promise<string> => {
  const options = Object.fromEntries(
    poll.starts.map((start, i) => [
      `t${i}`,
      { when: { '@type': 'Slot', duration: poll.minutes * 60_000, start: iso(start) } },
    ])
  )
  const set = await pollJmap(account, 'x:Poll/set', {
    create: {
      p: {
        kind: { '@type': 'Times', options },
        title: poll.title,
        ...(poll.participation ? { participation: poll.participation } : {}),
      },
    },
  })
  const id = (set.created as Record<string, { id: string }> | undefined)?.p?.id
  if (!id) {
    throw new Error(`x:Poll/set did not create ${poll.title}: ${JSON.stringify(set)}`)
  }
  if (poll.participants.length > 0) {
    const create = Object.fromEntries(
      poll.participants.map((p, i) => [
        `r${i}`,
        {
          email: p.email,
          name: p.name,
          pollId: id,
          votes: Object.fromEntries(Object.entries(p.votes ?? {}).map(([t, answer]) => [`t${t}`, { answer }])),
        },
      ])
    )
    const responses = await pollJmap(account, 'x:PollResponse/set', { create }).catch(async (error: unknown) => {
      await deletePolls(account, [id])
      throw error
    })
    const made = Object.keys((responses.created as Record<string, unknown> | undefined) ?? {})
    if (made.length !== poll.participants.length) {
      await deletePolls(account, [id])
      throw new Error(`x:PollResponse/set did not create every participant: ${JSON.stringify(responses)}`)
    }
  }
  return id
}

// Deletes the polls; Stalwart deletes their participants with them.
export const deletePolls = async (account: PollSeedAccount, ids: string[]): Promise<void> => {
  if (ids.length > 0) {
    await pollJmap(account, 'x:Poll/set', { destroy: ids })
  }
}
