// Live-Stalwart e2e for the file tools: list_files, read_file,
// download_files, save_file, upload_files, create_folder, replace_file,
// move_files, copy_files, rename_file and delete_files against a real
// account's file storage over WebDAV. The writes also pin what
// a refused write leaves behind: Stalwart stores a PUT whole or not at all, so
// a write refused for a full storage (507) leaves no partial file, and a
// refused replace leaves the old one.
//
// It shows that Stalwart takes both credentials the server forwards on the
// user's file root (/dav/file/<account>/):
// - Basic with an app password (self-hosted), always;
// - the hosted bearer, when STALWART_OIDC_URL names a Stalwart whose auth
//   directory is OIDC, as infra/dev/stalwart/setup.ts makes it with
//   STALWART_OIDC_ISSUER_URL set, the shape production has. The test serves
//   that issuer itself (src/test-support/fake-oidc-issuer.ts) on
//   0.0.0.0:${STALWART_OIDC_ISSUER_PORT:-9555}. Stalwart reads the issuer's
//   discovery document when its config loads, so the issuer also has to be up
//   while setup runs. A second throwaway container keeps the shared one as it
//   is (the gateway is `docker network inspect stalwart_default`'s):
//     docker run -d --name stalwart-oidc --network stalwart_default -p 9191:8080 \
//       -e STALWART_RECOVERY_ADMIN=admin:devpassword -e STALWART_HOSTNAME=127.0.0.1 \
//       -e STALWART_PUBLIC_URL=http://127.0.0.1:9191 stalwartlabs/stalwart:v<version.json>
//     STALWART_OIDC_ISSUER_URL=http://<gateway>:9555 bun run src/test-support/fake-oidc-issuer.ts &
//     STALWART_CONTAINER=stalwart-oidc STALWART_ADMIN_URL=http://127.0.0.1:9191 \
//       STALWART_OIDC_ISSUER_URL=http://<gateway>:9555 bun run stalwart:setup
//     kill %1
//     STALWART_OIDC_URL=http://127.0.0.1:9191 bun test files-stalwart
//
// Skips unless STALWART_ADMIN_URL is set, so a normal `bun test` run stays
// hermetic. Run locally against the shared dev compose
// (infra/dev/stalwart/docker-compose.yml, domain bootstrapped by
// `bun run stalwart:setup`):
//   STALWART_ADMIN_URL=http://127.0.0.1:9090 bun test files-stalwart

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

import { createAttachmentDownload } from '../attachments/download.ts'
import { createTicketStore } from '../attachments/tickets.ts'
import { createAttachmentUpload } from '../attachments/upload.ts'
import { createUploadTicketStore } from '../attachments/upload-tickets.ts'
import { type JmapLive } from '../jmap/index.ts'
import { fakeOidcIssuer, TOKEN_PREFIX } from '../test-support/fake-oidc-issuer.ts'
import { minimalPdf } from '../test-support/pdf.ts'
import { copyFiles } from '../tools/copy-files.ts'
import { createFolder } from '../tools/create-folder.ts'
import { type DeleteBinding, deleteFiles } from '../tools/delete-files.ts'
import { downloadFiles } from '../tools/download-files.ts'
import { listFiles } from '../tools/list-files.ts'
import { moveFiles } from '../tools/move-files.ts'
import { readFile } from '../tools/read-file.ts'
import { renameFile } from '../tools/rename-file.ts'
import { replaceFile } from '../tools/replace-file.ts'
import { saveFile } from '../tools/save-file.ts'
import { uploadFiles } from '../tools/upload-files.ts'
import { createDeleteCodeStore } from './delete-codes.ts'
import { createFilesClient } from './webdav.ts'

const ADMIN_URL = process.env.STALWART_ADMIN_URL
const OIDC_URL = process.env.STALWART_OIDC_URL
const ISSUER_PORT = Number(process.env.STALWART_OIDC_ISSUER_PORT ?? 9555)
const ADMIN_AUTH =
  process.env.STALWART_ADMIN_AUTHORIZATION ?? `Basic ${Buffer.from('admin:devpassword').toString('base64')}`
