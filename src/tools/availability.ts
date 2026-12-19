// Whether the server offers one of Stalwart's own features (booking, meeting
// polls) to the account behind a token, which decides whether that feature's
// tools are offered (mcp/handler.ts).

import { bearerAuthorization, type JmapLive, type StalwartCall } from '../jmap/index.ts'
import { logger } from '../logger/index.ts'

export type FeatureAvailability = (token: string) => Promise<boolean>

const DEFAULT_TTL_SECONDS = 300
const FAILURE_TTL_SECONDS = 60

// Per-token answer of `probe`, kept for a few minutes so each MCP request
// does not ask Stalwart again. When Stalwart does not answer, the last answer
// for the token stands, so a hiccup does not take the tools away mid-session;
// with none yet, the tools are left out. Either is kept for a minute, so an
// outage does not make every request wait on a check.
export const makeAvailability = (
  live: JmapLive,
  probe: (call: StalwartCall) => Promise<boolean>,
  feature: string,
  ttlSeconds: number = DEFAULT_TTL_SECONDS
): FeatureAvailability => {
  const cache = new Map<string, { available: boolean; exp: number }>()
  return async (token) => {
    const nowSec = Math.floor(Date.now() / 1000)
    const hit = cache.get(token)
    if (hit && hit.exp > nowSec) {
      return hit.available
    }
    for (const [key, entry] of cache) {
      // An expired answer stays a little longer as the fallback for a failed check.
      if (entry.exp + ttlSeconds <= nowSec) {
        cache.delete(key)
      }
    }
    try {
      const authorization = bearerAuthorization(token)
      const available = await probe({ authorization, session: await live.getSession(authorization) })
      cache.set(token, { available, exp: nowSec + ttlSeconds })
      return available
    } catch (err) {
      logger.warn({ err, feature }, 'availability check failed; keeping the last answer')
      const available = hit?.available ?? false
      cache.set(token, { available, exp: nowSec + Math.min(ttlSeconds, FAILURE_TTL_SECONDS) })
      return available
    }
  }
}
