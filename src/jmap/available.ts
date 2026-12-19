// Whether the server offers one of Stalwart's own object types to an account:
// booking (jmap/booking.ts) and meeting polls (jmap/polls.ts). No session
// capability names them, so the probe asks the server directly with a query
// of one: a Stalwart without the type answers the method as unknown, and one
// with it turned off refuses it.

import { jmapCall, methodResponse } from './request.ts'
import { accountIdForMail, JmapError } from './session.ts'
import { type JmapSession } from './types.ts'

const USING = ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap']

const NO_FEATURE_ERRORS = new Set(['accountNotSupportedByMethod', 'forbidden', 'unknownCapability', 'unknownMethod'])
const NO_FEATURE_STATUSES = new Set([400, 403])

// The check runs before every first request of a token, so it gets a short
// deadline of its own rather than the 30 s every other JMAP call has.
const PROBE_TIMEOUT_MS = 5000

export interface StalwartCall {
  authorization: string
  session: JmapSession
}

// Stalwart keeps its own objects on the account that owns the mail.
export const stalwartAccountId = (session: JmapSession): string =>
  session.primaryAccounts['urn:stalwart:jmap'] ?? accountIdForMail(session)

// True when the server answers `method` (an `x:<Type>/query`), false on one
// of the answers above; anything else throws.
export const methodAvailable = async ({ authorization, session }: StalwartCall, method: string): Promise<boolean> => {
  let resp: Awaited<ReturnType<typeof jmapCall>>
  try {
    resp = await jmapCall(
      { apiUrl: session.apiUrl, authorization },
      { methodCalls: [[method, { accountId: stalwartAccountId(session), limit: 1 }, '0']], using: USING },
      PROBE_TIMEOUT_MS
    )
  } catch (error) {
    if (error instanceof JmapError && NO_FEATURE_STATUSES.has(error.status)) {
      return false
    }
    throw error
  }
  try {
    methodResponse(resp, method, '0')
    return true
  } catch (error) {
    if (error instanceof JmapError && NO_FEATURE_ERRORS.has(error.errorType ?? '')) {
      return false
    }
    throw error
  }
}
