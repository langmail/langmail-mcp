// add_email_addresses tool — puts the user's own domain on their Langmail
// account with the addresses they want on it, and reports the DNS records the
// domain needs (custom-domain-common.ts, domainReport).
//
// The domain is added on the first call. Auth adds an address only once DNS
// proves the account owns the domain, so on a new domain the addresses wait:
// the report says so, and the agent runs the tool again once the ownership
// record is in. Re-running it is a no-op for what is already there.

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import {
  type AddressRefusal,
  type DomainAddresses,
  type DomainView,
  isRefused,
  type Refused,
} from '../custom-domains/store.ts'
import { ACCOUNT_WRITE } from './annotations.ts'
import {
  addDomainRefusalWords,
  addressRefusalWords,
  type CustomDomainContext,
  type CustomDomainToolDeps,
  domainReport,
  splitAddress,
} from './custom-domain-common.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'

export const MAX_DOMAIN_ADDRESSES = 10

const NOTHING_ADDED = 'Nothing was added.'

const addEmailAddressesShape = {
  addresses: z
    .array(z.string().trim().min(3).max(320))
    .min(1)
    .max(MAX_DOMAIN_ADDRESSES)
    .describe(
      'Full addresses on the user’s own domain, such as "hello@example.com", all on one domain. Up to 10; ' +
        'the account holds at most 10 on its domain in total. Every address is named: a catch-all is not offered.'
    ),
}

export const addEmailAddressesInput = z.object(addEmailAddressesShape)

export type AddEmailAddressesArgs = z.infer<typeof addEmailAddressesInput>

type Checked = { addresses: string[]; domain: string } | { error: string }

// Refusals that need no call: nothing is added when one applies.
const checkArgs = (args: AddEmailAddressesArgs): Checked => {
  const parts = args.addresses.map((input) => ({ input, split: splitAddress(input) }))
  const catchAll = parts.find(({ split }) => split !== null && (split.localPart === '' || split.localPart === '*'))
  if (catchAll) {
    return {
      error: `${catchAll.input} is a catch-all; Langmail takes only named addresses, such as hello@${catchAll.split?.domain}. ${NOTHING_ADDED}`,
    }
  }
  const invalid = parts.find(({ split }) => split === null || split.domain === '')
  if (invalid) {
    return { error: `Not an email address: ${invalid.input}. ${NOTHING_ADDED}` }
  }
  const domains = [...new Set(parts.map(({ split }) => split?.domain ?? ''))]
  const [domain] = domains
  if (domains.length > 1 || domain === undefined) {
    return {
      error: `The addresses are on ${domains.length} domains (${domains.join(', ')}); an account has one own domain. ${NOTHING_ADDED}`,
    }
  }
  return { addresses: [...new Set(parts.map(({ split }) => split?.address ?? ''))], domain }
}

const summaryLine = (label: string, items: string[]): string[] =>
  items.length === 0 ? [] : [`${label}: ${items.join(', ')}.`]

interface Outcome {
  added: string[]
  already: string[]
  current: DomainAddresses | Refused<AddressRefusal>
  notAdded: string[]
  // Refused with ownership_unproven: they go on once DNS proves ownership.
  waiting: string[]
}

