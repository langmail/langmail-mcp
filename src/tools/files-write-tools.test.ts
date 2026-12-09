// save_file, upload_files, create_folder and replace_file against an
// in-memory file tree.

import { describe, expect, test } from 'bun:test'

import { type FileUploadTicketInput } from '../attachments/upload-tickets.ts'
import { MAX_FILE_BYTES } from '../files/webdav.ts'
import { nameProblem } from '../files/write.ts'
import { fakeFiles, ROOT_URL } from '../test-support/fake-files.ts'
import { createFolder } from './create-folder.ts'
import { replaceFile } from './replace-file.ts'
import { saveFile } from './save-file.ts'
import { uploadFiles } from './upload-files.ts'

const TOKEN = 'tok'
const PUBLIC_URL = 'https://mcp.example.com'

const tree = (quota?: number) =>
  fakeFiles(
    {
      'Notes.txt': { bytes: 'top-level notes' },
      'Projects/Alpha/notes.md': { bytes: '# Old', contentType: 'text/markdown' },
      'Projects/Beta': null,
      Scans: null,
    },
    {},
    quota
  )

const text = (r: { content: { text: string }[] }): string => r.content[0]?.text ?? ''

const minter = () => {
  const minted: FileUploadTicketInput[] = []
  return {
    mintUploadTicket: (input: FileUploadTicketInput) => {
      minted.push(input)
      return { expiresAt: 0, token: `t${minted.length}` }
    },
    minted,
  }
}

describe('nameProblem', () => {
  test('refuses what is not one plain name, and never tidies it into one', () => {
    for (const name of ['', ' ', '.', '..', 'a/b', 'a\\b', '../x', 'x\u0000y', 'tab\tname', ' lead', 'x'.repeat(256)]) {
      expect(nameProblem(name)).toBeDefined()
    }
    for (const name of ['notes.md', 'Lease 2024.pdf', '.hidden', 'Übersicht – März.xlsx']) {
      expect(nameProblem(name)).toBeUndefined()
    }
  })
})

describe('save_file', () => {
  test('saves text as a new file in a folder found whatever its case, typed by extension', async () => {
    const files = tree()
    const result = await saveFile(
      { files },
      { args: { folder: 'projects/beta', name: 'plan.md', text: '# Plan' }, token: TOKEN }
    )
    expect(text(result)).toBe('Saved /Projects/Beta/plan.md (6 B, text/markdown).')
    expect(files.contents('Projects/Beta/plan.md')).toBe('# Plan')
    expect(files.calls).toContain('write /Projects/Beta/plan.md create')
  })

  test('saves at the top when no folder is given', async () => {
    const files = tree()
    await saveFile({ files }, { args: { name: 'todo.txt', text: 'x' }, token: TOKEN })
    expect(files.contents('todo.txt')).toBe('x')
  })

  test('never replaces a file: a taken name is refused and names replace_file', async () => {
    const files = tree()
    const result = await saveFile(
      { files },
      { args: { folder: '/Projects/Alpha', name: 'notes.md', text: '# New' }, token: TOKEN }
    )
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('/Projects/Alpha/notes.md already exists. Nothing was saved.')
    expect(text(result)).toContain('replace_file')
    expect(files.contents('Projects/Alpha/notes.md')).toBe('# Old')
  })

  test('a missing folder lists the nearest one and names create_folder', async () => {
    const result = await saveFile(
      { files: tree() },
      { args: { folder: '/Projects/Gamma', name: 'a.md', text: 'x' }, token: TOKEN }
    )
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('Nothing named "Gamma" is in /Projects. Its folders: Alpha/, Beta/.')
    expect(text(result)).toContain('create_folder')
  })

  test('a name with a slash or "..", or a folder that is a file, is refused before any write', async () => {
    for (const args of [
      { folder: '/Scans', name: '../escape.md', text: 'x' },
      { folder: '/Scans', name: 'a/b.md', text: 'x' },
      { folder: '/Notes.txt', name: 'a.md', text: 'x' },
    ]) {
      const files = tree()
      const result = await saveFile({ files }, { args, token: TOKEN })
      expect(result.isError).toBe(true)
      expect(files.calls.some((c) => c.startsWith('write'))).toBe(false)
    }
  })

  test('text over the limit is refused', async () => {
    const files = tree()
    const result = await saveFile(
      { files },
      { args: { name: 'big.txt', text: 'x'.repeat(MAX_FILE_BYTES + 1) }, token: TOKEN }
    )
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('over the 25 MB a file can be')
    expect(files.calls).toEqual([])
  })

  test('full storage says so and leaves nothing', async () => {
    const files = tree(3)
    const result = await saveFile({ files }, { args: { folder: 'Scans', name: 'a.txt', text: 'four' }, token: TOKEN })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('file storage is full')
    expect(files.contents('Scans/a.txt')).toBeUndefined()
  })
})

