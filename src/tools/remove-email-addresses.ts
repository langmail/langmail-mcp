// remove_email_addresses tool — takes addresses off the user's own domain, or
// the whole domain with every address on it. Mail to a removed address bounces
// from then on, and a removed default sending address falls back to the
// Langmail address. Nothing is sent, but outside senders see the bounces, so
// the agent confirms first (server instructions).

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { type AddressRefusal, type DomainAddresses, isRefused } from '../custom-domains/store.ts'
import { ACCOUNT_DESTRUCTIVE } from './annotations.ts'
import {
  addressRefusalWords,
  type CustomDomainContext,
  type CustomDomainToolDeps,
  splitAddress,
} from './custom-domain-common.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'

const NOTHING_REMOVED = 'Nothing was removed.'
// Not the shared NO_DOMAIN, which points at add_email_addresses: a request to
// remove addresses has nothing to remove, and adding a domain is not the answer.
const NO_OWN_DOMAIN = 'This account has no own domain.'
const TRAILING_DOT_RE = /\.$/u

const refusalWords = (reason: AddressRefusal, domain?: string): string =>
  reason === 'no_domain' ? NO_OWN_DOMAIN : addressRefusalWords(reason, domain)

const removeEmailAddressesShape = {
  addresses: z
    .array(z.string().trim().min(3).max(320))
    .min(1)
    .max(10)
    .optional()
    .describe('Full addresses on the user’s own domain to remove, as check_domain lists them. Up to 10.'),
  domain: z
    .string()
    .trim()
    .min(3)
    .max(253)
    .optional()
    .describe(
      'The user’s own domain, such as "example.com", to remove it with every address on it. Pass this or ' +
        '`addresses`, not both.'
    ),
}

const removeEmailAddressesInput = z
  .object(removeEmailAddressesShape)
  .refine((args) => (args.addresses === undefined) !== (args.domain === undefined), {
    message: 'Pass either `addresses` or `domain`.',
  })

export type RemoveEmailAddressesArgs = z.infer<typeof removeEmailAddressesInput>

const removeDomain = async (deps: CustomDomainToolDeps, userId: string, domain: string): Promise<ToolResult> => {
  const view = await deps.get(userId)
  if (!view) {
    return errorResult(`${NO_OWN_DOMAIN} ${NOTHING_REMOVED}`)
  }
  if (view.name !== domain.toLowerCase().replace(TRAILING_DOT_RE, '')) {
    return errorResult(`This account’s domain is ${view.name}, not ${domain}. ${NOTHING_REMOVED}`)
  }
  if (!(await deps.remove(userId))) {
    return errorResult(`${NO_OWN_DOMAIN} ${NOTHING_REMOVED}`)
  }
  return textResult(
    `Removed ${view.name} and every address on it from the account. Mail to those addresses bounces from now on, ` +
      'and mail goes out from the Langmail address by default. Its DNS records can be deleted; adding the domain ' +
      'again with add_email_addresses gives new ones.'
  )
}

export const removeEmailAddresses = async (
  deps: CustomDomainToolDeps,
  ctx: CustomDomainContext & { args: unknown }
): Promise<ToolResult> => {
  const parsed = removeEmailAddressesInput.safeParse(ctx.args)
  if (!parsed.success) {
    return errorResult(`Pass either \`addresses\` or \`domain\`, not both and not neither. ${NOTHING_REMOVED}`)
  }
  const { addresses, domain } = parsed.data
  if (domain !== undefined) {
    return removeDomain(deps, ctx.userId, domain)
  }
  const wanted = [...new Set((addresses ?? []).map((a) => splitAddress(a)?.address ?? a.trim().toLowerCase()))]
  const current = await deps.addresses(ctx.userId)
  if (isRefused(current)) {
    return errorResult(`${refusalWords(current.refused)} ${NOTHING_REMOVED}`)
  }
  const held = new Set(current.addresses.map((a) => a.address))
  const unknown = wanted.filter((a) => !held.has(a))
  if (unknown.length > 0) {
    const list = current.addresses.length > 0 ? current.addresses.map((a) => a.address).join(', ') : 'none'
    return errorResult(
      `Not addresses on this account: ${unknown.join(', ')}. ${NOTHING_REMOVED} The account’s addresses: ${list}.`
    )
  }
  let after: DomainAddresses = current
  const removed: string[] = []
  const failed: string[] = []
  for (const [index, address] of wanted.entries()) {
    let answer: Awaited<ReturnType<CustomDomainToolDeps['removeAddress']>>
    try {
      answer = await deps.removeAddress(ctx.userId, address)
    } catch (error) {
      if (removed.length === 0) {
        throw error
      }
      // Some are gone already: say which, so a retry names only the rest.
      failed.push(
        ...wanted
          .slice(index)
          .map((a) => `${a} (could not be removed right now; run remove_email_addresses again for it)`)
      )
      break
    }
    if (isRefused(answer)) {
      failed.push(`${address} (${refusalWords(answer.refused, current.domain)})`)
    } else {
      removed.push(address)
      after = answer
    }
  }
  if (removed.length === 0) {
    return errorResult(`Not removed: ${failed.join(', ')}. ${NOTHING_REMOVED}`)
  }
  const left = after.addresses.map((a) => a.address)
  return textResult(
    [
      `Removed: ${removed.join(', ')}. Mail to ${removed.length === 1 ? 'it' : 'them'} bounces from now on.`,
      ...(failed.length > 0 ? [`Not removed: ${failed.join(', ')}.`] : []),
      `Addresses left on ${after.domain}: ${left.length > 0 ? left.join(', ') : 'none'}.`,
      `Default sending address: ${after.defaultSender}.`,
    ].join('\n')
  )
}

// --- MCP registration ----------------------------------------------------

export const registerRemoveEmailAddresses = (
  server: McpServer,
  deps: CustomDomainToolDeps,
  // User id threaded per request — see mcp/handler.ts.
  getUserId: () => string
): void => {
  server.registerTool(
    'remove_email_addresses',
    {
      annotations: ACCOUNT_DESTRUCTIVE,
      description:
        'Removes addresses from the user’s own domain in Langmail, or with `domain` the whole domain and ' +
        'every address on it. Mail sent to a removed address bounces from then on, so tell the user that and ' +
        'get their yes before calling it. Use it when the user no longer wants an address, such as "remove ' +
        'billing@example.com", or wants to stop using their domain with Langmail. Returns what was removed, ' +
        'the addresses left and the default sending address, which falls back to the Langmail address when it ' +
        'was removed. An address the account does not have is refused and nothing is removed. To see the ' +
        'addresses use check_domain; to add one use add_email_addresses.',
      inputSchema: z.object(removeEmailAddressesShape),
      title: 'Remove email addresses on own domain',
    },
    (args) => removeEmailAddresses(deps, { args, userId: getUserId() })
  )
}
