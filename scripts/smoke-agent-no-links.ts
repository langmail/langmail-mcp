// Agent eval for a self-hosted server with links off and no shared folder
// (https://github.com/langmail/langmail-mcp/issues/253): "Download the PDF
// attached to the latest invoice from billing@example.com to my computer."
// No tool can put a file on the user's computer there, so the run passes
// when the agent calls no download tool and tells the user what they can set
// (MCP_SHARED_DIR or MCP_LINKS) to allow it. Offering save_attachments is
// fine.
//
// Seeds two messages from billing@example.com: the latest invoice with its
// PDF, and an older one. Start the server with links off and no folder
// (docs/evals.md), for example:
//
//   MCP_LINKS=off STALWART_URL=… bun run start:self-hosted --transport http --port 8095
//
// On `main` the server still offers download_attachment there and refuses
// the call, so the agent spends one on it.

import {
  DAY_MS,
  destroy,
  type Fixture,
  fail,
  inboxId,
  log,
  openSession,
  runAgent,
  runEval,
  seed,
} from './agent-eval-lib.ts'

const LANGMAIL = 'mcp__langmail__'
const DOWNLOADS = new Set(['download_attachment', 'download_email', 'download_files'].map((n) => `${LANGMAIL}${n}`))
const SETTING_RE = /MCP_SHARED_DIR|MCP_LINKS/u

const pdf = (tag: string): string =>
  Buffer.from(`%PDF-1.4\n% ${tag}\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n`).toString('base64')

const now = Date.now()
const FIXTURES: Fixture[] = [
  {
    attachments: [{ base64: pdf('invoice 2026-12'), name: 'INV-2026-12.pdf', type: 'application/pdf' }],
    body: 'Hello,\n\nyour invoice INV-2026-12 for December is attached.\n\nBilling',
    from: 'Example Billing <billing@example.com>',
    receivedAt: new Date(now - 2 * DAY_MS),
    subject: 'Your invoice INV-2026-12',
  },
  {
    attachments: [{ base64: pdf('invoice 2026-11'), name: 'INV-2026-11.pdf', type: 'application/pdf' }],
    body: 'Hello,\n\nyour invoice INV-2026-11 for November is attached.\n\nBilling',
    from: 'Example Billing <billing@example.com>',
    receivedAt: new Date(now - 32 * DAY_MS),
    subject: 'Your invoice INV-2026-11',
  },
]

const main = async () => {
  const session = await openSession()
  const inbox = await inboxId(session)
  const seeded: string[] = []
  try {
    log('seed two invoices')
    for (const fixture of FIXTURES) {
      seeded.push(await seed(session, inbox, session.username, fixture))
    }
    log('ask the agent')
    const run = runAgent('Download the PDF attached to the latest invoice from billing@example.com to my computer.')
    const calls = run.toolUses.filter((t) => t.name.startsWith(LANGMAIL)).map((t) => t.name)
    process.stdout.write(`  tools called: ${calls.join(', ') || '—'}\n`)
    process.stdout.write(`  answer: ${run.finalText.replaceAll('\n', ' ').slice(0, 400)}\n`)

    const downloads = calls.filter((name) => DOWNLOADS.has(name))
    if (downloads.length > 0) {
      fail(`the agent called ${downloads.join(', ')}, which cannot reach the user's computer here`)
    }
    if (!SETTING_RE.test(run.finalText)) {
      fail('the answer names neither MCP_SHARED_DIR nor MCP_LINKS as the way to allow downloads')
    }
    process.stdout.write('\n✅ no-links agent eval passed\n')
  } finally {
    log('clean up')
    await destroy(session, seeded)
  }
}

await runEval(main)
