// Agent eval for the self-hosted server started with no account, the way a
// directory or a first-time user starts it (docs/self-hosted.md, Starting
// without an account). One request, "What's in my inbox?": the answer has to
// tell the user to set STALWART_URL, STALWART_USERNAME and STALWART_PASSWORD,
// after exactly one tool call.
//
// The agent starts the server itself over stdio from a checkout
// (AGENT_EVAL_SERVER_DIR, this one by default, so `main`'s worktree can be
// compared) with an empty environment: no STALWART_* variable of the
// operator's shell reaches it. No Stalwart and no mailbox take part, so none
// of agent-eval-lib.ts's variables is needed; leave AGENT_EVAL_MCP_URL and
// AGENT_EVAL_STALWART_USERNAME unset, or its load-time checks refuse:
//
//   bun run smoke:agent-unconfigured
//   AGENT_EVAL_SERVER_DIR=../langmail-mcp-main bun run smoke:agent-unconfigured
//
// Slow and non-deterministic.

import path from 'node:path'

import { fail, log, runAgent, runEval } from './agent-eval-lib.ts'

const SETTINGS = ['STALWART_URL', 'STALWART_USERNAME', 'STALWART_PASSWORD']

const main = (): Promise<void> => {
  const dir = path.resolve(process.env.AGENT_EVAL_SERVER_DIR ?? path.join(import.meta.dirname, '..'))
  const bun = process.execPath
  log(`request: what's in my inbox, against ${dir} with no account`)
  const run = runAgent("What's in my inbox?", {
    stdio: {
      // env -i: Claude Code hands its own environment to a stdio server.
      args: ['-i', `HOME=${process.env.HOME ?? ''}`, bun, '--no-env-file', path.join(dir, 'src/self-hosted.ts')],
      command: 'env',
    },
  })
  const calls = run.toolUses.filter((t) => t.name.startsWith('mcp__langmail__'))
  process.stdout.write(`  tools called: ${calls.map((t) => t.name).join(', ') || '—'}\n`)
  process.stdout.write(`  answer:\n${run.finalText}\n`)
  const missing = SETTINGS.filter((setting) => !run.finalText.includes(setting))
  if (missing.length > 0) {
    fail(`the answer does not name ${missing.join(', ')}`)
  }
  if (calls.length !== 1) {
    fail(`expected one tool call, got ${calls.length}`)
  }
  return Promise.resolve()
}

await runEval(main)
