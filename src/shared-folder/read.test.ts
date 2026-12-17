import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'

import { createUploadBudget } from '../attachments/upload.ts'
import { type FolderReadLimit, folderSegments, withFolderFile } from './read.ts'
import { type SharedFolder, SharedFolderError } from './save.ts'

// node:test, not bun:test: CI runs this file under Node as well as Bun
// (scripts/test-node.ts), since the package reads the folder under both.

const root = mkdtempSync(join(tmpdir(), 'shared-folder-read-'))
after(() => rmSync(root, { force: true, recursive: true }))

const dir = join(root, 'shared')
const outside = join(root, 'outside')
mkdirSync(join(dir, 'scans'), { recursive: true })
mkdirSync(outside)
writeFileSync(join(dir, 'contract.pdf'), '%PDF-1.7 contract')
writeFileSync(join(dir, 'scans', 'a.pdf'), 'scan a')
writeFileSync(join(dir, '.env'), 'SECRET=1')
writeFileSync(join(dir, 'empty.txt'), '')
writeFileSync(join(outside, 'secret.txt'), 'outside')
symlinkSync(join(outside, 'secret.txt'), join(dir, 'link.txt'))
symlinkSync(outside, join(dir, 'away'))
symlinkSync(join(dir, 'contract.pdf'), join(dir, 'inside-link.pdf'))

const folder: SharedFolder = { clientDir: '/Users/ada/Shared', dir }
const TOO_MANY_RE = /too many uploads/u
const LIMIT: FolderReadLimit = { maxBytes: 1024, what: 'an attachment' }

const read = (path: string, limit = LIMIT, budget = createUploadBudget(1024 * 1024)) =>
  withFolderFile(folder, path, limit, budget, (file) => Promise.resolve(file))

const refusal = async (path: string, limit = LIMIT): Promise<string> => {
  try {
    await read(path, limit)
  } catch (error) {
    assert.ok(error instanceof SharedFolderError, String(error))
    return error.message
  }
  assert.fail(`${path} was read`)
}

describe('withFolderFile', () => {
  test('reads a file by its path relative to the folder, in a subfolder too', async () => {
    const top = await read('contract.pdf')
    assert.equal(new TextDecoder().decode(top.bytes), '%PDF-1.7 contract')
    assert.equal(top.name, 'contract.pdf')
    const nested = await read('./scans/a.pdf')
    assert.equal(nested.name, 'a.pdf')
    assert.equal(new TextDecoder().decode(nested.bytes), 'scan a')
    assert.equal((await read('empty.txt')).bytes.byteLength, 0)
  })

  test('a symlink that stays inside the folder is followed', async () => {
    assert.equal(new TextDecoder().decode((await read('inside-link.pdf')).bytes), '%PDF-1.7 contract')
  })

  test('absolute paths, "..", hidden files and symlinks out of the folder are refused, naming the folder', async () => {
    for (const path of [
      '/etc/passwd',
      '\\\\server\\share\\x',
      '//server/share/x',
      'C:\\Users\\x.pdf',
      'C:x.pdf',
      '../outside/secret.txt',
      'scans/../../outside/secret.txt',
      'scans\\..\\..\\x',
      '.env',
      'link.txt',
      'away/secret.txt',
    ]) {
      const message = await refusal(path)
      assert.ok(message.includes('/Users/ada/Shared'), `${path}: ${message}`)
      assert.ok(message.includes('copy the file there first'), `${path}: ${message}`)
    }
  })

  test('a missing file or a folder is refused, naming the folder', async () => {
    assert.ok((await refusal('missing.pdf')).includes('/Users/ada/Shared/missing.pdf does not exist.'))
    assert.ok((await refusal('scans')).includes('"scans" is not a file.'))
    assert.ok((await refusal('.')).includes('names the folder itself'))
  })

  test('a named pipe is refused at once, not waited on', { skip: process.platform === 'win32' }, async () => {
    execFileSync('mkfifo', [join(dir, 'pipe')])
    try {
      assert.ok((await refusal('pipe')).includes('"pipe" is not a file.'))
    } finally {
      rmSync(join(dir, 'pipe'))
    }
  })

  test('a file over the cap is refused before it is read', async () => {
    const message = await refusal('contract.pdf', { maxBytes: 4, what: 'an attachment' })
    assert.ok(message.startsWith('contract.pdf is 17 B, over the'), message)
  })

  test('holds the file in the upload budget while it is used, and refuses when it does not fit', async () => {
    const budget = createUploadBudget(20)
    let held = false
    await withFolderFile(folder, 'contract.pdf', LIMIT, budget, () => {
      held = !budget.reserve(4)
      return Promise.resolve()
    })
    assert.ok(held, 'the budget had room while the bytes were held')
    assert.ok(budget.reserve(20), 'the reservation was released')
    await assert.rejects(
      withFolderFile(folder, 'contract.pdf', LIMIT, budget, () => Promise.resolve()),
      TOO_MANY_RE
    )
  })
})

describe('folderSegments', () => {
  test('splits on both separators and drops "."', () => {
    assert.deepEqual(folderSegments('scans\\2026/./a.pdf'), ['scans', '2026', 'a.pdf'])
  })
})
