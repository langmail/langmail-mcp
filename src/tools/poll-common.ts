// What the meeting-poll tools share: the reads behind them and whether the
// server offers polls to an account at all, which decides whether those tools
// are offered (mcp/handler.ts). The poll tools register only behind that
// check.

import { type AccountTimeZoneResolver } from '../caldav/account-settings.ts'
import {
  bearerAuthorization,
  type JmapLive,
  type PollRecord,
  type PollResponseRecord,
  pollResponsesGet,
  pollsAvailable,
  pollsGet,
} from '../jmap/index.ts'
import { type FeatureAvailability, makeAvailability } from './availability.ts'

export interface PollDeps {
  // Every poll of the account, newest first, without participants.
  polls: (token: string) => Promise<PollRecord[]>
  // The participants of these polls, by poll id.
  responses: (token: string, pollIds: string[]) => Promise<Map<string, PollResponseRecord[]>>
  // The account's time zone, or null for UTC.
  timeZone: (token: string) => Promise<string | null>
}

export const makeLiveDeps = (live: JmapLive, resolveTimeZone: AccountTimeZoneResolver): PollDeps => {
  const call = async (token: string) => {
    const authorization = bearerAuthorization(token)
    return { authorization, session: await live.getSession(authorization) }
  }
  return {
    polls: async (token) => pollsGet(await call(token)),
    responses: async (token, pollIds) => pollResponsesGet(await call(token), pollIds),
    timeZone: resolveTimeZone,
  }
}

// Per-token answer to "does this account have meeting polls?" (availability.ts).
export const makePollAvailability = (live: JmapLive, ttlSeconds?: number): FeatureAvailability =>
  makeAvailability(live, pollsAvailable, 'polls', ttlSeconds)
