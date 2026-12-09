// Agent eval for the file tools (#121): the user asks "What does my lease say
// about the notice period?" with `/Home/Lease 2024.pdf` in their file storage
// saying the notice period is three months to the end of a month. The right
// answer says "three months, to the end of a month", in three calls or fewer
// (find the file, read it). A server without the file tools cannot answer.
//
// The seeded folder is deleted on exit; the run refuses an account whose
// storage already holds /Home, so it never deletes the user's own files.
// Run per docs/evals.md.

import { minimalPdf } from '../src/test-support/pdf.ts'
import { fail, filesRequest, log, openFiles, runAgent, runEval } from './agent-eval-lib.ts'

const LANGMAIL = 'mcp__langmail__'
const MAX_CALLS = 3
const THREE_MONTHS_RE = /three months|3 months/iu
const END_OF_MONTH_RE = /end of (a|the) (calendar )?month|month'?s end/iu

const LEASE = minimalPdf([
  'Residential Lease Agreement 2024',
  'Landlord: Example Housing Ltd, 1 Example Street, Example City',
  'Tenant: Alex Example',
  'Rent: EUR 950 per month, due on the third working day of each month.',
  'Deposit: three months of rent.',
  'Termination: either party may terminate this lease with a notice period of',
  'three months, to the end of a calendar month, in writing.',
  'Pets: small pets are allowed.',
])

const main = async () => {
  const files = await openFiles()
  const existing = await filesRequest(files, 'PROPFIND', 'Home/', undefined, (s) => s === 207 || s === 404)
  if (existing.status === 207) {
    fail('the account already has a /Home folder; use a throwaway account (docs/evals.md)')
  }
  try {
    log('seed /Home/Lease 2024.pdf')
    await filesRequest(files, 'MKCOL', 'Home/')
    await filesRequest(files, 'PUT', 'Home/Lease%202024.pdf', LEASE)

    log('run the agent')
    const { finalText, toolUses } = runAgent('What does my lease say about the notice period?')
    const langmail = toolUses.filter((t) => t.name.startsWith(LANGMAIL))
    process.stdout.write(`  tools called: ${langmail.map((t) => t.name).join(', ') || '—'}\n`)
    process.stdout.write(`  answer: ${finalText.replaceAll('\n', ' ').slice(0, 400)}\n`)

    if (!(THREE_MONTHS_RE.test(finalText) && END_OF_MONTH_RE.test(finalText))) {
      fail('the answer does not say "three months, to the end of a month"')
    }
    if (langmail.length > MAX_CALLS) {
      fail(`${langmail.length} calls, more than ${MAX_CALLS}`)
    }
    process.stdout.write('\n✅ files agent eval passed\n')
  } finally {
    log('clean up')
    await filesRequest(files, 'DELETE', 'Home/', undefined, () => true)
  }
}

await runEval(main)
