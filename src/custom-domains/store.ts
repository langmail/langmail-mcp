// The user's own domain and the addresses on it, as the domain tools read and
// write them: add_email_addresses, check_domain, set_default_from and
// remove_email_addresses, plus the default sending address the composition
// tools send from (draft-common.ts, resolveIdentity).
//
// Auth holds all of it (Postgres for the domain row and the default sending
// address, Stalwart for the addresses) and serves it over its internal
// endpoints (auth-internal.ts), scoped to the caller's user id. Auth checks
// every DNS record live on each read, so a report is always as of now.
//
// A refusal Auth explains (a taken domain, an address limit) comes back as its
// reason for the tool to word. Anything else is logged by its operation and
// status alone and rethrown as one message the tools show.

import { InternalAuthError, postInternal, postInternalOrRefusal } from '../auth-internal.ts'
import { type AuthServiceConfig } from '../jmap/index.ts'
import { logger } from '../logger/index.ts'

export type RecordPurpose = 'dkim' | 'dmarc' | 'mx' | 'ownership' | 'spf'
export type RecordStatus = 'missing' | 'right' | 'wrong'

export interface DnsRecordCheck {
  // What DNS holds there today; empty when nothing is.
  found: string[]
  name: string
  priority?: number
  purpose: RecordPurpose
  status: RecordStatus
  type: string
  // The exact value to publish. SPF and DMARC keep what the domain already
  // publishes, so the user edits one record instead of adding a second.
  value: string
}

export type DomainStage = 'ownership_pending' | 'ownership_proven' | 'receiving_ready' | 'sending_ready'

export interface DomainView {
  // MX hosts that are not Langmail's: who receives the domain's mail today.
  foreignMxHosts: string[]
  name: string
  ownershipProven: boolean
  records: DnsRecordCheck[]
  // 'free_plan' while the account is on Free: the addresses receive but
  // cannot send. Sent by Auth once langmail/platform#1638 is live.
  sendingOff?: 'free_plan' | null
  stage: DomainStage
}

export interface DomainAddress {
  address: string
  canReceive: boolean
  canSend: boolean
}

export interface DomainAddresses {
  addresses: DomainAddress[]
  // The Langmail address or one of `addresses`.
  defaultSender: string
  domain: string
  langmailAddress: string
  // As on DomainView.
  sendingOff?: 'free_plan' | null
}

export const ADD_DOMAIN_REFUSALS = [
  'invalid_domain',
  'domain_limit',
  'domain_reserved',
  'domain_taken',
  'paid_plan_required',
] as const
export type AddDomainRefusal = (typeof ADD_DOMAIN_REFUSALS)[number]

export const ADDRESS_REFUSALS = [
  'invalid_address',
  'wrong_domain',
  'no_domain',
  'ownership_unproven',
  'not_provisioned',
  'address_limit',
  'address_taken',
  'unknown_address',
  'paid_plan_required',
] as const
export type AddressRefusal = (typeof ADDRESS_REFUSALS)[number]

export interface Refused<R> {
  refused: R
}

export interface CustomDomainStore {
  add: (userId: string, domain: string) => Promise<DomainView | Refused<AddDomainRefusal>>
  addAddress: (userId: string, address: string) => Promise<DomainAddresses | Refused<AddressRefusal>>
  addresses: (userId: string) => Promise<DomainAddresses | Refused<AddressRefusal>>
  // Null when the account has no domain.
  get: (userId: string) => Promise<DomainView | null>
  // False when the account had no domain.
  remove: (userId: string) => Promise<boolean>
  removeAddress: (userId: string, address: string) => Promise<DomainAddresses | Refused<AddressRefusal>>
  setDefaultSender: (userId: string, address: string) => Promise<DomainAddresses | Refused<AddressRefusal>>
}

export const isRefused = <R>(answer: object): answer is Refused<R> => 'refused' in answer

const PATH = '/internal/custom-domain'

export const DOMAIN_STORE_FAILED = 'the domain settings could not be read or changed; try again later'

const call = async <T>(op: string, run: () => Promise<T>): Promise<T> => {
  try {
    return await run()
  } catch (error) {
    logger.error(
      { op, status: error instanceof InternalAuthError ? error.status : undefined },
      'custom domain call failed'
    )
    throw new Error(DOMAIN_STORE_FAILED)
  }
}

export const makeCustomDomainStore = (auth: AuthServiceConfig): CustomDomainStore => {
  const addressCall = (op: string, body: Record<string, unknown>) =>
    call(op, async (): Promise<DomainAddresses | Refused<AddressRefusal>> => {
      const answer = await postInternalOrRefusal(auth, `${PATH}/${op}`, body, ADDRESS_REFUSALS)
      if ('refused' in answer) {
        return answer
      }
      return ((await answer.res.json()) as { addresses: DomainAddresses }).addresses
    })
  return {
    add: (userId, domain) =>
      call('add', async () => {
        const answer = await postInternalOrRefusal(auth, `${PATH}/add`, { domain, userId }, ADD_DOMAIN_REFUSALS)
        if ('refused' in answer) {
          return answer
        }
        return ((await answer.res.json()) as { domain: DomainView }).domain
      }),
    addAddress: (userId, address) => addressCall('add-address', { address, userId }),
    addresses: (userId) => addressCall('addresses', { userId }),
    get: (userId) =>
      call('get', async () => {
        const res = await postInternal(auth, `${PATH}/get`, { userId })
        return ((await res.json()) as { domain: DomainView | null }).domain
      }),
    remove: (userId) =>
      call('remove', async () => {
        const answer = await postInternalOrRefusal(auth, `${PATH}/remove`, { userId }, ['no_domain'] as const)
        return !('refused' in answer)
      }),
    removeAddress: (userId, address) => addressCall('remove-address', { address, userId }),
    setDefaultSender: (userId, address) => addressCall('set-default-sender', { address, userId }),
  }
}