// Adds each address the account does not hold yet. Every one is tried, also
// before ownership is proven: Auth decides whether it can hold one yet.
const addEach = async (
  deps: CustomDomainToolDeps,
  userId: string,
  domain: string,
  addresses: string[]
): Promise<Outcome | { error: string }> => {
  let current: DomainAddresses | Refused<AddressRefusal> = await deps.addresses(userId)
  const outcome: Outcome = { added: [], already: [], current, notAdded: [], waiting: [] }
  if (isRefused<AddressRefusal>(current)) {
    const why = addressRefusalWords(current.refused, domain)
    outcome.notAdded = addresses.map((a) => `${a} (${why})`)
    return outcome
  }
  const held = new Set(current.addresses.map((a) => a.address))
  const wanted = addresses.filter((a) => !held.has(a))
  outcome.already = addresses.filter((a) => held.has(a))
  if (held.size + wanted.length > MAX_DOMAIN_ADDRESSES) {
    return {
      error: `${domain} has ${held.size} address(es) and this call adds ${wanted.length}; an account holds at most ${MAX_DOMAIN_ADDRESSES}. ${NOTHING_ADDED} Remove some with remove_email_addresses first.`,
    }
  }
  for (const address of wanted) {
    const answer = await deps.addAddress(userId, address)
    if (!isRefused(answer)) {
      outcome.added.push(address)
      current = answer
    } else if (answer.refused === 'ownership_unproven') {
      outcome.waiting.push(address)
    } else {
      outcome.notAdded.push(`${address} (${addressRefusalWords(answer.refused, domain)})`)
    }
  }
  return { ...outcome, current }
}

export const addEmailAddresses = async (
  deps: CustomDomainToolDeps,
  ctx: CustomDomainContext & { args: AddEmailAddressesArgs }
): Promise<ToolResult> => {
  const checked = checkArgs(ctx.args)
  if ('error' in checked) {
    return errorResult(checked.error)
  }
  const { domain } = checked
  const existing = await deps.get(ctx.userId)
  if (existing && existing.name !== domain) {
    return errorResult(
      `This account’s domain is ${existing.name}, and an account has one domain. ${NOTHING_ADDED} To use ${domain} instead, remove ${existing.name} with remove_email_addresses first.`
    )
  }
  let view: DomainView
  let domainAdded = false
  if (existing) {
    view = existing
  } else {
    const added = await deps.add(ctx.userId, domain)
    if (isRefused(added)) {
      return errorResult(`${addDomainRefusalWords(added.refused, domain)} ${NOTHING_ADDED}`)
    }
    view = added
    domainAdded = true
  }

  const outcome = await addEach(deps, ctx.userId, domain, checked.addresses)
  if ('error' in outcome) {
    return errorResult(outcome.error)
  }
  const { added, already, current, notAdded, waiting } = outcome
  const lines = [
    ...(domainAdded ? [`Added the domain ${domain} to the account.`] : []),
    ...summaryLine('Added', added),
    ...summaryLine('Already on the account', already),
    ...summaryLine('Not added', notAdded),
    ...(waiting.length > 0
      ? [
          `Not added yet: ${waiting.join(', ')}. Addresses go on once DNS proves the account owns ${domain}: once the user has the ownership record in, run add_email_addresses again with them. Nothing works on the domain until then.`,
        ]
      : []),
    '',
    domainReport(view, current),
  ]
  return textResult(lines.join('\n'))
}

// --- MCP registration ----------------------------------------------------

export const registerAddEmailAddresses = (
  server: McpServer,
  deps: CustomDomainToolDeps,
  // User id threaded per request — see mcp/handler.ts.
  getUserId: () => string
): void => {
  server.registerTool(
    'add_email_addresses',
    {
      annotations: ACCOUNT_WRITE,
      description:
        'Sets up the user’s own domain in Langmail with the addresses they want on it, such as ' +
        'hello@example.com: adds the domain to the account if it has none, then the addresses, which deliver ' +
        'to the user’s Langmail inbox and can send once DNS is right. Use it when the user wants to use their ' +
        'own domain or another address on it. Returns which addresses were added and the domain report: every ' +
        'DNS record with its exact value and whether DNS has it right, the stage, the addresses and the default ' +
        'sending address. Pass every record on to the user exactly as written. On a new domain the addresses ' +
        'go on only once the ownership record is in, so run it again with them then; safe to re-run. An account ' +
        'has one domain and at most 10 addresses on it. To see how the domain stands later use check_domain, ' +
        'to choose the default sending address set_default_from, to remove addresses remove_email_addresses.',
      inputSchema: z.object(addEmailAddressesShape),
      title: 'Add email addresses on own domain',
    },
    (args) => addEmailAddresses(deps, { args: addEmailAddressesInput.parse(args), userId: getUserId() })
  )
}
