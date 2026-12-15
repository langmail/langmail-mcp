// Booking pages and bookings (Stalwart 1.3): the `x:BookingPage` and
// `x:Booking` objects under `urn:stalwart:jmap`, read with the user's own
// credential. No session capability names booking, so `bookingAvailable`
// asks the server directly: a Stalwart before 1.3 answers the method as
// unknown, and one with booking turned off refuses it.

import { jmapCall, methodResponse } from './request.ts'
import { accountIdForMail, JmapError } from './session.ts'
import { type JmapSession } from './types.ts'

const USING = ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap']

export interface BookingCall {
  authorization: string
  session: JmapSession
}

// Stalwart keeps booking on the account that owns the mail.
const accountId = (session: JmapSession): string =>
  session.primaryAccounts['urn:stalwart:jmap'] ?? accountIdForMail(session)

export interface BookingPrivateLink {
  expiresAt: string | null
  maxUses: number | null
  recipientEmail: string | null
  recipientName: string | null
  url: string | null
  uses: number
}

export interface BookingQuestion {
  key: string
  label: string
}

export interface BookingPageRecord {
  audience: string
  // Meeting lengths in milliseconds, in the page's order.
  durations: number[]
  // false: the public page answers "not available", the page is paused.
  enabled: boolean
  id: string
  name: string
  privateLinks: BookingPrivateLink[]
  questions: BookingQuestion[]
  requireApproval: boolean
  slug: string
  // The public link.
  url: string | null
  visibility: string
}

export type BookingStatus =
  | 'awaitingVerification'
  | 'awaitingApproval'
  | 'confirmed'
  | 'rescheduleRequested'
  | 'declined'
  | 'cancelled'
  | 'expired'

export interface BookingAnswer {
  key: string
  values: string[]
}

export interface BookingRecord {
  answers: BookingAnswer[]
  bookerEmail: string
  bookerName: string
  end: string
  eventUid: string | null
  guests: string[]
  id: string
  note: string | null
  pageId: string
  start: string
  status: string
}

// Stalwart's lists are maps keyed "0", "1", … in order.
const mapValues = <T>(raw: unknown): T[] =>
  raw && typeof raw === 'object'
    ? Object.entries(raw as Record<string, T>)
        .sort(([a], [b]) => Number(a) - Number(b))
        .map(([, value]) => value)
    : []

const str = (raw: unknown): string | null => (typeof raw === 'string' ? raw : null)

interface RawPage {
  audience?: unknown
  confirmation?: { requireApproval?: unknown }
  durations?: unknown
  enable?: unknown
  form?: { questions?: unknown }
  id: string
  name?: unknown
  privateLinks?: unknown
  slug?: unknown
  url?: unknown
  visibility?: unknown
}

interface RawPrivateLink {
  expiresAt?: unknown
  maxUses?: unknown
  recipientEmail?: unknown
  recipientName?: unknown
  url?: unknown
  uses?: unknown
}

const toPage = (raw: RawPage): BookingPageRecord => ({
  audience: str(raw.audience) ?? 'anyone',
  durations: mapValues<{ length?: unknown }>(raw.durations)
    .map((d) => d.length)
    .filter((length): length is number => typeof length === 'number'),
  enabled: raw.enable !== false,
  id: raw.id,
  name: str(raw.name) ?? '',
  privateLinks: mapValues<RawPrivateLink>(raw.privateLinks).map((link) => ({
    expiresAt: str(link.expiresAt),
    maxUses: typeof link.maxUses === 'number' ? link.maxUses : null,
    recipientEmail: str(link.recipientEmail),
    recipientName: str(link.recipientName),
    url: str(link.url),
    uses: typeof link.uses === 'number' ? link.uses : 0,
  })),
  questions: mapValues<{ key?: unknown; label?: unknown }>(raw.form?.questions).flatMap((q) =>
    typeof q.key === 'string' ? [{ key: q.key, label: str(q.label) ?? q.key }] : []
  ),
  requireApproval: raw.confirmation?.requireApproval === true,
  slug: str(raw.slug) ?? '',
  url: str(raw.url),
  visibility: str(raw.visibility) ?? 'listed',
})

interface RawBooking {
  answers?: unknown
  bookerEmail?: unknown
  bookerName?: unknown
  end?: unknown
  eventUid?: unknown
  guests?: unknown
  id: string
  note?: unknown
  pageId?: unknown
  start?: unknown
  status?: unknown
}

const guestLabel = (raw: unknown): string | null => {
  if (typeof raw === 'string') {
    return raw
  }
  if (raw && typeof raw === 'object') {
    const { email, name } = raw as { email?: unknown; name?: unknown }
    if (typeof email === 'string') {
      return typeof name === 'string' && name ? `${name} <${email}>` : email
    }
  }
  return null
}

