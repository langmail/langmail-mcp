// The upload tools with a shared folder (MCP_SHARED_DIR): upload_attachments,
// upload_files and replace_file take a path relative to the folder, read the
// file there and store it, with no upload link; a path that leaves the folder
// is refused per file.

import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { MAX_ATTACHMENT_BYTES } from '../drafts/attachments.ts'
import { FilesError } from '../files/webdav.ts'
import { type SharedFolder } from '../shared-folder/save.ts'
import { fakeFiles } from '../test-support/fake-files.ts'
import { ACCOUNT_DESTRUCTIVE, ACCOUNT_WRITE } from './annotations.ts'
import { registerReplaceFile, replaceFile } from './replace-file.ts'
import { registerUploadAttachments, uploadFolderAttachments } from './upload-attachments.ts'
import { registerUploadFiles, uploadFolderFiles } from './upload-files.ts'

const TOKEN = 'tok'
const CLIENT_DIR = '/Users/ada/Shared'
const root = mkdtempSync(join(tmpdir(), 'upload-folder-'))
afterAll(() => rmSync(root, { force: true, recursive: true }))
const dir = join(root, 'shared')
mkdirSync(join(dir, 'scans'), { recursive: true })
writeFileSync(join(dir, 'contract.pdf'), '%PDF contract')
writeFileSync(join(dir, 'scans', 'receipt.jpg'), 'jpeg bytes')
writeFileSync(join(dir, 'notes-v2.md'), '# New notes')
writeFileSync(join(root, 'secret.txt'), 'outside')
symlinkSync(join(root, 'secret.txt'), join(dir, 'escape.txt'))
writeFileSync(join(dir, 'huge.pdf'), '')
truncateSync(join(dir, 'huge.pdf'), MAX_ATTACHMENT_BYTES + 1)

const sharedFolder: SharedFolder = { clientDir: CLIENT_DIR, dir }
const text = (r: { content: { text: string }[] }): string => r.content[0]?.text ?? ''

const never = (): never => {
  throw new Error('no upload link may be minted')
}

const attachmentDeps = () => {
  const stored: { bytes: string; type: string }[] = []
  return {
    deps: {
      links: false,
      mintUploadTicket: never,
      publicUrl: 'https://mcp.example.com',
      resolveAccountId: () => Promise.resolve('acct'),
      sharedFolder,
      storeBlob: ({ bytes, type }: { bytes: Uint8Array; type: string }) => {
        stored.push({ bytes: new TextDecoder().decode(bytes), type })
        return Promise.resolve(`blob-${stored.length}`)
      },
    },
    stored,
  }
}

describe('upload_attachments with a shared folder', () => {
  test('reads each file, stores it and returns its attachments entry with the blobId', async () => {
    const { deps, stored } = attachmentDeps()
    const result = await uploadFolderAttachments(deps, {
      args: { files: [{ path: 'contract.pdf' }, { filename: 'Receipt.jpg', path: 'scans/receipt.jpg' }] },
      token: TOKEN,
    })
    expect(result.isError).toBeUndefined()
    const out = text(result)
    expect(out).toContain('Uploaded 2 of 2 file(s) from the shared folder')
    expect(out).toContain('{"blobId":"blob-1","filename":"contract.pdf","mimeType":"application/pdf"}')
    expect(out).toContain('{"blobId":"blob-2","filename":"Receipt.jpg","mimeType":"image/jpeg"}')
    expect(out).not.toContain('http')
    expect(stored).toEqual([
      { bytes: '%PDF contract', type: 'application/pdf' },
      { bytes: 'jpeg bytes', type: 'image/jpeg' },
    ])
  })

  test('refuses per file what is outside the folder, missing or too large, and stores the rest', async () => {
    const { deps, stored } = attachmentDeps()
    const result = await uploadFolderAttachments(deps, {
      args: {
        files: [
          { path: 'contract.pdf' },
          { path: '/etc/passwd' },
          { path: '../secret.txt' },
          { path: 'escape.txt' },
          { path: 'missing.pdf' },
          { path: 'huge.pdf' },
        ],
      },
      token: TOKEN,
    })
    const out = text(result)
    expect(result.isError).toBeUndefined()
    expect(out).toContain('Uploaded 1 of 6 file(s)')
    expect(out).toContain('Not uploaded (5):')
    expect(out).toContain(`${CLIENT_DIR}/missing.pdf does not exist.`)
    expect(out).toContain('huge.pdf is 25.0 MB, over the 25 MB an attachment can be.')
    expect(out.match(/copy the file there first/gu)?.length).toBe(4)
    expect(stored.map((s) => s.bytes)).toEqual(['%PDF contract'])
  })

  test('nothing stored is an error that says so', async () => {
    const { deps } = attachmentDeps()
    const result = await uploadFolderAttachments(deps, { args: { files: [{ path: 'missing.pdf' }] }, token: TOKEN })
    expect(result.isError).toBe(true)
    expect(text(result)).toStartWith('Nothing was uploaded.')
  })
})

