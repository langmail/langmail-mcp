// save_attachments against an in-memory file tree and a fake mailbox.

import { describe, expect, test } from 'bun:test'

import { type FilesClient } from '../files/webdav.ts'
import { numberedName, storedName } from '../files/write.ts'
import { type BlobReadParams, type EmailDetailRecord, JmapError } from '../jmap/index.ts'
import { fakeFiles } from '../test-support/fake-files.ts'
import { type SaveAttachmentsArgs, type SaveAttachmentsDeps, saveAttachments } from './save-attachments.ts'

const TOKEN = 'tok'

const BLOBS: Record<string, string> = {
  Glogo: 'logo-bytes',
  Gr1: 'receipt-one',
  Gr2: 'invoice-shop',
  Gr3: 'invoice-hotel',
}

const EMAILS: EmailDetailRecord[] = [
  {
    attachments: [
      { blobId: 'Gr1', name: 'receipt.pdf', size: 11, type: 'application/pdf' },
      { blobId: 'Glogo', cid: 'logo', disposition: 'inline', name: 'logo.png', size: 10, type: 'image/png' },
    ],
    id: 'M1',
  },
  { attachments: [{ blobId: 'Gr2', name: 'invoice.pdf', size: 12, type: 'application/pdf' }], id: 'M2' },
  { attachments: [{ blobId: 'Gr3', name: 'invoice.pdf', size: 13, type: 'application/pdf' }], id: 'M3' },
  { attachments: [], id: 'M4' },
  { attachments: [{ blobId: 'Ghuge', name: 'video.mp4', size: 30 * 1024 * 1024, type: 'video/mp4' }], id: 'M5' },
] as EmailDetailRecord[]

const deps = (files: FilesClient, reads: BlobReadParams[] = []): SaveAttachmentsDeps => ({
  blobRead: (p) => {
    reads.push(p)
    return Promise.resolve({ bytes: new TextEncoder().encode(BLOBS[p.blobId] ?? ''), more: false })
  },
  emailGetDetail: (p) => Promise.resolve(EMAILS.filter((e) => p.ids.includes(e.id))),
  files,
  resolveAccountId: () => Promise.resolve('acct'),
})

const tree = () => fakeFiles({ 'Taxes/2025': null, 'Taxes/2024/invoice.pdf': { bytes: 'old' } })

const run = (files: FilesClient, args: SaveAttachmentsArgs, reads?: BlobReadParams[]) =>
  saveAttachments(deps(files, reads), { args, token: TOKEN })

const text = (r: { content: { text: string }[] }): string => r.content[0]?.text ?? ''

describe('save_attachments', () => {
  test('saves the attachments of several emails in one call, keeping both files with one name', async () => {
    const files = tree()
    const result = await run(files, {
      emails: [{ emailId: 'M1' }, { emailId: 'M2' }, { emailId: 'M3' }],
      folder: 'taxes/2025',
    })
    expect(result.isError).toBeUndefined()
    expect(text(result)).toBe(
      'Saved 3 attachment(s) to /Taxes/2025/: /Taxes/2025/receipt.pdf, /Taxes/2025/invoice.pdf, /Taxes/2025/invoice (2).pdf (invoice.pdf was taken).'
    )
    expect(files.contents('Taxes/2025/invoice.pdf')).toBe('invoice-shop')
    expect(files.contents('Taxes/2025/invoice (2).pdf')).toBe('invoice-hotel')
    // An inline logo is not an attachment the user means.
    expect(files.contents('Taxes/2025/logo.png')).toBeUndefined()
  })

  test('never replaces a file already in the folder', async () => {
    const files = tree()
    const result = await run(files, { emails: [{ emailId: 'M2' }], folder: '/Taxes/2024' })
    expect(text(result)).toBe(
      'Saved 1 attachment(s) to /Taxes/2024/: /Taxes/2024/invoice (2).pdf (invoice.pdf was taken).'
    )
    expect(files.contents('Taxes/2024/invoice.pdf')).toBe('old')
  })

  test('a name the server refuses as taken, missed by the listing, moves on to the next number', async () => {
    const base = tree()
    const files: FilesClient = {
      ...base,
      list: (a, s) => base.list(a, s).then((l) => ({ ...l, children: [] })),
    }
    const result = await run(files, { emails: [{ emailId: 'M2' }], folder: '/Taxes/2024' })
    expect(text(result)).toContain('/Taxes/2024/invoice (2).pdf')
    expect(base.contents('Taxes/2024/invoice.pdf')).toBe('old')
  })

  test('saves only the attachments named by blobId, an inline one included', async () => {
    const files = tree()
    const result = await run(files, { emails: [{ blobIds: ['Glogo'], emailId: 'M1' }], folder: '/Taxes/2025' })
    expect(text(result)).toBe('Saved 1 attachment(s) to /Taxes/2025/: /Taxes/2025/logo.png.')
    expect(files.contents('Taxes/2025/receipt.pdf')).toBeUndefined()
  })

  test('the same email given twice saves its files once', async () => {
    const files = tree()
    const reads: BlobReadParams[] = []
    await run(files, { emails: [{ emailId: 'M2' }, { emailId: 'M2' }], folder: '/Taxes/2025' }, reads)
    expect(reads).toHaveLength(1)
  })

  test('refuses an unknown email, an unknown blobId, an email without attachments and an oversized file, saving the rest', async () => {
    const files = tree()
    const result = await run(files, {
      emails: [
        { emailId: 'M2' },
        { emailId: 'Mgone' },
        { blobIds: ['Gnope'], emailId: 'M1' },
        { emailId: 'M4' },
        { emailId: 'M5' },
      ],
      folder: '/Taxes/2025',
    })
    expect(result.isError).toBeUndefined()
    expect(text(result)).toBe(
      [
        'Saved 1 attachment(s) to /Taxes/2025/: /Taxes/2025/invoice.pdf.',
        'Not saved (4): email Mgone (not found; look it up with search_emails); blobId Gnope (email M1 has no attachment with that blobId; get_email lists its attachments); email M4 (it has no attachments); video.mp4 (30.0 MB, over the 25 MB a file can be).',
      ].join('\n')
    )
  })

  test('a missing folder saves nothing, reads no attachment and lists the folders there', async () => {
    const files = tree()
    const reads: BlobReadParams[] = []
    const result = await run(files, { emails: [{ emailId: 'M1' }], folder: '/Taxes/2026' }, reads)
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('nothing was saved')
    expect(text(result)).toContain('Its folders: 2024/, 2025/.')
    expect(reads).toEqual([])
  })

  test('refuses up front when the attachments do not fit in the storage', async () => {
    const files = fakeFiles({ 'Taxes/2025': null }, {}, 20)
    const reads: BlobReadParams[] = []
    const result = await run(files, { emails: [{ emailId: 'M2' }, { emailId: 'M3' }], folder: '/Taxes/2025' }, reads)
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('too full')
    expect(reads).toEqual([])
  })
})

