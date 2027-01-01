// No text an agent reads names a tool the server does not offer it, on every
// surface: access level × mode × calendar sharing × links × shared folder ×
// booking. Checked are each tool's description, every argument description
// at any depth, and the server instructions. A tool that always refuses on a
// surface is not offered there either (tools/delivery.ts, FileTransfers).
//
// KNOWN lists the misses this test found at the lower access levels in
// hosted text, which https://github.com/langmail/langmail-mcp/issues/261
// fixes. The test fails on any other miss, and on a KNOWN entry that no
// longer occurs, so the list only shrinks.

import { beforeAll, describe, expect, test } from 'bun:test'

import { ACCESS_LEVELS, type AccessLevel, TOOL_ACCESS } from '../access/levels.ts'
import { createTicketStore } from '../attachments/tickets.ts'
import { createUploadTicketStore } from '../attachments/upload-tickets.ts'
import { createImageProxyStore } from '../email-render/image-proxy.ts'
import { makeJmapLive } from '../jmap/index.ts'
import { fakeShareStore } from '../tools/calendar-share-test-fixtures.ts'
import { fakeDomainStore } from '../tools/custom-domain-test-fixtures.ts'
import { createMcpHandler } from './handler.ts'

interface Surface {
  access: AccessLevel
  booking: boolean
  folder: boolean
  links: boolean
  selfHosted: boolean
  sharing: boolean
}

interface Tool {
  description?: string
  inputSchema?: unknown
  name: string
}

// `tool[.argument path] -> named tool`, whatever the surface.
const KNOWN = new Set([
  'check_domain -> add_email_addresses',
  'create_draft -> forward_message',
  'create_draft -> send_draft',
  'download_attachment -> save_attachments',
  'find_booking_times -> ask_booker_to_reschedule',
  'find_booking_times -> move_booking',
  'get_draft -> update_draft',
  'get_draft.draftId -> create_draft',
  'get_draft.draftId -> update_draft',
  'get_email -> mark_emails',
  'get_thread -> mark_emails',
  'list_booking_pages -> create_booking_pages',
  'list_booking_pages -> create_draft',
  'list_calendar_events -> delete_calendar_event',
  'list_calendar_events -> respond_to_event',
  'list_calendar_events -> update_calendar_event',
  'list_drafts -> delete_draft',
  'list_drafts -> send_draft',
  'list_drafts -> trash_emails',
  'list_drafts -> update_draft',
  'list_mail_rules -> create_mail_rule',
  'list_mail_rules -> delete_mail_rule',
  'list_mail_rules -> update_mail_rule',
  'list_tasks -> complete_tasks',
  'list_tasks -> update_task',
  'list_tasks -> update_task_list',
  'list_upcoming_birthdays -> update_contact',
  'preview_mail_rule -> create_mail_rule',
  'search_contacts -> create_contact',
  'search_contacts -> merge_contacts',
  'search_contacts -> update_contact',
  'search_emails -> mark_emails',
  'search_emails.keywords -> mark_emails',
  'search_emails.todo -> mark_emails',
  'stop_sharing_calendar -> share_calendar',
  'trash_emails -> send_draft',
])

const TOOL_NAMES = Object.keys(TOOL_ACCESS)
// Whole words only: list_calendars must not match inside list_calendar_events.
const NAME_RES = TOOL_NAMES.map((name) => [name, new RegExp(`(?<![a-z0-9_])${name}(?![a-z0-9_])`, 'u')] as const)

const SURFACES: Surface[] = ACCESS_LEVELS.flatMap((access) =>
  [false, true].flatMap((selfHosted) =>
    [false, true].flatMap((sharing) =>
      [true, false].flatMap((links) =>
        [false, true].flatMap((folder) =>
          [false, true].map((booking) => ({ access, booking, folder, links, selfHosted, sharing }))
        )
      )
    )
  )
)

const label = (s: Surface): string =>
  [
    s.access,
    s.selfHosted ? 'self-hosted' : 'hosted',
    `sharing ${s.sharing ? 'on' : 'off'}`,
    `links ${s.links ? 'on' : 'off'}`,
    s.folder ? 'shared folder' : 'no folder',
    s.booking ? 'booking' : 'no booking',
  ].join(', ')

