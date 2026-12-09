// A stand-in for Auth's custom-domain endpoints (custom-domains/store.ts) that
// keeps one account's domain, addresses and default sending address in memory
// and refuses the way Auth does: addresses only once ownership is proven,
// at most ten, one domain per account.

import {
  type AddDomainRefusal,
  type AddressRefusal,
  type CustomDomainStore,
  type DnsRecordCheck,
  type DomainAddresses,
  type DomainStage,
  type DomainView,
  type Refused,
} from '../custom-domains/store.ts'

export const LANGMAIL_ADDRESS = 'ana@langmail.me'

export interface FakeDomainState {
  canReceive: boolean
  canSend: boolean
  defaultSender: string | null
  domain: string | null
  foreignMxHosts: string[]
  local: string[]
  ownershipProven: boolean
  // Addresses another account holds.
  taken: string[]
}

export interface FakeDomainStore extends CustomDomainStore {
  calls: string[]
  state: FakeDomainState
}

const record = (
  purpose: DnsRecordCheck['purpose'],
  name: string,
  value: string,
  right: boolean,
  type = 'TXT'
): DnsRecordCheck => ({
  found: right ? [value] : [],
  name,
  purpose,
  status: right ? 'right' : 'missing',
  type,
  value,
})

const stageOf = (s: FakeDomainState): DomainStage => {
  if (!s.ownershipProven) {
    return 'ownership_pending'
  }
  if (!s.canSend) {
    return 'ownership_proven'
  }
  return s.canReceive ? 'receiving_ready' : 'sending_ready'
}

export const viewOf = (s: FakeDomainState, name: string): DomainView => ({
  foreignMxHosts: s.foreignMxHosts,
  name,
  ownershipProven: s.ownershipProven,
  records: [
    record('ownership', `_langmail.${name}`, 'langmail-verification=abc123', s.ownershipProven),
    { ...record('mx', name, 'mail.langmail.me', s.canReceive, 'MX'), priority: 10 },
    record('spf', name, 'v=spf1 include:_spf.google.com include:langmail.me ~all', s.canSend),
    record('dkim', `langmail._domainkey.${name}`, 'v=DKIM1; k=rsa; p=MIIBIjAN', s.canSend),
    record('dmarc', `_dmarc.${name}`, 'v=DMARC1; p=quarantine', s.canSend),
  ],
  stage: stageOf(s),
})

// The store's methods answer at once, as a resolved promise.
const later =
  <A extends unknown[], R>(run: (...args: A) => R) =>
  (...args: A): Promise<R> =>
    Promise.resolve(run(...args))

export const fakeDomainStore = (initial: Partial<FakeDomainState> = {}): FakeDomainStore => {
  const state: FakeDomainState = {
    canReceive: false,
    canSend: false,
    defaultSender: null,
    domain: null,
    foreignMxHosts: [],
    local: [],
    ownershipProven: false,
    taken: [],
    ...initial,
  }
  const calls: string[] = []
  const addressesOf = (): DomainAddresses | Refused<AddressRefusal> => {
    if (!state.domain) {
      return { refused: 'no_domain' }
    }
    const domain = state.domain
    const addresses = state.ownershipProven ? state.local.map((l) => `${l}@${domain}`) : []
    return {
      addresses: addresses.map((address) => ({ address, canReceive: state.canReceive, canSend: state.canSend })),
      defaultSender:
        state.defaultSender && addresses.includes(state.defaultSender) ? state.defaultSender : LANGMAIL_ADDRESS,
      domain,
      langmailAddress: LANGMAIL_ADDRESS,
    }
  }
  const split = (address: string): { domain: string; local: string } => {
    const at = address.lastIndexOf('@')
    return { domain: address.slice(at + 1), local: address.slice(0, at) }
  }
  return {
    add: later((_userId: string, domain: string): DomainView | Refused<AddDomainRefusal> => {
      calls.push(`add ${domain}`)
      if (state.domain && state.domain !== domain) {
        return { refused: 'domain_limit' }
      }
      if (domain === 'langmail.me') {
        return { refused: 'domain_reserved' }
      }
      state.domain = domain
      return viewOf(state, domain)
    }),
    addAddress: later((_userId: string, address: string): DomainAddresses | Refused<AddressRefusal> => {
      calls.push(`add-address ${address}`)
      const { domain, local } = split(address)
      if (!state.domain) {
        return { refused: 'no_domain' }
      }
      if (domain !== state.domain) {
        return { refused: 'wrong_domain' }
      }
      if (!state.ownershipProven) {
        return { refused: 'ownership_unproven' }
      }
      if (state.taken.includes(address)) {
        return { refused: 'address_taken' }
      }
      if (!state.local.includes(local)) {
        if (state.local.length >= 10) {
          return { refused: 'address_limit' }
        }
        state.local.push(local)
      }
      return addressesOf()
    }),
    addresses: later((): DomainAddresses | Refused<AddressRefusal> => {
      calls.push('addresses')
      return addressesOf()
    }),
    calls,
    get: later((): DomainView | null => {
      calls.push('get')
      return state.domain ? viewOf(state, state.domain) : null
    }),
    remove: later((): boolean => {
      calls.push('remove')
      if (!state.domain) {
        return false
      }
      Object.assign(state, { defaultSender: null, domain: null, local: [], ownershipProven: false })
      return true
    }),
    removeAddress: later((_userId: string, address: string): DomainAddresses | Refused<AddressRefusal> => {
      calls.push(`remove-address ${address}`)
      const { domain, local } = split(address)
      if (domain !== state.domain || !state.local.includes(local)) {
        return { refused: 'unknown_address' }
      }
      state.local = state.local.filter((l) => l !== local)
      if (state.defaultSender === address) {
        state.defaultSender = null
      }
      return addressesOf()
    }),
    setDefaultSender: later((_userId: string, address: string): DomainAddresses | Refused<AddressRefusal> => {
      calls.push(`set-default-sender ${address}`)
      const current = addressesOf()
      if ('refused' in current) {
        return current
      }
      if (address !== LANGMAIL_ADDRESS && !current.addresses.some((a) => a.address === address)) {
        return { refused: 'unknown_address' }
      }
      state.defaultSender = address === LANGMAIL_ADDRESS ? null : address
      return addressesOf()
    }),
    state,
  }
}
