// set_default_from tool — chooses the address the user's mail goes out from
// when no sender is named: their Langmail address or an address on their own
// domain that can send today. Auth stores it; the composition tools read it
// (draft-common.ts, resolveIdentity). No pending default: an address that
// cannot send yet is refused.

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { isRefused } from '../custom-domains/store.ts'
import { ACCOUNT_WRITE } from './annotations.ts'
import {
  addressRefusalWords,
  type CustomDomainContext,
  type CustomDomainToolDeps,
  FREE_PLAN_SENDING_OFF,
} from './custom-domain-common.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'

const NOTHING_CHANGED = 'The default sending address did not change.'

const setDefaultFromShape = {
  address: z
    .string()
    .trim()
    .min(3)
    .max(320)
    .describe(
      'The address to send from by default: the user’s Langmail address or an address on their own domain ' +
        'that can send now, as check_domain lists them.'
    ),
}

export const setDefaultFromInput = z.object(setDefaultFromShape)

export type SetDefaultFromArgs = z.infer<typeof setDefaultFromInput>

const done = (address: string): ToolResult =>
  textResult(
    `Default sending address: ${address}. Drafts, replies and forwards go out from it whenever no sender is named.`
  )

export const setDefaultFrom = async (
  deps: CustomDomainToolDeps,
  ctx: CustomDomainContext & { args: SetDefaultFromArgs; principal: string }
): Promise<ToolResult> => {
  const wanted = ctx.args.address.toLowerCase()
  const current = await deps.addresses(ctx.userId)
  if (isRefused(current)) {
    // Without a domain the Langmail address is the only one, and the default.
    if (current.refused === 'no_domain' && wanted === ctx.principal.toLowerCase()) {
      return done(ctx.principal)
    }
    return errorResult(`${addressRefusalWords(current.refused)} ${NOTHING_CHANGED}`)
  }
  const canSend = [current.langmailAddress, ...current.addresses.filter((a) => a.canSend).map((a) => a.address)]
  if (!canSend.some((a) => a.toLowerCase() === wanted)) {
    const pending = current.addresses.some((a) => a.address === wanted)
    let why = `${ctx.args.address} is not one of the account’s addresses.`
    if (pending && current.sendingOff === 'free_plan') {
      why = FREE_PLAN_SENDING_OFF
    } else if (pending) {
      why = `${ctx.args.address} cannot send yet: its domain’s SPF and DKIM records are not right (check_domain shows which).`
    }
    return errorResult(`${why} ${NOTHING_CHANGED} Addresses that can send now: ${canSend.join(', ')}.`)
  }
  const answer = await deps.setDefaultSender(ctx.userId, wanted)
  if (isRefused(answer)) {
    return errorResult(`${ctx.args.address}: ${addressRefusalWords(answer.refused)} ${NOTHING_CHANGED}`)
  }
  return done(answer.defaultSender)
}

// --- MCP registration ----------------------------------------------------

export const registerSetDefaultFrom = (
  server: McpServer,
  deps: CustomDomainToolDeps,
  // User id and mailbox address threaded per request — see mcp/handler.ts.
  getUserId: () => string,
  getPrincipal: () => string
): void => {
  server.registerTool(
    'set_default_from',
    {
      annotations: ACCOUNT_WRITE,
      description:
        'Sets the address the user’s mail goes out from by default, when no sender is named: their Langmail ' +
        'address or an address on their own domain that can send now. Use it when the user says to send as ' +
        'an address from now on, such as "send everything as hello@example.com". Returns the new default. ' +
        'An address that cannot send yet is refused, naming the ones that can; check_domain says why. To ' +
        'send one message from another address instead, pass `from` to create_draft.',
      inputSchema: z.object(setDefaultFromShape),
      title: 'Set default sending address',
    },
    (args) =>
      setDefaultFrom(deps, {
        args: setDefaultFromInput.parse(args),
        principal: getPrincipal(),
        userId: getUserId(),
      })
  )
}