const toBooking = (raw: RawBooking): BookingRecord => ({
  answers: mapValues<{ key?: unknown; values?: unknown }>(raw.answers).flatMap((a) =>
    typeof a.key === 'string' ? [{ key: a.key, values: Object.keys((a.values as object | null) ?? {}) }] : []
  ),
  bookerEmail: str(raw.bookerEmail) ?? '',
  bookerName: str(raw.bookerName) ?? '',
  end: str(raw.end) ?? '',
  eventUid: str(raw.eventUid),
  guests: mapValues<unknown>(raw.guests).flatMap((g) => guestLabel(g) ?? []),
  id: raw.id,
  note: str(raw.note),
  pageId: str(raw.pageId) ?? '',
  start: str(raw.start) ?? '',
  status: str(raw.status) ?? '',
})

const PAGE_PROPERTIES = [
  'audience',
  'confirmation',
  'durations',
  'enable',
  'form',
  'id',
  'name',
  'privateLinks',
  'slug',
  'url',
  'visibility',
]

const BOOKING_PROPERTIES = [
  'answers',
  'bookerEmail',
  'bookerName',
  'end',
  'eventUid',
  'guests',
  'id',
  'note',
  'pageId',
  'start',
  'status',
]

export const bookingPagesGet = async ({ authorization, session }: BookingCall): Promise<BookingPageRecord[]> => {
  const resp = await jmapCall(
    { apiUrl: session.apiUrl, authorization },
    {
      methodCalls: [
        ['x:BookingPage/get', { accountId: accountId(session), ids: null, properties: PAGE_PROPERTIES }, '0'],
      ],
      using: USING,
    }
  )
  return methodResponse<{ list?: RawPage[] }>(resp, 'x:BookingPage/get', '0').list?.map(toPage) ?? []
}

export interface BookingsFilter {
  pageId?: string
  status?: BookingStatus[]
  // Matches the booker’s name or email.
  text?: string
}

// Stalwart's query has no time filter; the caller applies its window. The
// newest first, so a window from now on is always inside the limit.
const QUERY_LIMIT = 1000

export const bookingsQuery = async (
  { authorization, session }: BookingCall,
  filter: BookingsFilter = {}
): Promise<BookingRecord[]> => {
  const base: Record<string, unknown> = {}
  if (filter.text) {
    base.text = filter.text
  }
  if (filter.pageId) {
    base.pageId = filter.pageId
  }
  // Stalwart's filters take one status and only AND, so several statuses are
  // one query and get each, in the same request.
  const statuses: (BookingStatus | undefined)[] =
    filter.status && filter.status.length > 0 ? filter.status : [undefined]
  const account = accountId(session)
  const methodCalls: [string, Record<string, unknown>, string][] = statuses.flatMap((status, i) => {
    const conditions = status ? { ...base, status } : base
    return [
      [
        'x:Booking/query',
        {
          accountId: account,
          ...(Object.keys(conditions).length > 0 ? { filter: conditions } : {}),
          limit: QUERY_LIMIT,
          sort: [{ isAscending: false, property: 'start' }],
        },
        `q${i}`,
      ],
      [
        'x:Booking/get',
        {
          '#ids': { name: 'x:Booking/query', path: '/ids', resultOf: `q${i}` },
          accountId: account,
          properties: BOOKING_PROPERTIES,
        },
        `g${i}`,
      ],
    ] satisfies [string, Record<string, unknown>, string][]
  })
  const resp = await jmapCall({ apiUrl: session.apiUrl, authorization }, { methodCalls, using: USING })
  return statuses.flatMap((_, i) => {
    methodResponse(resp, 'x:Booking/query', `q${i}`)
    return methodResponse<{ list?: RawBooking[] }>(resp, 'x:Booking/get', `g${i}`).list?.map(toBooking) ?? []
  })
}

// Whether the server offers booking to this account: true when it answers a
// booking-page query; false when it refuses it, with a method error (unknown
// method before Stalwart 1.3, forbidden with booking turned off) or a 4xx for
// the whole request (a server that does not know `urn:stalwart:jmap`). A
// transport failure or a 5xx throws, so the caller can tell "no booking" from
// "no answer".
export const bookingAvailable = async ({ authorization, session }: BookingCall): Promise<boolean> => {
  let resp: Awaited<ReturnType<typeof jmapCall>>
  try {
    resp = await jmapCall(
      { apiUrl: session.apiUrl, authorization },
      {
        methodCalls: [['x:BookingPage/query', { accountId: accountId(session), limit: 1 }, '0']],
        using: USING,
      }
    )
  } catch (error) {
    if (error instanceof JmapError && error.status >= 400 && error.status < 500) {
      return false
    }
    throw error
  }
  try {
    methodResponse(resp, 'x:BookingPage/query', '0')
    return true
  } catch (error) {
    if (error instanceof JmapError && error.errorType !== undefined) {
      return false
    }
    throw error
  }
}
