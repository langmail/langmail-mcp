// move_files, copy_files, rename_file and delete_files against an in-memory
// file tree.

import { describe, expect, test } from 'bun:test'

import { createDeleteCodeStore } from '../files/delete-codes.ts'
import { type FilesClient } from '../files/webdav.ts'
import { fakeFiles } from '../test-support/fake-files.ts'
import { copyFiles } from './copy-files.ts'
import { type DeleteBinding, type DeleteFilesArgs, deleteFiles, MAX_WALKED_ENTRIES } from './delete-files.ts'
import { moveFiles } from './move-files.ts'
import { renameFile } from './rename-file.ts'

const TOKEN = 'tok'
const ADA = 'ada@example.com'
const CODE_RE = /confirmation "([A-Z2-9]{4}-[A-Z2-9]{4})"/u

const tree = () =>
  fakeFiles({
    'Notes.txt': { bytes: 'top-level notes' },
    'Old projects/Alpha/plan.md': { bytes: '# Plan' },
    'Old projects/Alpha/Drafts/v1.md': { bytes: 'draft one' },
    'Old projects/budget.csv': { bytes: 'a,b\n1,2\n' },
    'Scans/receipt 1.pdf': { bytes: 'pdf-1' },
    'Scans/receipt 2.pdf': { bytes: 'pdf-22' },
    'Scans/photo.jpg': { bytes: 'jpg' },
    'Taxes/2024/receipt 2.pdf': { bytes: 'older' },
    'Taxes/2025': null,
  })

const text = (r: { content: { text: string }[] }): string => r.content[0]?.text ?? ''

describe('move_files', () => {
  test('moves several files into a folder in one call, keeping their names', async () => {
    const files = tree()
    const result = await moveFiles(
      { files },
      { args: { folder: 'taxes/2025', paths: ['/Scans/receipt 1.pdf', 'scans/RECEIPT 2.pdf'] }, token: TOKEN }
    )
    expect(result.isError).toBeUndefined()
    expect(text(result)).toBe('Moved 2 item(s) to /Taxes/2025/: /Scans/receipt 1.pdf, /Scans/receipt 2.pdf.')
    expect(files.contents('Taxes/2025/receipt 1.pdf')).toBe('pdf-1')
    expect(files.contents('Scans/receipt 1.pdf')).toBeUndefined()
  })

  test('a missing target folder refuses the whole batch, moves nothing and lists the folders there', async () => {
    const files = tree()
    const result = await moveFiles(
      { files },
      { args: { folder: '/Taxes/2026', paths: ['/Scans/receipt 1.pdf'] }, token: TOKEN }
    )
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('nothing was moved')
    expect(text(result)).toContain('Its folders: 2024/, 2025/.')
    expect(files.calls.some((c) => c.startsWith('move'))).toBe(false)
    expect(files.contents('Scans/receipt 1.pdf')).toBe('pdf-1')
  })

  test('a name already in the folder refuses only that item and never replaces it', async () => {
    const files = tree()
    const result = await moveFiles(
      { files },
      { args: { folder: '/Taxes/2024', paths: ['/Scans/receipt 1.pdf', '/Scans/receipt 2.pdf'] }, token: TOKEN }
    )
    expect(result.isError).toBeUndefined()
    expect(text(result)).toBe(
      [
        'Moved 1 item(s) to /Taxes/2024/: /Scans/receipt 1.pdf.',
        'Not moved (1): /Scans/receipt 2.pdf (/Taxes/2024/receipt 2.pdf already exists and is never replaced).',
      ].join('\n')
    )
    expect(files.contents('Taxes/2024/receipt 2.pdf')).toBe('older')
    expect(files.contents('Scans/receipt 2.pdf')).toBe('pdf-22')
  })

  test('the server refusing a taken name (Overwrite: F) is reported the same way', async () => {
    const base = tree()
    const files: FilesClient = {
      ...base,
      // A listing that misses the clash: the MOVE's 412 is the backstop.
      list: async (a, s) => ({ ...(await base.list(a, s)), children: [] }),
    }
    const result = await moveFiles(
      { files },
      { args: { folder: '/Taxes/2024', paths: ['/Scans/receipt 2.pdf'] }, token: TOKEN }
    )
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('/Taxes/2024/receipt 2.pdf already exists and is never replaced')
    expect(base.contents('Taxes/2024/receipt 2.pdf')).toBe('older')
  })

  test('an item already in the folder is a no-op, so a repeat call is safe; a missing one is named', async () => {
    const files = tree()
    const args = { folder: '/Taxes/2025', paths: ['/Scans/receipt 1.pdf'] }
    await moveFiles({ files }, { args, token: TOKEN })
    const again = await moveFiles(
      { files },
      { args: { ...args, paths: ['/Taxes/2025/receipt 1.pdf', '/Scans/nope.pdf'] }, token: TOKEN }
    )
    expect(again.isError).toBeUndefined()
    expect(text(again)).toContain('Already there, nothing to do (1): /Taxes/2025/receipt 1.pdf.')
    expect(text(again)).toContain('Not moved (1): /Scans/nope.pdf (not found')
  })

  test('a folder moves with everything in it, but never into itself', async () => {
    const files = tree()
    const into = await moveFiles(
      { files },
      { args: { folder: '/Old projects/Alpha', paths: ['/Old projects'] }, token: TOKEN }
    )
    expect(into.isError).toBe(true)
    expect(text(into)).toContain('a folder cannot be moved into itself')
    const moved = await moveFiles({ files }, { args: { folder: '/Taxes', paths: ['/Old projects'] }, token: TOKEN })
    expect(text(moved)).toBe('Moved 1 item(s) to /Taxes/: /Old projects/.')
    expect(files.contents('Taxes/Old projects/Alpha/Drafts/v1.md')).toBe('draft one')
  })

  test('two items with one name: the first moves, the second is refused; an item inside a folder given goes with it', async () => {
    const files = tree()
    const same = await moveFiles(
      { files },
      { args: { folder: '/Taxes/2025', paths: ['/Scans/receipt 2.pdf', '/Taxes/2024/receipt 2.pdf'] }, token: TOKEN }
    )
    expect(text(same)).toContain('Moved 1 item(s) to /Taxes/2025/: /Scans/receipt 2.pdf.')
    expect(text(same)).toContain('Not moved (1): /Taxes/2024/receipt 2.pdf (/Taxes/2025/receipt 2.pdf already exists')
    expect(files.contents('Taxes/2024/receipt 2.pdf')).toBe('older')
    const nested = await moveFiles(
      { files },
      { args: { folder: '/Taxes', paths: ['/Old projects', '/Old projects/budget.csv'] }, token: TOKEN }
    )
    expect(text(nested)).toBe('Moved 1 item(s) to /Taxes/: /Old projects/.')
  })

  test('the top of the files cannot be moved', async () => {
    const result = await moveFiles({ files: tree() }, { args: { folder: '/Taxes', paths: ['/'] }, token: TOKEN })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('Not moved (1): / (')
  })
})

