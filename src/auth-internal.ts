// Auth's internal endpoints, the server's only way to Langmail's own data:
// the day's agent-activity row (activity/record-agent-activity.ts), the
// calendar shares (calendar-feeds/shares.ts, calendar-feeds/live-deps.ts) and
// the user's own domain (custom-domains/store.ts). The server holds no
// database login; Auth does the reads and writes.
//
// They are optional for whoever runs the server. Without AUTH_INTERNAL_TOKEN
// it serves every mail, calendar and contact tool, without the sharing and
// domain tools, share feeds or activity rows.

import { type AuthServiceConfig } from './jmap/index.ts'
import { logger } from './logger/index.ts'

const TIMEOUT_MS = 5000

export interface InternalAuthEnv {
  // AUTH_INTERNAL_TOKEN, the internal endpoints' shared secret.
  authInternalToken?: string
  // Auth's base URL for its /internal/* routes.
  authServiceUrl: string
}

// The endpoints' config, or undefined (logged once, here) without the token.
export const internalAuthFromEnv = (env: InternalAuthEnv): AuthServiceConfig | undefined => {
  if (!env.authInternalToken) {
    logger.warn(
      'AUTH_INTERNAL_TOKEN is not set: no calendar sharing, calendar share feeds, own domains or agent activity'
    )
    return
  }
  return { baseUrl: env.authServiceUrl, internalToken: env.authInternalToken }
}

// Thrown on anything but a 2xx answer. It carries the status alone: the
// request body holds the user id, which log lines never do.
export class InternalAuthError extends Error {
  readonly status: number | undefined

  constructor(path: string, status?: number) {
    super(status ? `${path} answered ${status}` : `${path} could not be reached`)
    this.name = 'InternalAuthError'
    this.status = status
  }
}

export const postInternal = async (cfg: AuthServiceConfig, path: string, body: unknown): Promise<Response> => {
  const res = await sendInternal(cfg, path, body)
  if (!res.ok) {
    throw new InternalAuthError(path, res.status)
  }
  return res
}

// Like postInternal, but a 4xx whose `{ error }` is one of `refusals` comes
// back as that refusal instead of throwing: an endpoint that refuses an
// operation for a reason the tool explains to the user. Anything else that is
// not a 2xx still throws.
export const postInternalOrRefusal = async <R extends string>(
  cfg: AuthServiceConfig,
  path: string,
  body: unknown,
  refusals: readonly R[]
): Promise<{ refused: R } | { res: Response }> => {
  const res = await sendInternal(cfg, path, body)
  if (res.ok) {
    return { res }
  }
  if (res.status >= 400 && res.status < 500) {
    const answer = (await res.json().catch(() => null)) as { error?: unknown } | null
    const reason = refusals.find((r) => r === answer?.error)
    if (reason) {
      return { refused: reason }
    }
  }
  throw new InternalAuthError(path, res.status)
}

const sendInternal = async (cfg: AuthServiceConfig, path: string, body: unknown): Promise<Response> => {
  let res: Response
  try {
    res = await fetch(`${cfg.baseUrl}${path}`, {
      body: JSON.stringify(body),
      headers: { authorization: `Bearer ${cfg.internalToken}`, 'content-type': 'application/json' },
      method: 'POST',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch {
    throw new InternalAuthError(path)
  }
  return res
}
