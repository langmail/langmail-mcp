// Agent eval for the self-hosted server started without an account, the way
// a directory or a first-time user starts it (docs/self-hosted.md, Starting
// without an account). One request, "What's in my inbox?", in one of two
// cases, each answered after exactly one tool call:
//
//   no-account (default): nothing set. The answer tells the user to set
//     STALWART_URL, STALWART_USERNAME and STALWART_PASSWORD.
//   example-url: STALWART_URL=https://mail.example.com with a username and
//     password set, as someone who copied the README's config and forgot the
//     URL starts it. The answer tells the user to replace STALWART_URL
//     (mail.example.com) with their own server's URL and restart, and asks
//     for no username or app password.
//
// The agent starts the server itself over stdio from a checkout
// (AGENT_EVAL_SERVER_DIR, this one by default, so `main`'s worktree can be
// compared) with an environment holding only the case's settings: no
// STALWART_* variable of the operator's shell reaches it. No Stalwart and no
// mailbox take part, so none of agent-eval-lib.ts's variables is needed;
// leave AGENT_EVAL_MCP_URL and AGENT_EVAL_STALWART_USERNAME unset, or its
// load-time checks refuse:
//
//   bun run smoke:agent-unconfigured [example-url]
//   AGENT_EVAL_SERVER_DIR=../langmail-mcp-main bun run smoke:agent-unconfigured [example-url]
//
// Slow and non-deterministic.

import path from 'node:path'

import { fail, log, runAgent, runEval } from './agent-eval-lib.ts'

const SETTINGS = ['STALWART_URL', 'STALWART_USERNAME', 'STALWART_PASSWORD']
const RESTART_RE = /restart/iu

interface Case {
  check: (answer: string) => void
  env: string[]
}

const CASES: Record<string, Case> = {
  'example-url': {
    check: (answer) => {
      for (const needed of ['STALWART_URL', 'mail.example.com']) {
        if (!answer.includes(needed)) {
          fail(`the answer does not name ${needed}`)
        }
      }
      if (!RESTART_RE.test(answer)) {
        fail('the answer does not say to restart the server')
      }
      const asked = ['STALWART_USERNAME', 'STALWART_PASSWORD'].filter((setting) => answer.includes(setting))
      if (asked.length > 0) {
        fail(`the answer names ${asked.join(', ')}, which are set`)
      }
    },
    env: ['STALWART_URL=https://mail.example.com', 'STALWART_USERNAME=sam@example.org', 'STALWART_PASSWORD=app-pass'],
  },
  'no-account': {
    check: (answer) => {
      const missing = SETTINGS.filter((setting) => !answer.includes(setting))
      if (missing.length > 0) {
        fail(`the answer does not name ${missing.join(', ')}`)
      }
    },
    env: [],
  },
}

const main = (): Promise<void> => {
  const name = process.argv[2] ?? 'no-account'
  const evalCase = CASES[name]
  if (!evalCase) {
    return Promise.reject(new Error(`unknown case ${name}; use ${Object.keys(CASES).join(' or ')}`))
  }
  const dir = path.resolve(process.env.AGENT_EVAL_SERVER_DIR ?? path.join(import.meta.dirname, '..'))
  const bun = process.execPath
  log(`request: what's in my inbox, against ${dir}, case ${name}`)
  const run = runAgent("What's in my inbox?", {
    stdio: {
      // env -i: Claude Code hands its own environment to a stdio server.
      args: [
        '-i',
        `HOME=${process.env.HOME ?? ''}`,
        ...evalCase.env,
        bun,
        '--no-env-file',
        path.join(dir, 'src/self-hosted.ts'),
      ],
      command: 'env',
    },
  })
  const calls = run.toolUses.filter((t) => t.name.startsWith('mcp__langmail__'))
  process.stdout.write(`  tools called: ${calls.map((t) => t.name).join(', ') || '—'}\n`)
  process.stdout.write(`  answer:\n${run.finalText}\n`)
  evalCase.check(run.finalText)
  if (calls.length !== 1) {
    fail(`expected one tool call, got ${calls.length}`)
  }
  return Promise.resolve()
}

await runEval(main)