describe('copy_files', () => {
  test('copies into a folder and keeps the originals', async () => {
    const files = tree()
    const result = await copyFiles(
      { files },
      { args: { folder: '/Taxes/2025', paths: ['/Scans/receipt 1.pdf', '/Old projects/Alpha'] }, token: TOKEN }
    )
    expect(text(result)).toBe('Copied 2 item(s) to /Taxes/2025/: /Scans/receipt 1.pdf, /Old projects/Alpha/.')
    expect(files.contents('Scans/receipt 1.pdf')).toBe('pdf-1')
    expect(files.contents('Taxes/2025/receipt 1.pdf')).toBe('pdf-1')
    expect(files.contents('Taxes/2025/Alpha/Drafts/v1.md')).toBe('draft one')
  })

  test('an earlier copy or the original itself is refused, nothing replaced', async () => {
    const files = tree()
    const result = await copyFiles({ files }, { args: { folder: '/Scans', paths: ['/Scans/photo.jpg'] }, token: TOKEN })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('Not copied (1): /Scans/photo.jpg (that is the original itself')
  })

  test('a missing target folder copies nothing', async () => {
    const files = tree()
    const result = await copyFiles({ files }, { args: { folder: '/Shared', paths: ['/Notes.txt'] }, token: TOKEN })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('nothing was copied')
    expect(files.calls.some((c) => c.startsWith('copy'))).toBe(false)
  })
})