describe('the names attachments are stored under', () => {
  test('a name with a slash or control character becomes one name', () => {
    expect(storedName('2025/03 receipt.pdf')).toBe('2025_03 receipt.pdf')
    expect(storedName(' a\u0007b.pdf ')).toBe('a_b.pdf')
  })

  test('an unnamed attachment gets the extension of its type', () => {
    expect(storedName(null, 'application/pdf')).toBe('attachment.pdf')
    expect(storedName('', 'application/x-unknown')).toBe('attachment')
  })

  test('a long name is cut keeping its extension', () => {
    const name = storedName(`${'a'.repeat(300)}.pdf`)
    expect(name).toHaveLength(255)
    expect(name.endsWith('.pdf')).toBe(true)
  })

  test('the number goes before the extension', () => {
    expect(numberedName('invoice.pdf', 1)).toBe('invoice.pdf')
    expect(numberedName('invoice.pdf', 2)).toBe('invoice (2).pdf')
    expect(numberedName('README', 3)).toBe('README (3)')
    expect(numberedName('.env', 2)).toBe('.env (2)')
  })
})

describe('save_attachments when the mailbox fails', () => {
  test('an attachment that cannot be read is refused alone, and the result still names what was saved', async () => {
    const files = tree()
    const base = deps(files)
    const result = await saveAttachments(
      {
        ...base,
        blobRead: (p) => (p.blobId === 'Gr2' ? Promise.reject(new JmapError(404, 'gone')) : base.blobRead(p)),
      },
      { args: { emails: [{ emailId: 'M1' }, { emailId: 'M2' }], folder: '/Taxes/2025' }, token: TOKEN }
    )
    expect(result.isError).toBeUndefined()
    expect(text(result)).toBe(
      [
        'Saved 1 attachment(s) to /Taxes/2025/: /Taxes/2025/receipt.pdf.',
        'Not saved (1): invoice.pdf (could not be read from the mailbox (HTTP 404); try this one again).',
      ].join('\n')
    )
  })

  test('an email list the mail server refuses saves nothing and says to try again', async () => {
    const result = await saveAttachments(
      { ...deps(tree()), emailGetDetail: () => Promise.reject(new JmapError(503, 'down')) },
      { args: { emails: [{ emailId: 'M1' }], folder: '/Taxes/2025' }, token: TOKEN }
    )
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('HTTP 503. Nothing was saved')
  })

  test('an email with only inline images says how to save one', async () => {
    const files = fakeFiles({ Logos: null })
    const result = await saveAttachments(
      {
        ...deps(files),
        emailGetDetail: () =>
          Promise.resolve([{ ...EMAILS[0], attachments: EMAILS[0]?.attachments?.slice(1) }] as EmailDetailRecord[]),
      },
      { args: { emails: [{ emailId: 'M1' }], folder: '/Logos' }, token: TOKEN }
    )
    expect(text(result)).toContain('it has only inline images; name one by blobId to save it')
  })
})

test('a hidden right-to-left override in a sender\'s name becomes "_"', () => {
  expect(storedName('invoice‮fdp.exe')).toBe('invoice_fdp.exe')
})
