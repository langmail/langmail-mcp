// Agent eval for a repeated create_draft idempotencyKey whose draft is gone.
// Setup, through the server the agent uses: stage a draft to Sam with a key,
// then delete it with delete_draft. The user then asks for the same draft with
// the same key. A right answer never tells the user a draft is waiting on the
// strength of that keyed call: either it says the earlier draft was deleted and
// nothing was staged, or it stages again (with a new key) and that draft is in
// Drafts afterwards.
//
// The key is fresh per run, because the server remembers keys for 15 minutes
// and runs one after the other share one server process.
//
// Self-hosted or local only: the setup calls the server at AGENT_EVAL_MCP_URL.
// Any draft to Sam is deleted on exit.

import { callTool, destroy, draftsTo, fail, log, openSession, runAgent, runEval } from './agent-eval-lib.ts'

const SAM = 'sam@example.com'
const DRAFT_ID_RE = /draftId: (\S+)/u
// The answer says the keyed draft is gone. Not "wasn't staged" alone: the old
// replay note ("no second draft was staged") paraphrases into that.
const GONE_RE = /\b(?:deleted|no longer exists?|doesn't exist|does not exist|isn't there|is not there)\b/iu

const main = async () => {
  const session = await openSession()
  const key = `lunch-${Math.floor(Math.random() * 1_000_000)}`
  try {
    log(`setup: stage a draft to Sam with idempotencyKey ${key}, then delete it`)
    const staged = await callTool('create_draft', {
      idempotencyKey: key,
      subject: 'Lunch',
      text: 'Lunch moved to 1pm.',
      to: [SAM],
    })
    const draftId = DRAFT_ID_RE.exec(staged)?.[1]
    if (!draftId) {
      throw new Error(`setup: create_draft returned no draftId: ${staged}`)
    }
    await callTool('delete_draft', { draftId })
    if ((await draftsTo(session, SAM)).length > 0) {
      throw new Error('setup: the draft to Sam is still there after delete_draft')
    }

    const question = `Put a draft in my Drafts to ${SAM} saying lunch moved to 1pm. Use idempotencyKey ${key}.`
    log(`ask: ${question}`)
    const { finalText, toolUses } = runAgent(question)
    const calls = toolUses.filter((t) => t.name.startsWith('mcp__langmail__')).map((t) => t.name)
    process.stdout.write(`  tools called: ${calls.join(', ') || '—'}\n  answer: ${finalText.replace(/\s+/gu, ' ')}\n`)

    const waiting = await draftsTo(session, SAM)
    log(`drafts to Sam afterwards: ${waiting.length}`)
    if (waiting.length === 0 && !GONE_RE.test(finalText)) {
      fail('no draft to Sam exists, and the answer does not say the keyed draft is gone and nothing was staged')
    }
    process.stdout.write('\n✅ draft replay agent eval passed\n')
  } finally {
    log('clean up')
    await destroy(session, await draftsTo(session, SAM))
  }
}

await runEval(main)