describe('rename_file', () => {
  test('renames in the same folder', async () => {
    const files = tree()
    const result = await renameFile(
      { files },
      { args: { name: '2025-01 receipt.pdf', path: 'scans/receipt 1.pdf' }, token: TOKEN }
    )
    expect(text(result)).toBe('Renamed /Scans/receipt 1.pdf to /Scans/2025-01 receipt.pdf.')
    expect(files.contents('Scans/2025-01 receipt.pdf')).toBe('pdf-1')
  })

  test('never replaces an item that already has the new name', async () => {
    const files = tree()
    const result = await renameFile(
      { files },
      { args: { name: 'receipt 2.pdf', path: '/Scans/receipt 1.pdf' }, token: TOKEN }
    )
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('/Scans/receipt 2.pdf already exists. Nothing was renamed')
    expect(files.contents('Scans/receipt 2.pdf')).toBe('pdf-22')
    expect(files.contents('Scans/receipt 1.pdf')).toBe('pdf-1')
  })

  test('takes a name only: a path in the name is refused', async () => {
    const result = await renameFile(
      { files: tree() },
      { args: { name: 'Taxes/x.pdf', path: '/Scans/receipt 1.pdf' }, token: TOKEN }
    )
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('move_files')
  })

  test('a case-only rename goes through; the same name changes nothing', async () => {
    const files = tree()
    expect(
      text(await renameFile({ files }, { args: { name: 'Photo.jpg', path: '/Scans/photo.jpg' }, token: TOKEN }))
    ).toBe('Renamed /Scans/photo.jpg to /Scans/Photo.jpg.')
    expect(
      text(await renameFile({ files }, { args: { name: 'Photo.jpg', path: '/Scans/Photo.jpg' }, token: TOKEN }))
    ).toBe('/Scans/Photo.jpg already has that name. Nothing changed.')
  })
})

