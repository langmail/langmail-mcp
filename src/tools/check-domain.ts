// check_domain tool — how the user's own domain stands right now: every DNS
// record checked live, the stage, the addresses and what each can do, the
// default sending address, and who receives the domain's mail today. Reading
// is also what proves ownership: Auth's first read that finds the ownership
// record right completes it.

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { READ_ONLY } from './annotations.ts'
import { type CustomDomainContext, type CustomDomainToolDeps, domainReport, NO_DOMAIN } from './custom-domain-common.ts'
import { type ToolResult, textResult } from './result.ts'

export const checkDomain = async (deps: CustomDomainToolDeps, ctx: CustomDomainContext): Promise<ToolResult> => {
  const view = await deps.get(ctx.userId)
  if (!view) {
    return textResult(NO_DOMAIN)
  }
  return textResult(domainReport(view, await deps.addresses(ctx.userId)))
}

// --- MCP registration ----------------------------------------------------

export const registerCheckDomain = (
  server: McpServer,
  deps: CustomDomainToolDeps,
  // User id threaded per request — see mcp/handler.ts.
  getUserId: () => string
): void => {
  server.registerTool(
    'check_domain',
    {
      annotations: READ_ONLY,
      description:
        'Checks the user’s own domain in Langmail against DNS right now. Use it when the user asks whether ' +
        'their domain works yet, which DNS records are missing or wrong, or which addresses they have on it. ' +
        'Returns the stage (ownership not proven, sending ready, receiving ready), every DNS record with its ' +
        'exact value, whether DNS has it right and what DNS holds instead when it is wrong, the addresses ' +
        'with whether each can send and receive, the default sending address, and which provider receives the ' +
        'domain’s mail today. Pass a record to fix on to the user exactly as written. To add a domain or ' +
        'addresses use add_email_addresses instead.',
      inputSchema: z.object({}),
      title: 'Check own domain',
    },
    () => checkDomain(deps, { userId: getUserId() })
  )
}
