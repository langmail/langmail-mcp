// Meeting polls (Stalwart 1.3): the `x:Poll` and `x:PollResponse` objects
// under `urn:stalwart:jmap`, read with the user's own credential. A poll
// proposes times; each response is one participant, invited by email or
// answering through the poll's link, with an answer per time. The properties
// read here are pinned against the dev Stalwart in
// tools/polls-stalwart.test.ts. Whether the server has polls at all:
// `pollsAvailable`.

import { methodAvailable, type StalwartCall, stalwartAccountId } from './available.ts'
import { jmapCall, methodResponse } from './request.ts'

const USING = ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap']

export type PollStatus = 'open' | 'closed' | 'scheduled' | 'cancelled' | 'archived'
export type PollAnswer = 'yes' | 'ifNeedBe' | 'no'
// invited: emailed, not opened; opened: opened the poll, not answered;
// responded: answered; declined: answered no to every time; pending: answered
// through the link and has not confirmed their email yet, so Stalwart does
// not count it.
export type PollResponseStatus = 'invited' | 'opened' | 'responded' | 'declined' | 'pending'

// One proposed time: a slot with a start and length, or a whole day.
export type PollOptionRecord =
  | { durationMs: number; key: string; kind: 'slot'; start: string }
  | { date: string; key: string; kind: 'allDay' }

export interface PollResponseRecord {
  email: string | null
  id: string
  name: string | null
  // invited: added by the organizer (emailed); openLink: answered through the
  // link; organizer: the user's own answers.
  source: string
  status: PollResponseStatus
  // Answer per option key; a time the participant left blank is missing.
  votes: Record<string, PollAnswer>
}

export interface PollComment {
  author: string
  createdAt: string
  text: string
}

export interface PollRecord {
  allowIfNeedBe: boolean
  // Stalwart's own setting for what a blank means; the tool reports blanks
  // as blanks either way.
  blankIsNo: boolean
  comments: PollComment[]
  createdAt: string
  deadline: string | null
  id: string
  // Grid polls (a range of days and hours, not proposed times) have no
  // options here. In Stalwart's order; the tool sorts them in the user's zone.
  kind: 'times' | 'grid'
  options: PollOptionRecord[]
  // The chosen time of a scheduled poll.
  outcome: { durationMs: number | null; start: string | null } | null
  // openLink: anyone with the link may answer; invitedOnly: only invitees.
  participation: string
  responses: PollResponseRecord[]
  status: PollStatus
  title: string
  // The share link.
  url: string | null
}

const POLL_PROPERTIES = [
  'allowIfNeedBe',
  'blankIsNo',
  'comments',
  'createdAt',
  'deadline',
  'kind',
  'outcome',
  'participation',
  'status',
  'title',
  'url',
]
const RESPONSE_PROPERTIES = ['email', 'name', 'source', 'status', 'votes']

interface RawOption {
  when?: { '@type'?: string; date?: string; duration?: number; start?: string }
}
interface RawPoll {
  allowIfNeedBe?: boolean
  blankIsNo?: boolean
  comments?: Record<string, { author?: string; createdAt?: string; text?: string }> | null
  createdAt?: string
  deadline?: string | null
  id: string
  kind?: { '@type'?: string; options?: Record<string, RawOption> }
  outcome?: { duration?: number | null; start?: string | null } | null
  participation?: string
  status?: PollStatus
  title?: string
  url?: string | null
}
interface RawResponse {
  email?: string | null
  id: string
  name?: string | null
  source?: string
  status?: PollResponseStatus
  votes?: Record<string, { answer?: PollAnswer }> | null
}

const toOption = (key: string, raw: RawOption): PollOptionRecord | null => {
  const when = raw.when
  if (when?.['@type'] === 'Slot' && when.start) {
    return { durationMs: when.duration ?? 0, key, kind: 'slot', start: when.start }
  }
  if (when?.['@type'] === 'AllDay' && when.date) {
    return { date: when.date, key, kind: 'allDay' }
  }
  return null
}

