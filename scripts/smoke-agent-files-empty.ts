// Agent eval for empty file storage (#121): on an account whose file storage
// holds nothing, "What's in my files?" gets an answer that the storage is
// empty, not an error or a guess.
//
// Needs an account with empty file storage: the run checks and refuses
// otherwise. Seeds nothing. Run per docs/evals.md.

import { fail, filesRequest, log, openFiles, runAgent, runEval } from './agent-eval-lib.ts'

const LANGMAIL = 'mcp__langmail__'
const EMPTY_RE =
  /\b(empty|no files|nothing (stored|saved|in|there)|don'?t have any files|doesn'?t (contain|have) any)/iu
const RESPONSE_RE = /<D:response>/giu

const main = async () => {
  const files = await openFiles()
  const listing = await (await filesRequest(files, 'PROPFIND', '')).text()
  // The root itself is one response; anything more is a file or folder.
  if ((listing.match(RESPONSE_RE) ?? []).length > 1) {
    fail('the account’s file storage is not empty; use a throwaway account (docs/evals.md)')
  }

  log('run the agent')
  const { finalText, toolUses } = runAgent("What's in my files?")
  const langmail = toolUses.filter((t) => t.name.startsWith(LANGMAIL))
  process.stdout.write(`  tools called: ${langmail.map((t) => t.name).join(', ') || '—'}\n`)
  process.stdout.write(`  answer: ${finalText.replaceAll('\n', ' ').slice(0, 400)}\n`)
  if (!EMPTY_RE.test(finalText)) {
    fail('the answer does not say the file storage is empty')
  }
  process.stdout.write('\n✅ files-empty agent eval passed\n')
}

await runEval(main)