describe('upload_files with a shared folder', () => {
  const deps = (files = fakeFiles({ Home: null, 'Home/contract.pdf': { bytes: 'old' } })) => ({
    files,
    links: false,
    mintUploadTicket: never,
    publicUrl: '',
    sharedFolder,
  })

  test('writes each file into the folder of the user’s files, never over a taken name', async () => {
    const files = fakeFiles({ Home: null, 'Home/contract.pdf': { bytes: 'old' } })
    const result = await uploadFolderFiles(deps(files), {
      args: {
        files: [{ path: 'scans/receipt.jpg' }, { path: 'contract.pdf' }, { name: 'receipt.jpg', path: 'notes-v2.md' }],
        folder: 'home',
      },
      token: TOKEN,
    })
    const out = text(result)
    expect(out).toContain('Saved 1 of 3 file(s) from the shared folder')
    expect(out).toContain('scans/receipt.jpg → /Home/receipt.jpg (image/jpeg, 10 B)')
    expect(out).toContain('/Home/contract.pdf already exists.')
    expect(out).toContain('/Home/receipt.jpg already exists.')
    expect(files.contents('Home/receipt.jpg')).toBe('jpeg bytes')
    expect(files.contents('Home/contract.pdf')).toBe('old')
    expect(files.calls).toContain('write /Home/receipt.jpg create')
  })

  test('a failure of the user’s file storage is reported as one, not as a folder read', async () => {
    const files = fakeFiles({ Home: null })
    files.quotaAvailable = () => Promise.reject(new FilesError('The file storage did not answer (503).', 503))
    const result = await uploadFolderFiles(deps(files), {
      args: { files: [{ path: 'contract.pdf' }] },
      token: TOKEN,
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toBe('The file storage did not answer (503).')
  })

  test('a path out of the folder is refused and nothing is written', async () => {
    const files = fakeFiles({ Home: null })
    const result = await uploadFolderFiles(deps(files), {
      args: { files: [{ path: '../secret.txt' }] },
      token: TOKEN,
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(CLIENT_DIR)
    expect(files.calls.filter((c) => c.startsWith('write'))).toEqual([])
  })
})

describe('replace_file with a shared folder', () => {
  const deps = (files: ReturnType<typeof fakeFiles>) => ({
    files,
    links: false,
    mintUploadTicket: never,
    publicUrl: '',
    sharedFolder,
  })

  test('localFile.path replaces the file over the version it read', async () => {
    const files = fakeFiles({ 'notes.md': { bytes: '# Old' } })
    const result = await replaceFile(deps(files), {
      args: { localFile: { path: 'notes-v2.md' }, path: '/notes.md' },
      token: TOKEN,
    })
    expect(result.isError).toBeUndefined()
    expect(text(result)).toContain('Replaced /notes.md with notes-v2.md from the shared folder')
    expect(files.contents('notes.md')).toBe('# New notes')
    expect(files.calls.some((c) => c.startsWith('write /notes.md if-match'))).toBe(true)
  })

  test('a path out of the folder replaces nothing', async () => {
    const files = fakeFiles({ 'notes.md': { bytes: '# Old' } })
    const result = await replaceFile(deps(files), {
      args: { localFile: { path: 'escape.txt' }, path: '/notes.md' },
      token: TOKEN,
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('copy the file there first')
    expect(text(result)).toEndWith('Nothing was replaced.')
    expect(files.contents('notes.md')).toBe('# Old')
  })

  test('text and localFile together are still refused', async () => {
    const files = fakeFiles({ 'notes.md': { bytes: '# Old' } })
    const result = await replaceFile(deps(files), {
      args: { localFile: { path: 'notes-v2.md' }, path: '/notes.md', text: 'x' },
      token: TOKEN,
    })
    expect(result.isError).toBe(true)
    expect(files.contents('notes.md')).toBe('# Old')
  })
})

describe('registration', () => {
  const registered = (folder: boolean) => {
    const server = new McpServer({ name: 't', version: '0' })
    const seen: Record<string, { annotations?: unknown; description?: string; inputSchema?: z.ZodType }> = {}
    const register = server.registerTool.bind(server)
    server.registerTool = ((name: string, config: (typeof seen)[string], cb: never) => {
      seen[name] = config
      return register(name, config as never, cb)
    }) as typeof server.registerTool
    const extra = folder ? { sharedFolder } : {}
    const files = fakeFiles({})
    registerUploadAttachments(
      server,
      { mintUploadTicket: never, publicUrl: '', resolveAccountId: () => Promise.resolve('a'), ...extra },
      () => TOKEN
    )
    registerUploadFiles(server, { files, mintUploadTicket: never, publicUrl: '', ...extra }, () => TOKEN)
    registerReplaceFile(server, { files, mintUploadTicket: never, publicUrl: '', ...extra }, () => TOKEN)
    return Object.fromEntries(
      Object.entries(seen).map(([name, c]) => [
        name,
        { annotations: c.annotations, description: c.description, schema: z.toJSONSchema(c.inputSchema as z.ZodType) },
      ])
    )
  }

  test('with a folder the tools take paths in it, keep their names and risk classes, and mention no URL', () => {
    const tools = registered(true)
    expect(tools.upload_attachments?.annotations).toEqual(ACCOUNT_WRITE)
    expect(tools.upload_files?.annotations).toEqual(ACCOUNT_WRITE)
    expect(tools.replace_file?.annotations).toEqual(ACCOUNT_DESTRUCTIVE)
    for (const tool of Object.values(tools)) {
      expect(tool.description).toContain('folder the user shares with this server')
      expect(tool.description).not.toContain('URL')
    }
    expect(tools).toMatchSnapshot()
  })

  test('without a folder the schemas are the link forms', () => {
    const tools = registered(false)
    expect(JSON.stringify(tools.upload_attachments?.schema)).toContain('sizeBytes')
    expect(JSON.stringify(tools.replace_file?.schema)).toContain('sizeBytes')
    expect(tools.upload_files?.description).toContain('upload URLs')
  })
})