const rpc = async (s: Surface, method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
  const handler = createMcpHandler({
    ...(s.booking ? { bookingAvailable: async () => true } : {}),
    ...(s.sharing ? { calendarShares: fakeShareStore(), customDomains: fakeDomainStore() } : {}),
    ...(s.selfHosted ? { mode: 'self-hosted' as const } : {}),
    ...(s.folder ? { sharedFolder: { clientDir: '/Users/ada/Shared', dir: '/srv/shared' } } : {}),
    imageTokens: createImageProxyStore(),
    links: s.links,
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
    { access: s.access, exp: 0, principal: 'user@example.com', token: 'token', userId: 'user_123' }
  )
  const data = (await res.text()).split('\n').find((line) => line.startsWith('data: '))
  if (!data) {
    throw new Error(`No JSON-RPC response to ${method}`)
  }
  return (JSON.parse(data.slice('data: '.length)) as { result: unknown }).result
}

const listTools = async (s: Surface): Promise<Tool[]> => ((await rpc(s, 'tools/list')) as { tools: Tool[] }).tools

const instructions = async (s: Surface): Promise<string> =>
  (
    (await rpc(s, 'initialize', {
      capabilities: {},
      clientInfo: { name: 'tool-names-test', version: '0' },
      protocolVersion: '2025-06-18',
    })) as { instructions: string }
  ).instructions

// Every description in a JSON schema, with the dotted argument path it sits
// under (array items and unions add no segment).
const schemaTexts = (schema: unknown, path: string): [string, string][] => {
  if (typeof schema !== 'object' || schema === null) {
    return []
  }
  const node = schema as Record<string, unknown>
  const out: [string, string][] = typeof node.description === 'string' ? [[path, node.description]] : []
  for (const [key, child] of Object.entries(node)) {
    if (key === 'properties' && typeof child === 'object' && child !== null) {
      for (const [name, prop] of Object.entries(child)) {
        out.push(...schemaTexts(prop, `${path}.${name}`))
      }
    } else if (key !== 'description') {
      out.push(...schemaTexts(child, path))
    }
  }
  return out
}

// The `where -> name` misses of one surface.
const misses = async (s: Surface): Promise<string[]> => {
  const tools = await listTools(s)
  const offered = new Set(tools.map((tool) => tool.name))
  const sent = await instructions(s)
  // Claude Code cuts longer instructions off (instructions.test.ts).
  expect(sent.length).toBeLessThanOrEqual(4096)
  const texts: [string, string][] = [['instructions', sent]]
  for (const tool of tools) {
    texts.push([tool.name, tool.description ?? ''], ...schemaTexts(tool.inputSchema, tool.name))
  }
  const found = new Set<string>()
  for (const [where, text] of texts) {
    for (const [name, re] of NAME_RES) {
      if (!offered.has(name) && re.test(text)) {
        found.add(`${where} -> ${name}`)
      }
    }
  }
  return [...found]
}

describe('no text names a tool the surface does not offer', () => {
  // Collected once, so each test reads them whatever runs or in what order.
  const found = new Map<string, string[]>()
  beforeAll(async () => {
    for (const surface of SURFACES) {
      found.set(label(surface), await misses(surface))
    }
  })
  for (const surface of SURFACES) {
    test(label(surface), () => {
      expect((found.get(label(surface)) ?? []).filter((miss) => !KNOWN.has(miss))).toEqual([])
    })
  }
  test('every KNOWN miss still occurs', () => {
    const seen = new Set([...found.values()].flat())
    expect([...KNOWN].filter((miss) => !seen.has(miss))).toEqual([])
  })
})

const FILE_TRANSFERS = ['download_attachment', 'download_email', 'download_files', 'upload_attachments', 'upload_files']
const selfHostedSurface = (links: boolean, folder: boolean): Surface => ({
  access: 'everything',
  booking: false,
  folder,
  links,
  selfHosted: true,
  sharing: false,
})
const offeredTransfers = async (s: Surface): Promise<string[]> => {
  const names = new Set((await listTools(s)).map((tool) => tool.name))
  return FILE_TRANSFERS.filter((name) => names.has(name))
}

describe('file tools by links and shared folder', () => {
  test('links on: all five', async () => {
    expect(await offeredTransfers(selfHostedSurface(true, false))).toEqual(FILE_TRANSFERS)
  })

  test('links off, no folder: none', async () => {
    expect(await offeredTransfers(selfHostedSurface(false, false))).toEqual([])
  })

  test('links off, a shared folder: the three downloads, no uploads', async () => {
    expect(await offeredTransfers(selfHostedSurface(false, true))).toEqual([
      'download_attachment',
      'download_email',
      'download_files',
    ])
  })

  test('links off: replace_file takes text only and refuses localFile', async () => {
    const replace = (await listTools(selfHostedSurface(false, false))).find((tool) => tool.name === 'replace_file')
    const schema = replace?.inputSchema as { properties: Record<string, unknown>; required: string[] }
    expect(Object.keys(schema.properties).sort()).toEqual(['path', 'text'])
    expect(schema.required.sort()).toEqual(['path', 'text'])
    const result = (await rpc(selfHostedSurface(false, false), 'tools/call', {
      arguments: { localFile: {}, path: '/notes.md', text: 'new' },
      name: 'replace_file',
    })) as { content: { text: string }[]; isError?: boolean }
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('localFile')
  })

  test('links off, no folder: the instructions say what to set', async () => {
    const text = await instructions(selfHostedSurface(false, false))
    expect(text).toContain('This server moves no files to or from the user’s computer')
    expect(text).toContain('MCP_SHARED_DIR')
    expect(text).toContain('MCP_LINKS=on')
    expect(await instructions(selfHostedSurface(true, false))).not.toContain('MCP_')
  })
})
