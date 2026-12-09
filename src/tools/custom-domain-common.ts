// What the domain tools share (add_email_addresses, check_domain,
// set_default_from, remove_email_addresses): their deps, the report of the
// domain and its addresses that add_email_addresses and check_domain both
// return, and how Auth's refusals read to the user.
// The domain and addresses themselves live in custom-domains/store.ts.

import {
  type AddDomainRefusal,
  type AddressRefusal,
  type CustomDomainStore,
  type DnsRecordCheck,
  type DomainAddresses,
  type DomainStage,
  type DomainView,
  isRefused,
  type Refused,
} from '../custom-domains/store.ts'

export interface CustomDomainContext {
  userId: string
}

export type CustomDomainToolDeps = CustomDomainStore

const STAGE_WORDS: Record<DomainStage, string> = {
  ownership_pending: 'ownership not proven yet. Nothing on the domain works until the ownership record below is right.',
  ownership_proven:
    'ownership proven, sending not ready yet. The addresses can send once the SPF, DKIM and DMARC records below are right.',
  receiving_ready: 'sending and receiving ready. Mail from and to the addresses below goes through Langmail.',
  sending_ready:
    'sending ready, receiving not set up. The addresses can send; mail to them reaches Langmail once MX points here.',
}

const TRAILING_DOT_RE = /\.$/u

const STATUS_WORDS = { missing: 'MISSING', right: 'right', wrong: 'WRONG' } as const

// One record per line with its exact value, never paraphrased: the user
// copies it into their DNS provider.
const recordLine = (record: DnsRecordCheck, holdMx: boolean): string => {
  const priority = record.priority === undefined ? '' : ` priority ${record.priority}`
  const found = record.status === 'wrong' ? ` (DNS has now: ${record.found.join(' | ')})` : ''
  const hold = holdMx && record.purpose === 'mx' ? ' (only once the user agrees, see below)' : ''
  return `- [${STATUS_WORDS[record.status]}] ${record.purpose}: ${record.type} ${record.name}${priority} value: ${record.value}${found}${hold}`
}

const addressLine = ({ address, canReceive, canSend }: DomainAddresses['addresses'][number]): string =>
  `- ${address}: can send ${canSend ? 'yes' : 'no'}, receives mail from outside ${canReceive ? 'yes' : 'no'}`

const mxRight = (view: DomainView): boolean => view.records.some((r) => r.purpose === 'mx' && r.status === 'right')

const addressPart = (view: DomainView, addresses: DomainAddresses | Refused<AddressRefusal>): string[] => {
  if (isRefused(addresses)) {
    return [`Addresses: ${addressRefusalWords(addresses.refused, view.name)}`]
  }
  const lines: string[] = []
  if (addresses.addresses.length === 0) {
    lines.push(
      view.ownershipProven
        ? `No addresses on ${view.name} yet: add the ones the user wants with add_email_addresses.`
        : `No addresses on ${view.name} yet; they can be added once ownership is proven.`
    )
  } else {
    lines.push(`Addresses on ${view.name}:`, ...addresses.addresses.map(addressLine))
  }
  lines.push(
    `Default sending address (used when no sender is named): ${addresses.defaultSender}. The Langmail address ${addresses.langmailAddress} always works too.`
  )
  return lines
}

// Who receives the domain's mail today, and what moving MX means. The agent
// asks the user before telling them to change MX.
// Another provider receives the domain's mail today.
const mxElsewhere = (view: DomainView): boolean => view.foreignMxHosts.length > 0 && !mxRight(view)

const mxPart = (view: DomainView): string[] =>
  mxElsewhere(view)
    ? [
        `Mail for ${view.name} goes to ${view.foreignMxHosts.join(', ')} today. Changing the MX record to Langmail moves all of the domain's incoming mail to Langmail, and mail to any address on the domain that is not added here then bounces. Ask the user before telling them to change MX; sending works without it.`,
      ]
    : []

