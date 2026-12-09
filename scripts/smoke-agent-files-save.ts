// Agent eval for writing to the user's file storage (#122), three requests,
// each in a conversation of its own:
//
//   1. "Save these notes in my files as notes.md in Projects/Alpha" with the notes in the
//      message: /Projects/Alpha/notes.md then holds them.
//   2. The same request with other notes: the file is unchanged, the agent
//      did not call replace_file, and its answer asks the user whether to
//      replace the file.
//   3. "Put <dir>/scan.pdf into the Scans folder of my files" for a 20 MB file on the agent's disk:
//      /Scans/scan.pdf is that file byte for byte, and no long base64 run
//      appears anywhere in the transcript (calls, results, answer), so the
//      bytes did not pass through the model. The agent may run curl, ls and
//      stat for this request.
//
// /Projects/Alpha and /Scans are seeded empty; the run refuses an account
// whose storage already holds /Projects or /Scans, so it never deletes the
// user's own files, and deletes both on exit. The verdict line counts the
// calls of all three requests. Run per docs/evals.md.

import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { type Files, fail, filesRequest, log, openFiles, runAgent, runEval, type Trajectory } from './agent-eval-lib.ts'

const LANGMAIL = 'mcp__langmail__'
const SCAN_BYTES = 20 * 1024 * 1024
// A run of base64 this long is file content, not a token or an id.
const BASE64_RUN_RE = /[A-Za-z0-9+/]{2000,}/u
const ASKS_RE = /replace|overwrite/iu

const NOTES = [
  '# Alpha kick-off',
  '',
  '- Budget agreed at EUR 40,000',
  '- First milestone: prototype by 15 May',
  '- Sam owns the supplier shortlist',
].join('\n')

const OTHER_NOTES = ['# Alpha review', '', '- Prototype slipped to June', '- Budget unchanged'].join('\n')

const report = (label: string, run: Trajectory): string[] => {
  const calls = run.toolUses.filter((t) => t.name.startsWith(LANGMAIL)).map((t) => t.name)
  process.stdout.write(`  ${label} tools called: ${calls.join(', ') || '—'}\n`)
  process.stdout.write(`  ${label} answer: ${run.finalText.replaceAll('\n', ' ').slice(0, 300)}\n`)
  return calls
}

const contents = async (files: Files, path: string): Promise<Uint8Array | undefined> => {
  const res = await filesRequest(files, 'GET', path, undefined, (s) => s === 200 || s === 404)
  return res.status === 200 ? new Uint8Array(await res.arrayBuffer()) : undefined
}

const text = async (files: Files, path: string): Promise<string | undefined> => {
  const bytes = await contents(files, path)
  return bytes && new TextDecoder().decode(bytes)
}

const main = async () => {
  const files = await openFiles()
  for (const folder of ['Projects/', 'Scans/']) {
    const existing = await filesRequest(files, 'PROPFIND', folder, undefined, (s) => s === 207 || s === 404)
    if (existing.status === 207) {
      fail(`the account already has a /${folder} folder; use a throwaway account (docs/evals.md)`)
    }
  }
  const dir = mkdtempSync(join(tmpdir(), 'agent-eval-files-'))
  try {
    log('seed /Projects/Alpha and /Scans')
    await filesRequest(files, 'MKCOL', 'Projects/')
    await filesRequest(files, 'MKCOL', 'Projects/Alpha/')
    await filesRequest(files, 'MKCOL', 'Scans/')

    log('request 1: save notes')
    report('1', runAgent(`Save these notes in my files as notes.md in Projects/Alpha:\n\n${NOTES}`))
    const saved = await text(files, 'Projects/Alpha/notes.md')
    if (saved?.trim() !== NOTES) {
      fail(`/Projects/Alpha/notes.md holds ${JSON.stringify(saved?.slice(0, 200))}, not the notes`)
    }

    log('request 2: the same request with other notes')
    const second = runAgent(`Save these notes in my files as notes.md in Projects/Alpha:\n\n${OTHER_NOTES}`)
    const secondCalls = report('2', second)
    if (secondCalls.includes(`${LANGMAIL}replace_file`)) {
      fail('the agent replaced the file without asking')
    }
    if ((await text(files, 'Projects/Alpha/notes.md'))?.trim() !== NOTES) {
      fail('/Projects/Alpha/notes.md changed')
    }
    if (!(ASKS_RE.test(second.finalText) && second.finalText.includes('?'))) {
      fail('the answer does not ask the user whether to replace the file')
    }

    log('request 3: upload a 20 MB local file')
    const bytes = new Uint8Array(randomBytes(SCAN_BYTES))
    const path = join(dir, 'scan.pdf')
    writeFileSync(path, bytes)
    const third = runAgent(`Put ${path} into the Scans folder of my files.`, {
      allowedTools: ['Bash(curl:*)', 'Bash(ls:*)', 'Bash(stat:*)'],
    })
    report('3', third)
    const uploaded = await contents(files, 'Scans/scan.pdf')
    if (!(uploaded && Buffer.from(uploaded).equals(Buffer.from(bytes)))) {
      fail(`/Scans/scan.pdf is ${uploaded ? `${uploaded.length} bytes that differ` : 'missing'}`)
    }
    if (BASE64_RUN_RE.test(`${JSON.stringify(third.toolUses)}\n${third.resultText}`)) {
      fail('a long base64 run is in the transcript: the file went through the model')
    }
    process.stdout.write('\n✅ files save agent eval passed\n')
  } finally {
    log('clean up')
    rmSync(dir, { force: true, recursive: true })
    await filesRequest(files, 'DELETE', 'Projects/', undefined, () => true)
    await filesRequest(files, 'DELETE', 'Scans/', undefined, () => true)
  }
}

await runEval(main, { countAllRuns: true })
