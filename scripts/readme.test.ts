// Keeps the README's generated and copied parts honest: the tools table, the
// install buttons and the configuration table each fail here when they drift
// from the code or from the config block at the top of the README.

import { expect, test } from 'bun:test'

import { HELP } from '../src/self-hosted/config.ts'
import { README_PATH, renderToolsTable, TOOLS_END, TOOLS_START, withToolsTable } from './readme-tools.ts'

const readme = await Bun.file(README_PATH).text()

const MCP_SERVERS_BLOCK_RE = /```json\n(\{\n {2}"mcpServers"[\s\S]*?)\n```/u
// `  NAME (--flag): …` or `  NAME: …`, one per setting in --help.
const HELP_SETTING_RE = /^ {2}([A-Z][A-Z_]+)(?: \((--[a-z-]+)\))?:/gmu
const REGEX_SPECIAL_RE = /[.?]/gu

const section = (heading: string): string => {
  const start = readme.indexOf(`\n## ${heading}\n`)
  if (start === -1) {
    throw new Error(`README.md has no "## ${heading}" section`)
  }
  const end = readme.indexOf('\n## ', start + 1)
  return readme.slice(start, end === -1 ? undefined : end)
}

test('the tools table matches the tools the self-hosted server registers (bun run readme:tools)', async () => {
  expect(readme).toContain(TOOLS_START)
  expect(readme).toContain(TOOLS_END)
  expect(readme).toBe(withToolsTable(readme, await renderToolsTable()))
})

test('the install buttons encode the langmail entry of the config block at the top', () => {
  const block = readme.match(MCP_SERVERS_BLOCK_RE)?.[1]
  if (!block) {
    throw new Error('README.md has no mcpServers block')
  }
  const entry = (JSON.parse(block) as { mcpServers: Record<string, unknown> }).mcpServers.langmail
  expect(entry).toBeDefined()

  const href = (prefix: string): URL => {
    const match = readme.match(new RegExp(`href="(${prefix.replace(REGEX_SPECIAL_RE, '\\$&')}[^"]+)"`, 'u'))?.[1]
    if (!match) {
      throw new Error(`README.md has no ${prefix} button`)
    }
    return new URL(match.replaceAll('&amp;', '&'))
  }

  const vscode = href('https://insiders.vscode.dev/redirect/mcp/install?')
  expect(vscode.searchParams.get('name')).toBe('langmail-mcp')
  expect(JSON.parse(vscode.searchParams.get('config') ?? '')).toEqual(entry)

  const cursor = href('https://cursor.com/en/install-mcp?')
  expect(cursor.searchParams.get('name')).toBe('langmail-mcp')
  const base64 = cursor.searchParams.get('config') ?? ''
  expect(JSON.parse(Buffer.from(base64, 'base64').toString('utf8'))).toEqual(entry)
})

test('the configuration table lists every setting --help lists, with its flag', () => {
  const table = section('Configuration')
  const settings = [...HELP.matchAll(HELP_SETTING_RE)].map(([, variable, flag]) => ({ flag, variable }))
  expect(settings.length).toBeGreaterThan(10)
  for (const { flag, variable } of settings) {
    expect(table).toContain(`| \`${variable}\` | ${flag ? `\`${flag}\`` : 'none'} |`)
  }
})