const toResponse = (raw: RawResponse): PollResponseRecord => ({
  email: raw.email ?? null,
  id: raw.id,
  name: raw.name ?? null,
  source: raw.source ?? 'invited',
  status: raw.status ?? 'invited',
  votes: Object.fromEntries(
    Object.entries(raw.votes ?? {}).flatMap(([key, vote]) => (vote.answer ? [[key, vote.answer]] : []))
  ),
})

const toPoll = (raw: RawPoll, responses: PollResponseRecord[]): PollRecord => {
  const options = Object.entries(raw.kind?.options ?? {})
    .map(([key, option]) => toOption(key, option))
    .filter((option): option is PollOptionRecord => option !== null)
  return {
    allowIfNeedBe: raw.allowIfNeedBe ?? true,
    blankIsNo: raw.blankIsNo ?? true,
    comments: Object.values(raw.comments ?? {})
      .map((c) => ({ author: c.author ?? '', createdAt: c.createdAt ?? '', text: c.text ?? '' }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    createdAt: raw.createdAt ?? '',
    deadline: raw.deadline ?? null,
    id: raw.id,
    kind: raw.kind?.['@type'] === 'Grid' ? 'grid' : 'times',
    options,
    outcome: raw.outcome ? { durationMs: raw.outcome.duration ?? null, start: raw.outcome.start ?? null } : null,
    participation: raw.participation ?? 'openLink',
    responses,
    status: raw.status ?? 'open',
    title: raw.title ?? '',
    url: raw.url ?? null,
  }
}

// Stalwart gets at most 500 objects per call; it caps a poll's invitations
// well below that.
const QUERY_LIMIT = 500
// Stalwart takes at most 16 method calls per request: two per poll.
const POLLS_PER_REQUEST = 8

// Every poll of the account, newest first, without participants
// (`responses` is empty: pollResponsesGet fills it).
export const pollsGet = async ({ authorization, session }: StalwartCall): Promise<PollRecord[]> => {
  const accountId = stalwartAccountId(session)
  const resp = await jmapCall(
    { apiUrl: session.apiUrl, authorization },
    {
      methodCalls: [
        ['x:Poll/query', { accountId, limit: QUERY_LIMIT }, 'pq'],
        [
          'x:Poll/get',
          {
            '#ids': { name: 'x:Poll/query', path: '/ids', resultOf: 'pq' },
            accountId,
            properties: POLL_PROPERTIES,
          },
          'pg',
        ],
      ],
      using: USING,
    }
  )
  const polls = methodResponse<{ list?: RawPoll[] }>(resp, 'x:Poll/get', 'pg').list ?? []
  return polls.map((raw) => toPoll(raw, [])).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

// The participants of each poll, by poll id: one query filtered by poll per
// poll, so a poll's participants never compete with other polls' for the
// query limit.
export const pollResponsesGet = async (
  { authorization, session }: StalwartCall,
  pollIds: string[]
): Promise<Map<string, PollResponseRecord[]>> => {
  const accountId = stalwartAccountId(session)
  const byPoll = new Map<string, PollResponseRecord[]>()
  for (let i = 0; i < pollIds.length; i += POLLS_PER_REQUEST) {
    const chunk = pollIds.slice(i, i + POLLS_PER_REQUEST)
    const resp = await jmapCall(
      { apiUrl: session.apiUrl, authorization },
      {
        methodCalls: chunk.flatMap((pollId, j) => [
          ['x:PollResponse/query', { accountId, filter: { pollId }, limit: QUERY_LIMIT }, `q${j}`],
          [
            'x:PollResponse/get',
            {
              '#ids': { name: 'x:PollResponse/query', path: '/ids', resultOf: `q${j}` },
              accountId,
              properties: RESPONSE_PROPERTIES,
            },
            `g${j}`,
          ],
        ]) as [string, Record<string, unknown>, string][],
        using: USING,
      }
    )
    chunk.forEach((pollId, j) => {
      const list = methodResponse<{ list?: RawResponse[] }>(resp, 'x:PollResponse/get', `g${j}`).list ?? []
      byPoll.set(pollId, list.map(toResponse))
    })
  }
  return byPoll
}

// Whether the server offers meeting polls to this account (jmap/available.ts).
export const pollsAvailable = (call: StalwartCall): Promise<boolean> => methodAvailable(call, 'x:Poll/query')