describe('upload_files', () => {
  test('mints one create-only URL per file, bound to its path under the file root', async () => {
    const { mintUploadTicket, minted } = minter()
    const result = await uploadFiles(
      { files: tree(), mintUploadTicket, publicUrl: PUBLIC_URL },
      {
        args: { files: [{ name: 'scan.pdf', sizeBytes: 20_000_000 }, { name: 'b.png' }], folder: 'scans' },
        token: TOKEN,
      }
    )
    expect(text(result)).toContain('Upload URLs for 2 of 2 file(s)')
    expect(text(result)).toContain(`curl -sS -T '<path to scan.pdf>' '${PUBLIC_URL}/attachments/uploads/t1'`)
    expect(minted).toEqual([
      {
        authorization: `Bearer ${TOKEN}`,
        condition: { create: true },
        fileUrl: `${ROOT_URL}Scans/scan.pdf`,
        path: '/Scans/scan.pdf',
        type: 'application/pdf',
      },
      {
        authorization: `Bearer ${TOKEN}`,
        condition: { create: true },
        fileUrl: `${ROOT_URL}Scans/b.png`,
        path: '/Scans/b.png',
        type: 'image/png',
      },
    ])
  })

  test('a taken name, a bad name, a duplicate and an oversized file are each named and skipped', async () => {
    const { mintUploadTicket, minted } = minter()
    const result = await uploadFiles(
      { files: tree(), mintUploadTicket, publicUrl: PUBLIC_URL },
      {
        args: {
          files: [
            { name: 'notes.md' },
            { name: 'a/b.pdf' },
            { name: 'new.pdf' },
            { name: 'new.pdf' },
            { name: 'huge.pdf', sizeBytes: MAX_FILE_BYTES + 1 },
          ],
          folder: '/Projects/Alpha',
        },
        token: TOKEN,
      }
    )
    expect(result.isError).toBeFalsy()
    expect(minted.map((m) => m.path)).toEqual(['/Projects/Alpha/new.pdf'])
    expect(text(result)).toContain('Not issued (4):')
    expect(text(result)).toContain('/Projects/Alpha/notes.md already exists')
    expect(text(result)).toContain('/Projects/Alpha/huge.pdf (25.0 MB) is over the 25 MB')
    expect(text(result)).toContain('a/b.pdf: "a/b.pdf" holds a slash')
    expect(text(result).match(/\/Projects\/Alpha\/new\.pdf already exists/gu)).toHaveLength(1)
  })

  test('nothing fitting is an error with no URL', async () => {
    const { mintUploadTicket, minted } = minter()
    const result = await uploadFiles(
      { files: tree(), mintUploadTicket, publicUrl: PUBLIC_URL },
      { args: { files: [{ name: 'notes.md' }], folder: '/Projects/Alpha' }, token: TOKEN }
    )
    expect(result.isError).toBe(true)
    expect(minted).toEqual([])
  })

  test('files that together do not fit in the free storage get no URL', async () => {
    const { mintUploadTicket, minted } = minter()
    const result = await uploadFiles(
      { files: tree(1000), mintUploadTicket, publicUrl: PUBLIC_URL },
      {
        args: {
          files: [
            { name: 'a.pdf', sizeBytes: 600 },
            { name: 'b.pdf', sizeBytes: 600 },
          ],
          folder: 'Scans',
        },
        token: TOKEN,
      }
    )
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('too full')
    expect(minted).toEqual([])
  })

  test('a missing folder names create_folder', async () => {
    const { mintUploadTicket } = minter()
    const result = await uploadFiles(
      { files: tree(), mintUploadTicket, publicUrl: PUBLIC_URL },
      { args: { files: [{ name: 'a.pdf' }], folder: 'Receipts' }, token: TOKEN }
    )
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('create_folder')
  })
})

describe('create_folder', () => {
  test('makes every missing folder on the path and names the new ones', async () => {
    const files = tree()
    const result = await createFolder({ files }, { args: { path: '/projects/Gamma/2026' }, token: TOKEN })
    expect(text(result)).toBe('Created /Projects/Gamma/2026/. New folder(s): /Projects/Gamma/, /Projects/Gamma/2026/.')
    // Below the first new folder nothing is listed.
    expect(files.calls).toEqual(['list /', 'list /Projects', 'mkcol /Projects/Gamma', 'mkcol /Projects/Gamma/2026'])
  })

  test('a folder that exists changes nothing', async () => {
    const files = tree()
    const result = await createFolder({ files }, { args: { path: 'PROJECTS/alpha' }, token: TOKEN })
    expect(text(result)).toBe('/Projects/Alpha/ already exists. Nothing changed.')
    expect(files.calls.some((c) => c.startsWith('mkcol'))).toBe(false)
  })

  test('a file in the way, the top, and ".." are refused', async () => {
    const files = tree()
    expect(text(await createFolder({ files }, { args: { path: '/Notes.txt/sub' }, token: TOKEN }))).toContain(
      '/Notes.txt is a file'
    )
    expect((await createFolder({ files }, { args: { path: '/' }, token: TOKEN })).isError).toBe(true)
    expect((await createFolder({ files }, { args: { path: '/a/../b' }, token: TOKEN })).isError).toBe(true)
    expect(files.calls.some((c) => c.startsWith('mkcol'))).toBe(false)
  })

  test('names that differ only in case are refused as ambiguous', async () => {
    const files = fakeFiles({ PROJECTS: null, Projects: null })
    const result = await createFolder({ files }, { args: { path: 'projects/x' }, token: TOKEN })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('differ only in case')
  })

  test('one new folder is named once', async () => {
    const result = await createFolder({ files: tree() }, { args: { path: '/Receipts' }, token: TOKEN })
    expect(text(result)).toBe('Created /Receipts/.')
  })

  test('a folder made meanwhile by someone else counts as existing; a file does not', async () => {
    const files = tree()
    files.mkcol = () => Promise.resolve(false)
    files.entry = (_a, segments) =>
      Promise.resolve({ folder: true, name: segments.at(-1) ?? '', segments: [...segments] })
    expect(text(await createFolder({ files }, { args: { path: '/Receipts' }, token: TOKEN }))).toBe(
      '/Receipts/ already exists. Nothing changed.'
    )
    files.entry = (_a, segments) =>
      Promise.resolve({ folder: false, name: segments.at(-1) ?? '', segments: [...segments] })
    const file = await createFolder({ files }, { args: { path: '/Receipts' }, token: TOKEN })
    expect(file.isError).toBe(true)
    expect(text(file)).toContain('/Receipts is a file')
  })
})

