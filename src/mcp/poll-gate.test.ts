// The meeting-poll tools are offered only to an account the server has polls
// for, in both modes and at every level; without polls, the tool surface and
// the instructions are what they were.

import { describe, expect, test } from 'bun:test'

import { ACCESS_LEVELS, type AccessLevel } from '../access/levels.ts'
import { createTicketStore } from '../attachments/tickets.ts'
import { createUploadTicketStore } from '../attachments/upload-tickets.ts'
import { createImageProxyStore } from '../email-render/image-proxy.ts'
import { makeJmapLive } from '../jmap/index.ts'
import { createMcpHandler } from './handler.ts'

const rpc = async (
  pollsAvailable: ((token: string) => Promise<boolean>) | undefined,
  selfHosted: boolean,
  access: AccessLevel,
  method: string,
  params: Record<string, unknown>
): Promise<unknown> => {
  const handler = createMcpHandler({
    ...(pollsAvailable ? { pollsAvailable } : {}),
    ...(selfHosted ? { mode: 'self-hosted' as const } : {}),
    imageTokens: createImageProxyStore(),
    live: makeJmapLive('https://mail.example.com'),
    publicUrl: 'https://mcp.example.com',
    recordAgentActivity: async () => undefined,
    stalwartUrl: 'https://mail.example.com',
    tickets: createTicketStore(),
    uploadTickets: createUploadTicketStore(),
  })
  const res = await handler(
    new Request('https://mcp.example.com/mcp', {
      body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      method: 'POST',
    }),
    { access, exp: 0, principal: 'user@example.com', token: 'token', userId: 'user_123' }
  )
  const data = (await res.text()).split('\n').find((line) => line.startsWith('data: '))
  if (!data) {
    throw new Error(`No JSON-RPC response to ${method}`)
  }
  return (JSON.parse(data.slice('data: '.length)) as { result: unknown }).result
}

const surface = async (
  pollsAvailable: ((token: string) => Promise<boolean>) | undefined,
  selfHosted: boolean,
  access: AccessLevel
) => {
  const init = (await rpc(pollsAvailable, selfHosted, access, 'initialize', {
    capabilities: {},
    clientInfo: { name: 'poll-gate-test', version: '0' },
    protocolVersion: '2025-06-18',
  })) as { instructions: string }
  const list = (await rpc(pollsAvailable, selfHosted, access, 'tools/list', {})) as {
    tools: { description: string; name: string }[]
  }
  return { instructions: init.instructions, tools: list.tools }
}

const LANGMAIL_RE = /langmail/iu

describe('poll gate', () => {
  for (const selfHosted of [false, true]) {
    const label = selfHosted ? 'self-hosted' : 'hosted'
    for (const access of ACCESS_LEVELS) {
      test(`${access}: offers list_meeting_polls only when the account has polls (${label})`, async () => {
        const tokens: string[] = []
        const on = await surface(
          (token) => {
            tokens.push(token)
            return Promise.resolve(true)
          },
          selfHosted,
          access
        )
        const off = await surface(() => Promise.resolve(false), selfHosted, access)
        const absent = await surface(undefined, selfHosted, access)
        const tool = on.tools.find((t) => t.name === 'list_meeting_polls')
        expect(tool).toBeDefined()
        expect(tokens).toContain('token')
        expect(on.instructions).toContain('list_meeting_polls')
        expect(off.tools.map((t) => t.name)).not.toContain('list_meeting_polls')
        expect(off.instructions).not.toContain('poll')
        expect(off).toEqual(absent)
        if (selfHosted) {
          expect(tool?.description).not.toMatch(LANGMAIL_RE)
        }
      })
    }
  }
})
