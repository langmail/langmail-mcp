// Checks the self-hosted image (Dockerfile.self-hosted) the way the Docker MCP
// Catalog runs it: `bun run check:image`. Needs Docker with host networking
// (Linux Docker Engine; off by default in Docker Desktop); CI does not run it.
//
// 1. `docker build` of Dockerfile.self-hosted.
// 2. Started over stdio with no settings, as the catalog starts it to list
//    its tools, it answers initialize and a non-empty tools/list, and fails a
//    tool call with an error result naming the settings.
// 3. Started with the catalog entry's example values (server.yaml: STALWART_URL
//    on mail.example.com), it lists the same tools as with no settings and
//    says on stderr that the URL is an example, with no network at all.
// 4. Started with STALWART_URL, STALWART_USERNAME and STALWART_PASSWORD
//    against a fake Stalwart on the host's loopback (host networking), it
//    serves that account: search_emails reaches Stalwart.
// 5. MCP_ACCESS=read-only leaves the sending tools out of the list.

import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'

import { startFakeStalwart } from '../src/test-support/fake-stalwart.ts'

const ROOT = path.resolve(import.meta.dirname, '..')
const IMAGE = 'langmail-mcp-self-hosted:check'
const USERNAME = 'alice'
const PASSWORD = 'app-pass'

const check = (ok: unknown, what: string): void => {
  if (!ok) {
    throw new Error(`check failed: ${what}`)
  }
  process.stdout.write(`ok - ${what}\n`)
}

// The MCP client starts the container as the catalog's gateway does:
// `docker run -i --rm`, the settings as environment variables.
const connect = async (
  env: Record<string, string>,
  network?: string
): Promise<{ client: Client; stderr: () => string }> => {
  const args = ['run', '-i', '--rm', ...(network ? ['--network', network] : [])]
  for (const [name, value] of Object.entries(env)) {
    args.push('-e', `${name}=${value}`)
  }
  args.push(IMAGE)
  const transport = new StdioClientTransport({ args, command: 'docker', stderr: 'pipe' })
  let stderr = ''
  transport.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8')
  })
  const client = new Client({ name: 'check-image', version: '0' })
  try {
    await client.connect(transport)
  } catch (error) {
    process.stderr.write(stderr)
    throw error
  }
  return { client, stderr: () => stderr }
}

const build = spawnSync('docker', ['build', '-f', 'Dockerfile.self-hosted', '-t', IMAGE, '.'], {
  cwd: ROOT,
  stdio: 'inherit',
})
check(build.status === 0, 'the image builds from Dockerfile.self-hosted')

// --- 2. no settings ---------------------------------------------------------
let bareTools: string[] = []
{
  const { client, stderr } = await connect({})
  try {
    check(client.getServerVersion()?.name !== undefined, 'no settings: answers initialize')
    const { tools } = await client.listTools()
    bareTools = tools.map((t) => t.name)
    check(tools.length > 0, `no settings: lists ${tools.length} tools`)
    const search = await client.callTool({ arguments: {}, name: 'search_emails' })
    check(
      search.isError === true && JSON.stringify(search.content).includes('STALWART_URL'),
      'no settings: a tool call is an error naming the settings'
    )
    check(stderr().includes('No mail account is configured'), 'no settings: says so on stderr')
  } finally {
    await client.close()
  }
}

// --- 3. the catalog's example values ---------------------------------------
{
  const { client, stderr } = await connect(
    {
      MCP_ACCESS: 'everything',
      STALWART_PASSWORD: '<STALWART_PASSWORD>',
      STALWART_URL: 'https://mail.example.com',
      STALWART_USERNAME: 'alice',
      // No network: a start that sent anything would fail here.
    },
    'none'
  )
  try {
    const names = (await client.listTools()).tools.map((t) => t.name)
    check(
      JSON.stringify(names) === JSON.stringify(bareTools),
      `example values: lists the same ${names.length} tools as no settings`
    )
    const search = await client.callTool({ arguments: {}, name: 'search_emails' })
    check(search.isError === true, 'example values: a tool call is an error')
    check(stderr().includes('reserved example domain mail.example.com'), 'example values: says so on stderr')
  } finally {
    await client.close()
  }
}

const stalwart = await startFakeStalwart({ password: PASSWORD, username: USERNAME })
try {
  const account = { STALWART_PASSWORD: PASSWORD, STALWART_URL: stalwart.url, STALWART_USERNAME: USERNAME }

  // --- 4. an account ----------------------------------------------------------
  {
    const { client, stderr } = await connect(account, 'host')
    try {
      const search = await client.callTool({ arguments: { todo: true }, name: 'search_emails' })
      check(
        !search.isError && stalwart.jmapCalls.some((c) => c.name === 'Email/query'),
        'an account: search_emails reaches its Stalwart'
      )
      check(stderr().includes('self-hosted mcp ready'), 'an account: logs go to stderr')
    } finally {
      await client.close()
    }
  }

  // --- 5. MCP_ACCESS ----------------------------------------------------------
  {
    const { client } = await connect({ ...account, MCP_ACCESS: 'read-only' }, 'host')
    try {
      const names = new Set((await client.listTools()).tools.map((t) => t.name))
      check(names.has('search_emails') && !names.has('send_draft'), 'MCP_ACCESS=read-only: leaves out send_draft')
    } finally {
      await client.close()
    }
  }
} finally {
  await stalwart.stop()
}

process.stdout.write('the self-hosted image starts without settings and with example values, and serves an account\n')