describe('replace_file', () => {
  test('replaces text over the version it read', async () => {
    const files = tree()
    const result = await replaceFile(
      { files, ...minter(), publicUrl: PUBLIC_URL },
      { args: { path: 'projects/alpha/NOTES.md', text: '# New' }, token: TOKEN }
    )
    expect(text(result)).toBe('Replaced /Projects/Alpha/notes.md (5 B, text/markdown). The previous contents are gone.')
    expect(files.calls).toContain('write /Projects/Alpha/notes.md if-match "Projects/Alpha/notes.md#0"')
    expect(files.contents('Projects/Alpha/notes.md')).toBe('# New')
  })

  test('a file changed since it was read is refused, not overwritten', async () => {
    const files = tree()
    const { write } = files
    files.write = async (a, s, b, opts) => {
      // Someone else saves first.
      await write(a, s, new TextEncoder().encode('# Theirs'), opts)
      return write(a, s, b, opts)
    }
    const result = await replaceFile(
      { files, ...minter(), publicUrl: PUBLIC_URL },
      { args: { path: '/Projects/Alpha/notes.md', text: '# Mine' }, token: TOKEN }
    )
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('changed or was removed since it was read. Nothing was replaced.')
    expect(text(result)).toContain('Tell the user')
    expect(files.contents('Projects/Alpha/notes.md')).toBe('# Theirs')
  })

  test('localFile mints an upload URL bound to the version it read', async () => {
    const { mintUploadTicket, minted } = minter()
    const result = await replaceFile(
      { files: tree(), mintUploadTicket, publicUrl: PUBLIC_URL },
      { args: { localFile: { sizeBytes: 10 }, path: '/Projects/Alpha/notes.md' }, token: TOKEN }
    )
    expect(text(result)).toContain(`curl -sS -T '<path to the new file>' '${PUBLIC_URL}/attachments/uploads/t1'`)
    expect(minted).toEqual([
      {
        authorization: `Bearer ${TOKEN}`,
        condition: { ifMatch: '"Projects/Alpha/notes.md#0"' },
        fileUrl: `${ROOT_URL}Projects/Alpha/notes.md`,
        path: '/Projects/Alpha/notes.md',
        type: 'text/markdown',
      },
    ])
  })

  test('a same-size replace fits a full storage; a larger one does not', async () => {
    const same = await replaceFile(
      { files: tree(0), ...minter(), publicUrl: PUBLIC_URL },
      { args: { localFile: { sizeBytes: 5 }, path: '/Projects/Alpha/notes.md' }, token: TOKEN }
    )
    expect(same.isError).toBeFalsy()
    const larger = await replaceFile(
      { files: tree(0), ...minter(), publicUrl: PUBLIC_URL },
      { args: { localFile: { sizeBytes: 50 }, path: '/Projects/Alpha/notes.md' }, token: TOKEN }
    )
    expect(larger.isError).toBe(true)
    expect(text(larger)).toContain('too full')
  })

  test('needs exactly one of text and localFile, and refuses a folder or a miss', async () => {
    const deps = { files: tree(), ...minter(), publicUrl: PUBLIC_URL }
    expect((await replaceFile(deps, { args: { path: '/Notes.txt' }, token: TOKEN })).isError).toBe(true)
    expect(
      (await replaceFile(deps, { args: { localFile: {}, path: '/Notes.txt', text: 'x' }, token: TOKEN })).isError
    ).toBe(true)
    expect(text(await replaceFile(deps, { args: { path: '/Scans', text: 'x' }, token: TOKEN }))).toContain(
      'is a folder'
    )
    expect(text(await replaceFile(deps, { args: { path: '/Nope.txt', text: 'x' }, token: TOKEN }))).toContain(
      'save_file'
    )
  })
})