export const FREE_PLAN_SENDING_OFF =
  'Sending from the domain is off: the account is on the Free plan. Mail to the addresses still arrives; sending from them works again with a paid plan.'

export const domainReport = (view: DomainView, addresses: DomainAddresses | Refused<AddressRefusal>): string => {
  const fix = view.records.some((r) => r.status !== 'right')
  const holdMx = mxElsewhere(view)
  return [
    `Domain ${view.name}: ${STAGE_WORDS[view.stage]}`,
    ...(view.sendingOff === 'free_plan' ? [FREE_PLAN_SENDING_OFF] : []),
    '',
    fix
      ? 'DNS records (add each one not marked right at the domain’s DNS provider, with exactly this value; SPF and DMARC replace the record of that kind the domain has now):'
      : 'DNS records (all right):',
    ...view.records.map((r) => recordLine(r, holdMx)),
    '',
    ...addressPart(view, addresses),
    ...(mxPart(view).length > 0 ? ['', ...mxPart(view)] : []),
  ].join('\n')
}

export const NO_DOMAIN = 'This account has no own domain. Add one with add_email_addresses.'

export const addDomainRefusalWords = (reason: AddDomainRefusal, domain: string): string => {
  switch (reason) {
    case 'invalid_domain':
      return `${domain} is not a domain name Langmail can use.`
    case 'domain_limit':
      return 'This account already has a different domain; an account has one domain. Remove it with remove_email_addresses first.'
    case 'domain_reserved':
      return `${domain} is Langmail’s own domain; only a domain the user owns can be added.`
    case 'domain_taken':
      return `Another Langmail account has already proven it owns ${domain}.`
    case 'paid_plan_required':
      return 'Using an own domain needs a paid Langmail plan.'
    default:
      return reason satisfies never
  }
}

export const addressRefusalWords = (reason: AddressRefusal, domain?: string): string => {
  switch (reason) {
    case 'invalid_address':
      return 'not an address Langmail can use (letters, digits, ".", "_" and "-" before the @).'
    case 'wrong_domain':
      return `not on ${domain ?? 'the account’s domain'}.`
    case 'no_domain':
      return NO_DOMAIN
    case 'ownership_unproven':
      return `not added yet: DNS has not proven the account owns ${domain ?? 'the domain'}. Run add_email_addresses again once the ownership record is in.`
    case 'not_provisioned':
      return 'this account has no active Langmail mailbox to deliver to.'
    case 'address_limit':
      return 'the account already has the maximum of 10 addresses on its domain.'
    case 'address_taken':
      return 'another account holds this address.'
    case 'unknown_address':
      return 'not one of the account’s addresses.'
    case 'paid_plan_required':
      return 'using an own domain needs a paid Langmail plan.'
    default:
      return reason satisfies never
  }
}

// Lowercased; null unless it is a bare address with a local part and a domain.
export const splitAddress = (input: string): { address: string; domain: string; localPart: string } | null => {
  const trimmed = input.trim().toLowerCase()
  const at = trimmed.lastIndexOf('@')
  if (at < 0) {
    return null
  }
  const localPart = trimmed.slice(0, at)
  // Auth reads "example.com." as "example.com".
  const domain = trimmed.slice(at + 1).replace(TRAILING_DOT_RE, '')
  return { address: `${localPart}@${domain}`, domain, localPart }
}

// The stored default sending address when it can send now, else null (the
// login address). A failed lookup throws: resolveIdentity then refuses rather
// than send from an address the user chose not to use.
export const defaultSenderFor = async (deps: CustomDomainToolDeps, userId: string): Promise<string | null> => {
  const current = await deps.addresses(userId)
  if (isRefused(current) || current.defaultSender === current.langmailAddress) {
    return null
  }
  const chosen = current.addresses.find((a) => a.address === current.defaultSender)
  return chosen?.canSend ? chosen.address : null
}