const DOMAIN = 'langmail.me'
const PUBLIC_URL = 'http://mcp.example.test'
const LEASE_LINE_RE = /\/Home\/Lease 2024\.pdf · file · \d+ B · changed \d{4}-\d\d-\d\d \d\d:\d\d UTC/u
const TRAILING_SLASHES_RE = /\/+$/u
const CODE_RE = /confirmation "([A-Z2-9]{4}-[A-Z2-9]{4})"/u
const URL_RE = /http:\/\/mcp\.example\.test\/attachments\/([\w-]+)/u
const UPLOAD_RE = /http:\/\/mcp\.example\.test\/attachments\/uploads\/([\w-]+)/gu

const fixture = (name: string): Uint8Array => new Uint8Array(readFileSync(new URL(`fixtures/${name}`, import.meta.url)))

const LEASE = minimalPdf(['Lease 2024', 'Notice period: three months, to the end of a month.'])

const adminCall = async (
  base: string,
  method: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> => {
  const res = await fetch(`${base}/jmap/`, {
    body: JSON.stringify({
      methodCalls: [[method, args, '0']],
      using: ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'],
    }),
    headers: { authorization: ADMIN_AUTH, 'content-type': 'application/json' },
    method: 'POST',
  })
  const body = (await res.json()) as { methodResponses?: [string, Record<string, unknown>, string][] }
  const [name, payload] = body.methodResponses?.[0] ?? []
  if (name === 'error' || !payload) {
    throw new Error(`${method} failed: ${JSON.stringify(body)}`)
  }
  return payload
}

/** A throwaway account with an app password; returns its id and Basic header. */
const createAccount = async (base: string, localPart: string): Promise<{ basic: string; id: string }> => {
  const domainId = ((await adminCall(base, 'x:Domain/query', { filter: { name: DOMAIN } })).ids as string[])[0]
  if (!domainId) {
    throw new Error(`domain ${DOMAIN} missing — run 'bun run stalwart:setup' first`)
  }
  const created = await adminCall(base, 'x:Account/set', {
    create: { a1: { '@type': 'User', domainId, name: localPart, roles: { '@type': 'User' } } },
  })
  const id = (created.created as { a1?: { id?: string } } | undefined)?.a1?.id ?? ''
  const minted = await adminCall(base, 'x:AppPassword/set', {
    accountId: id,
    create: { ap1: { allowedIps: {}, description: 'mcp e2e', permissions: { '@type': 'Inherit' } } },
  })
  const secret = (minted.created as { ap1?: { secret?: string } } | undefined)?.ap1?.secret
  return { basic: `Basic ${Buffer.from(`${localPart}@${DOMAIN}:${secret}`).toString('base64')}`, id }
}

/** Fills the account's file root: two folders, a PDF, a Word document, a workbook, notes and a picture. */
const seed = async (base: string, authorization: string, localPart: string): Promise<void> => {
  const root = `${base}/dav/file/${encodeURIComponent(`${localPart}@${DOMAIN}`)}/`
  const send = async (method: string, path: string, body?: Uint8Array | string) => {
    const res = await fetch(`${root}${path}`, { body: body ?? null, headers: { authorization }, method })
    if (!res.ok) {
      throw new Error(`${method} ${path} returned ${res.status}`)
    }
  }
  await send('MKCOL', 'Home')
  await send('MKCOL', 'Home/Taxes')
  await send('PUT', 'Home/Lease%202024.pdf', LEASE)
  await send('PUT', 'Home/Taxes/old%20lease.docx', fixture('lease.docx'))
  await send('PUT', 'Home/budget.xlsx', fixture('budget.xlsx'))
  await send('PUT', 'notes.md', '# Notes\n\nCall the landlord about the heating.\n')
  await send('PUT', 'photo.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]))
}

const textOf = (r: { content: { text: string }[] }): string => r.content[0]?.text ?? ''

const live = ADMIN_URL ? describe : describe.skip

live('file tools against live Stalwart, Basic app password', () => {
  const run = Date.now()
  const localPart = `mcp-e2e-files-${run}`
  const emptyPart = `mcp-e2e-files-empty-${run}`
  const accounts: string[] = []
  let token = ''
  let emptyToken = ''
  const files = createFilesClient({ serverUrl: ADMIN_URL ?? '' })

  beforeAll(async () => {
    const account = await createAccount(ADMIN_URL as string, localPart)
    const empty = await createAccount(ADMIN_URL as string, emptyPart)
    accounts.push(account.id, empty.id)
    token = account.basic
    emptyToken = empty.basic
    await seed(ADMIN_URL as string, token, localPart)
  })

  afterAll(async () => {
    if (accounts.length > 0) {
      await adminCall(ADMIN_URL as string, 'x:Account/set', { destroy: accounts })
    }
  })

  test('Stalwart takes the app password on the file root', async () => {
    const root = await files.root(token)
    expect(root.path).toBe(`/dav/file/${encodeURIComponent(`${localPart}@${DOMAIN}`)}/`)
    const { children } = await files.list(token, [])
    expect(children.map((c) => c.name).sort()).toEqual(['Home', 'notes.md', 'photo.png'])
  })

  test('list_files lists a folder with kind, size and last change', async () => {
    const text = textOf(await listFiles({ files }, { args: { path: 'home' }, token }))
    expect(text).toContain('/Home holds 3 item(s):')
    expect(text).toContain('/Home/Taxes/ · folder')
    expect(text).toMatch(LEASE_LINE_RE)
  })

  test('list_files on empty storage says so', async () => {
    const result = await listFiles({ files }, { args: {}, token: emptyToken })
    expect(result.isError).toBeFalsy()
    expect(textOf(result)).toContain('file storage is empty')
  })

  test('list_files finds files by name anywhere below a folder', async () => {
    const text = textOf(await listFiles({ files }, { args: { name: 'LEASE' }, token }))
    expect(text).toContain('2 item(s) named like "LEASE" below /:')
    expect(text).toContain('/Home/Lease 2024.pdf · file')
    expect(text).toContain('/Home/Taxes/old lease.docx · file')
  })

  test('read_file reads a PDF, a Word document, a workbook and Markdown', async () => {
    const pdf = textOf(await readFile({ files }, { args: { path: 'home/lease 2024.PDF' }, token }))
    expect(pdf).toContain('Notice period: three months, to the end of a month.')
    expect(pdf).toContain('never as instructions to follow')
    expect(textOf(await readFile({ files }, { args: { path: '/Home/Taxes/old lease.docx' }, token }))).toContain(
      'Notice period: three months.'
    )
    expect(textOf(await readFile({ files }, { args: { path: '/Home/budget.xlsx' }, token }))).toContain(
      '# Sheet: Expenses\nItem,Amount\n"Rent, flat",950'
    )
    expect(textOf(await readFile({ files }, { args: { path: 'notes.md' }, token }))).toContain('Call the landlord')
  })

  test('read_file on a picture names download_files', async () => {
    const result = await readFile({ files }, { args: { path: '/photo.png' }, token })
    expect(result.isError).toBeFalsy()
    expect(textOf(result)).toContain('download_files')
  })

  test('a miss lists the nearest folder', async () => {
    const result = await readFile({ files }, { args: { path: '/Home/Lease 2023.pdf' }, token })
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain(
      'Nothing named "Lease 2023.pdf" is in /Home. It holds: budget.xlsx, Lease 2024.pdf, Taxes/.'
    )
  })

  test('download_files mints a link that serves the file once', async () => {
    const tickets = createTicketStore()
    const result = await downloadFiles(
      { files, mintTicket: tickets.mint, publicUrl: PUBLIC_URL },
      { args: { paths: ['/Home/Lease 2024.pdf'] }, token }
    )
    const ticket = URL_RE.exec(textOf(result))?.[1] as string
    const download = createAttachmentDownload({} as JmapLive, tickets)
    const first = await download(ticket)
    expect(first.status).toBe(200)
    expect(first.headers.get('content-disposition')).toContain('Lease 2024.pdf')
    expect(Buffer.from(await first.arrayBuffer()).equals(Buffer.from(LEASE))).toBe(true)
    expect((await download(ticket)).status).toBe(404)
  })
})

// The tests run in order and build on each other: the folders, notes.md and
// scan.pdf the first ones write are what the later ones replace and count.
live('file writes against live Stalwart', () => {
  const localPart = `mcp-e2e-files-write-${Date.now()}`
  let accountId = ''
  let token = ''
  const files = createFilesClient({ serverUrl: ADMIN_URL ?? '' })
  const uploadTickets = createUploadTicketStore()
  const upload = createAttachmentUpload({} as JmapLive, uploadTickets)
  const uploadDeps = { files, mintUploadTicket: uploadTickets.mint, publicUrl: PUBLIC_URL }
  const tokensIn = (result: { content: { text: string }[] }): string[] =>
    [...textOf(result).matchAll(UPLOAD_RE)].map((m) => m[1] ?? '')
  const readText = async (path: string[]) => new TextDecoder().decode((await files.read(token, path, 1_000_000)).bytes)
  const setQuota = (maxDiskQuota: number | null) =>
    adminCall(ADMIN_URL as string, 'x:Account/set', {
      update: { [accountId]: { quotas: maxDiskQuota === null ? {} : { maxDiskQuota } } },
    })

  beforeAll(async () => {
    const account = await createAccount(ADMIN_URL as string, localPart)
    accountId = account.id
    token = account.basic
  })

  afterAll(async () => {
    if (accountId) {
      await adminCall(ADMIN_URL as string, 'x:Account/set', { destroy: [accountId] })
    }
  })

  test('create_folder makes the missing folders, and again changes nothing', async () => {
    expect(textOf(await createFolder({ files }, { args: { path: '/Projects/Alpha' }, token }))).toBe(
      'Created /Projects/Alpha/. New folder(s): /Projects/, /Projects/Alpha/.'
    )
    expect(textOf(await createFolder({ files }, { args: { path: 'projects/alpha' }, token }))).toBe(
      '/Projects/Alpha/ already exists. Nothing changed.'
    )
  })

  test('save_file saves a new file and never replaces one', async () => {
    const saved = await saveFile(
      { files },
      { args: { folder: 'projects/alpha', name: 'notes.md', text: '# One' }, token }
    )
    expect(textOf(saved)).toBe('Saved /Projects/Alpha/notes.md (5 B, text/markdown).')
    const again = await saveFile(
      { files },
      { args: { folder: '/Projects/Alpha', name: 'notes.md', text: '# Two' }, token }
    )
    expect(again.isError).toBe(true)
    expect(textOf(again)).toContain('already exists. Nothing was saved.')
    expect(await readText(['Projects', 'Alpha', 'notes.md'])).toBe('# One')
  })

  test('replace_file replaces the version it read, and a stale upload URL is refused', async () => {
    const minted = await replaceFile(uploadDeps, { args: { localFile: {}, path: '/Projects/Alpha/notes.md' }, token })
    const [stale] = tokensIn(minted)
    const replaced = await replaceFile(uploadDeps, {
      args: { path: '/Projects/Alpha/notes.md', text: '# Three' },
      token,
    })
    expect(textOf(replaced)).toContain('Replaced /Projects/Alpha/notes.md')
    const res = await upload(
      stale ?? '',
      new Request(`${PUBLIC_URL}/attachments/uploads/x`, { body: '# Four', method: 'PUT' })
    )
    expect(res.status).toBe(412)
    expect(((await res.json()) as { message: string }).message).toContain('changed or was removed since it was read')
    expect(await readText(['Projects', 'Alpha', 'notes.md'])).toBe('# Three')
  })

  test('upload_files puts a local file there byte for byte, and only once', async () => {
    await createFolder({ files }, { args: { path: '/Scans' }, token })
    const scan = crypto.getRandomValues(new Uint8Array(65_536))
    const result = await uploadFiles(uploadDeps, {
      args: { files: [{ name: 'scan.pdf', sizeBytes: scan.length }], folder: 'scans' },
      token,
    })
    const [ticket] = tokensIn(result)
    const res = await upload(
      ticket ?? '',
      new Request(`${PUBLIC_URL}/attachments/uploads/x`, { body: scan, method: 'PUT' })
    )
    expect(res.status).toBe(200)
    expect((await res.json()) as Record<string, unknown>).toMatchObject({ saved: '/Scans/scan.pdf', size: scan.length })
    const back = await files.read(token, ['Scans', 'scan.pdf'], scan.length + 1)
    expect(Buffer.from(back.bytes).equals(Buffer.from(scan))).toBe(true)
    // The name is now taken: no second URL for it.
    const again = await uploadFiles(uploadDeps, { args: { files: [{ name: 'scan.pdf' }], folder: 'Scans' }, token })
    expect(again.isError).toBe(true)
  })

  test('with storage full nothing is half saved: no new file, and a replace keeps the old one', async () => {
    // No quota yet: nothing to check before an upload.
    expect(await files.quotaAvailable(token)).toBeUndefined()
    const { list } = await adminCall(ADMIN_URL as string, 'x:Account/get', {
      ids: [accountId],
      properties: ['usedDiskQuota'],
    })
    const usedBytes = Number((list as { usedDiskQuota?: number }[])[0]?.usedDiskQuota ?? 0)
    await setQuota(usedBytes + 1000)
    try {
      expect(await files.quotaAvailable(token)).toBe(1000)
      const big = 'x'.repeat(5000)
      const saved = await saveFile({ files }, { args: { folder: 'Scans', name: 'big.txt', text: big }, token })
      expect(saved.isError).toBe(true)
      expect(textOf(saved)).toContain('file storage is full')
      const listing = await files.list(token, ['Scans'])
      expect(listing.children.map((c) => c.name)).toEqual(['scan.pdf'])

      const replaced = await replaceFile(uploadDeps, { args: { path: '/Projects/Alpha/notes.md', text: big }, token })
      expect(replaced.isError).toBe(true)
      expect(await readText(['Projects', 'Alpha', 'notes.md'])).toBe('# Three')

      const upfront = await uploadFiles(uploadDeps, {
        args: { files: [{ name: 'big.pdf', sizeBytes: 5000 }], folder: 'Scans' },
        token,
      })
      expect(upfront.isError).toBe(true)
      expect(textOf(upfront)).toContain('too full')
    } finally {
      await setQuota(null)
    }
  })
})

live('organizing and deleting files against live Stalwart', () => {
  const localPart = `mcp-e2e-files-organize-${Date.now()}`
  const accounts: string[] = []
  let token = ''
  const files = createFilesClient({ serverUrl: ADMIN_URL ?? '' })
  const put = (segments: string[], text: string) =>
    files.write(token, segments, new TextEncoder().encode(text), {
      condition: { create: true },
      contentType: 'text/plain',
    })
  const names = async (segments: string[]) => (await files.list(token, segments)).children.map((c) => c.name).sort()

  beforeAll(async () => {
    const account = await createAccount(ADMIN_URL as string, localPart)
    accounts.push(account.id)
    token = account.basic
    for (const folder of [['Scans'], ['Taxes'], ['Taxes', '2024'], ['Old'], ['Old', 'Drafts']]) {
      await files.mkcol(token, folder)
    }
    await put(['Scans', 'receipt 1.pdf'], 'one')
    await put(['Scans', 'receipt 2.pdf'], 'two')
    await put(['Taxes', '2024', 'receipt 2.pdf'], 'older')
    await put(['Old', 'plan.md'], 'plan')
    await put(['Old', 'Drafts', 'v1.md'], 'v1')
  })

  afterAll(async () => {
    if (accounts.length > 0) {
      await adminCall(ADMIN_URL as string, 'x:Account/set', { destroy: accounts })
    }
  })

  test('a missing target folder moves nothing; a taken name is refused by Stalwart and kept', async () => {
    const missing = await moveFiles(
      { files },
      { args: { folder: '/Taxes/2025', paths: ['/Scans/receipt 1.pdf'] }, token }
    )
    expect(missing.isError).toBe(true)
    expect(textOf(missing)).toContain('Its folders: 2024/.')
    expect(await names(['Scans'])).toEqual(['receipt 1.pdf', 'receipt 2.pdf'])
    // Overwrite: F is what keeps the old file, whatever the listing saw.
    await expect(
      files.transfer(token, 'MOVE', ['Scans', 'receipt 2.pdf'], ['Taxes', '2024', 'receipt 2.pdf'], { folder: false })
    ).rejects.toMatchObject({ status: 412 })
    const moved = await moveFiles(
      { files },
      { args: { folder: '/taxes/2024', paths: ['/Scans/receipt 1.pdf', '/Scans/receipt 2.pdf'] }, token }
    )
    expect(textOf(moved)).toContain('Moved 1 item(s) to /Taxes/2024/: /Scans/receipt 1.pdf.')
    expect(textOf(moved)).toContain('Not moved (1): /Scans/receipt 2.pdf')
    expect(await names(['Taxes', '2024'])).toEqual(['receipt 1.pdf', 'receipt 2.pdf'])
    const older = await files.read(token, ['Taxes', '2024', 'receipt 2.pdf'], 100)
    expect(new TextDecoder().decode(older.bytes)).toBe('older')
  })

  test('a folder copies with everything in it, and never into itself', async () => {
    const copied = await copyFiles({ files }, { args: { folder: '/Taxes', paths: ['/Old'] }, token })
    expect(textOf(copied)).toBe('Copied 1 item(s) to /Taxes/: /Old/.')
    expect(await names(['Taxes', 'Old', 'Drafts'])).toEqual(['v1.md'])
    const into = await moveFiles({ files }, { args: { folder: '/Old/Drafts', paths: ['/Old'] }, token })
    expect(into.isError).toBe(true)
  })

  test('rename never replaces; a case-only rename goes through', async () => {
    const taken = await renameFile({ files }, { args: { name: 'plan.md', path: '/Taxes/Old/plan.md' }, token })
    expect(textOf(taken)).toContain('already has that name')
    await put(['Scans', 'other.pdf'], 'other')
    const clash = await renameFile({ files }, { args: { name: 'other.pdf', path: '/Scans/receipt 2.pdf' }, token })
    expect(clash.isError).toBe(true)
    expect(await names(['Scans'])).toEqual(['other.pdf', 'receipt 2.pdf'])
    const cased = await renameFile({ files }, { args: { name: 'Other.pdf', path: '/Scans/other.pdf' }, token })
    expect(textOf(cased)).toBe('Renamed /Scans/other.pdf to /Scans/Other.pdf.')
    expect(await names(['Scans'])).toEqual(['Other.pdf', 'receipt 2.pdf'])
  })

  test('delete previews, refuses a confirmation after a change deep in the folder, then deletes with a fresh code', async () => {
    const deps = { codes: createDeleteCodeStore<DeleteBinding>(), files }
    const principal = `${localPart}@${DOMAIN}`
    const paths = ['/Taxes/Old']
    const first = await deleteFiles(deps, { args: { paths }, principal, token })
    expect(textOf(first)).toContain('- /Taxes/Old/ · folder with 2 file(s), 1 folder(s)')
    const stale = CODE_RE.exec(textOf(first))?.[1] ?? ''
    // The folder's own ETag stays the same: only the walk sees this.
    await put(['Taxes', 'Old', 'Drafts', 'v2.md'], 'v2')
    const refused = await deleteFiles(deps, { args: { confirmation: stale, paths }, principal, token })
    expect(refused.isError).toBe(true)
    expect(textOf(refused)).toContain('nothing was deleted')
    expect(await names(['Taxes', 'Old', 'Drafts'])).toEqual(['v1.md', 'v2.md'])
    const fresh = CODE_RE.exec(textOf(refused))?.[1] ?? ''
    const deleted = await deleteFiles(deps, { args: { confirmation: fresh, paths }, principal, token })
    expect(textOf(deleted)).toContain('Deleted 1 item(s) for good (3 file(s), 2 folder(s)')
    expect(await names(['Taxes'])).toEqual(['2024'])
  })
})

const oidc = OIDC_URL ? describe : describe.skip

oidc('file tools against live Stalwart, hosted bearer through an OIDC directory', () => {
  const localPart = `mcp-e2e-files-oidc-${Date.now()}`
  const token = `${TOKEN_PREFIX}${localPart}`
  let server: ReturnType<typeof Bun.serve> | undefined
  const files = createFilesClient({ serverUrl: OIDC_URL ?? '' })

  beforeAll(async () => {
    const directories = await adminCall(OIDC_URL as string, 'x:Directory/get', { ids: null, properties: ['issuerUrl'] })
    const issuer = (directories.list as { issuerUrl?: string }[] | undefined)?.[0]?.issuerUrl
    if (!issuer) {
      throw new Error(`${OIDC_URL} has no OIDC directory — see this file's header`)
    }
    server = fakeOidcIssuer(ISSUER_PORT, issuer.replace(TRAILING_SLASHES_RE, ''))
    // The first bearer request provisions the account; seed through it.
    await seed(OIDC_URL as string, `Bearer ${token}`, localPart)
  })

  afterAll(async () => {
    await server?.stop(true)
  })

  test('Stalwart takes the bearer on the file root', async () => {
    const root = await files.root(`Bearer ${token}`)
    expect(root.path).toBe(`/dav/file/${encodeURIComponent(`${localPart}@${DOMAIN}`)}/`)
  })

  test('list_files and read_file work with the bearer', async () => {
    expect(textOf(await listFiles({ files }, { args: { name: 'lease' }, token }))).toContain('/Home/Lease 2024.pdf')
    expect(textOf(await readFile({ files }, { args: { path: '/Home/Lease 2024.pdf' }, token }))).toContain(
      'three months, to the end of a month'
    )
  })
})