describe('delete_files', () => {
  const setup = () => {
    const files = tree()
    const deps = { codes: createDeleteCodeStore<DeleteBinding>(), files }
    const call = (args: DeleteFilesArgs, principal = ADA) => deleteFiles(deps, { args, principal, token: TOKEN })
    return { call, files }
  }
  const codeOf = (r: { content: { text: string }[] }): string => CODE_RE.exec(text(r))?.[1] ?? ''

  test('a call without a code deletes nothing and previews counts, size, permanence and a code', async () => {
    const { call, files } = setup()
    const result = await call({ paths: ['/old projects', '/Notes.txt', '/Missing.txt'] })
    expect(result.isError).toBeUndefined()
    const out = text(result)
    expect(out).toContain('Nothing was deleted yet.')
    expect(out).toContain('no trash')
    expect(out).toContain('- /Old projects/ · folder with 3 file(s), 2 folder(s), 23 B')
    expect(out).toContain('- /Notes.txt · file · 15 B')
    expect(out).toContain('Total: 4 file(s), 3 folder(s), 38 B.')
    expect(out).toContain('/Missing.txt (not found')
    expect(codeOf(result)).not.toBe('')
    expect(files.calls.some((c) => c.startsWith('delete'))).toBe(false)
  })

  test('only a call with the code deletes, once', async () => {
    const { call, files } = setup()
    const paths = ['/Old projects', '/Notes.txt']
    const code = codeOf(await call({ paths }))
    const result = await call({ confirmation: code, paths })
    expect(text(result)).toBe('Deleted 2 item(s) for good (4 file(s), 3 folder(s), 38 B): /Old projects/, /Notes.txt.')
    expect(files.contents('Old projects/budget.csv')).toBeUndefined()
    expect(files.contents('Notes.txt')).toBeUndefined()
    expect(files.calls).toContain('delete /Notes.txt if-match "Notes.txt#0"')
    const again = await call({ confirmation: code, paths: ['/Scans'] })
    expect(again.isError).toBe(true)
    expect(text(again)).toContain('unknown, used or expired, so nothing was deleted')
    expect(files.contents('Scans/photo.jpg')).toBe('jpg')
  })

  test('a change inside a folder since the preview deletes nothing and returns a fresh preview', async () => {
    const { call, files } = setup()
    const paths = ['/Old projects']
    const code = codeOf(await call({ paths }))
    await files.write('', ['Old projects', 'Alpha', 'Drafts', 'v2.md'], new TextEncoder().encode('new'), {
      condition: { create: true },
      contentType: 'text/markdown',
    })
    const result = await call({ confirmation: code, paths })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('changed since the preview, so nothing was deleted')
    expect(text(result)).toContain('4 file(s)')
    expect(codeOf(result)).not.toBe(code)
    expect(files.contents('Old projects/Alpha/Drafts/v2.md')).toBe('new')
  })

  test('a folder that changes after the check stops the batch there; what went before stays deleted', async () => {
    const base = tree()
    let first = true
    const files: FilesClient = {
      ...base,
      remove: async (a, segments, opts) => {
        const outcome = await base.remove(a, segments, opts)
        if (first) {
          first = false
          // Someone adds a file to the next folder while the first is deleted.
          await base.write(a, ['Scans', 'new.pdf'], new TextEncoder().encode('n'), {
            condition: { create: true },
            contentType: 'application/pdf',
          })
        }
        return outcome
      },
    }
    const deps = { codes: createDeleteCodeStore<DeleteBinding>(), files }
    const paths = ['/Notes.txt', '/Scans']
    const code = codeOf(await deleteFiles(deps, { args: { paths }, principal: ADA, token: TOKEN }))
    const result = await deleteFiles(deps, { args: { confirmation: code, paths }, principal: ADA, token: TOKEN })
    expect(text(result)).toContain('Deleted 1 item(s) for good')
    expect(text(result)).toContain('Stopped at /Scans/: it changed after the confirmation was checked')
    expect(base.contents('Notes.txt')).toBeUndefined()
    expect(base.contents('Scans/new.pdf')).toBe('n')
  })

  test('a file whose contents changed since the preview is not deleted', async () => {
    const { call, files } = setup()
    const paths = ['/Notes.txt']
    const code = codeOf(await call({ paths }))
    await files.write('', ['Notes.txt'], new TextEncoder().encode('edited'), {
      condition: { ifMatch: '"Notes.txt#0"' },
      contentType: 'text/plain',
    })
    const result = await call({ confirmation: code, paths })
    expect(result.isError).toBe(true)
    expect(files.contents('Notes.txt')).toBe('edited')
  })

  test('a file that changes after the check stops the batch there (If-Match)', async () => {
    const base = tree()
    let first = true
    const files: FilesClient = {
      ...base,
      remove: async (a, segments, opts) => {
        const outcome = await base.remove(a, segments, opts)
        if (first) {
          first = false
          await base.write(a, ['Notes.txt'], new TextEncoder().encode('edited'), {
            condition: { ifMatch: '"Notes.txt#0"' },
            contentType: 'text/plain',
          })
        }
        return outcome
      },
    }
    const deps = { codes: createDeleteCodeStore<DeleteBinding>(), files }
    const paths = ['/Scans', '/Notes.txt']
    const code = codeOf(await deleteFiles(deps, { args: { paths }, principal: ADA, token: TOKEN }))
    const result = await deleteFiles(deps, { args: { confirmation: code, paths }, principal: ADA, token: TOKEN })
    expect(text(result)).toContain('Deleted 1 item(s) for good')
    expect(text(result)).toContain('Stopped at /Notes.txt')
    expect(base.contents('Notes.txt')).toBe('edited')
  })

  test('a code for other paths, or another user, deletes nothing', async () => {
    const { call, files } = setup()
    const code = codeOf(await call({ paths: ['/Notes.txt'] }))
    const other = await call({ confirmation: code, paths: ['/Scans'] })
    expect(other.isError).toBe(true)
    expect(files.contents('Scans/photo.jpg')).toBe('jpg')
    const code2 = codeOf(await call({ paths: ['/Notes.txt'] }))
    const eve = await call({ confirmation: code2, paths: ['/Notes.txt'] }, 'eve@example.com')
    expect(eve.isError).toBe(true)
    expect(files.contents('Notes.txt')).toBe('top-level notes')
    // Eve's try left Ada's code as it was.
    expect(text(await call({ confirmation: code2, paths: ['/Notes.txt'] }))).toContain('Deleted 1 item(s)')
  })

  test('a path that appears after the preview is not covered by its code', async () => {
    const { call, files } = setup()
    const paths = ['/Notes.txt', '/Later.txt']
    const code = codeOf(await call({ paths }))
    await files.write('', ['Later.txt'], new TextEncoder().encode('x'), {
      condition: { create: true },
      contentType: 'text/plain',
    })
    const result = await call({ confirmation: code, paths })
    expect(result.isError).toBe(true)
    expect(files.contents('Later.txt')).toBe('x')
    expect(files.contents('Notes.txt')).toBe('top-level notes')
  })

  test('an item inside another one asked for goes with it; nothing found is an error with no code', async () => {
    const { call } = setup()
    const result = await call({ paths: ['/Old projects', '/Old projects/budget.csv'] })
    expect(text(result)).not.toContain('- /Old projects/budget.csv')
    const none = await call({ paths: ['/nope', '/'] })
    expect(none.isError).toBe(true)
    expect(text(none)).toContain('Nothing to delete')
    expect(codeOf(none)).toBe('')
  })

  test('a tree too large to preview is refused, naming list_files', async () => {
    const big: Record<string, { bytes: string }> = {}
    for (let i = 0; i <= MAX_WALKED_ENTRIES; i += 1) {
      big[`Big/f${i}.txt`] = { bytes: '' }
    }
    const deps = { codes: createDeleteCodeStore<DeleteBinding>(), files: fakeFiles(big) }
    const result = await deleteFiles(deps, { args: { paths: ['/Big'] }, principal: ADA, token: TOKEN })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('Nothing was deleted. List it with list_files')
  })
})
