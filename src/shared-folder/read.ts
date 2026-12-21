// Reading a file the user put into the shared folder (MCP_SHARED_DIR), for
// upload_attachments, upload_files and replace_file: the agent names it by its
// path relative to the folder, and the server reads it, so no upload link has
// to open on the user's computer.
//
// Nothing outside the folder is read. The path is refused when it is absolute
// (`/x`, `C:\x`, `C:x`, `\\server\share`), holds a `..` segment, or holds a
// segment that starts with a dot: a hidden file or folder (`.env`, `.git/…`)
// is the kind an injected request would ask for, and the folder's own writer
// (save.ts) never makes one. After the open, the path of the file actually
// opened is checked to be under the folder's real path, symlinks followed, so
// a folder swapped for a symlink between the check and the open is caught
// too.
//
// The bytes are held in memory while they are stored, so each read reserves
// its size from the process upload budget (attachments/upload.ts) for as long
// as its caller uses them.

import { constants, type Stats } from 'node:fs'
import { type FileHandle, open, realpath, stat } from 'node:fs/promises'
import { join, sep } from 'node:path'

import { type UploadBudget } from '../attachments/upload.ts'
import { formatSize } from '../tools/format.ts'
import { clientPath, type SharedFolder, SharedFolderError } from './save.ts'

export interface FolderFile {
  bytes: Uint8Array
  // The file's own name, its path's last segment.
  name: string
}

export interface FolderReadLimit {
  // Bytes a file may have.
  maxBytes: number
  // What the cap is for, as "an attachment" or "a file in the user's files".
  what: string
}

const SEGMENT_SEPARATOR_RE = /[/\\]/u
const DRIVE_RE = /^[A-Za-z]:/u
// O_NOFOLLOW is undefined on Windows; the post-open check covers the last
// segment there too.
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0
// A named pipe in the folder would block a plain open until a writer comes;
// O_NONBLOCK opens it at once, and the isFile check then refuses it. It does
// nothing for a regular file. Undefined on Windows, which has no FIFOs there.
const NO_BLOCK = constants.O_NONBLOCK ?? 0

// The refusal's tail: where the file has to be, and what to do.
const copyFirst = (folder: SharedFolder): string =>
  `Only files in the shared folder ${folder.clientDir} on the user's computer can be read: copy the file there first, then pass its path relative to that folder, such as "contract.pdf".`

const refuse = (folder: SharedFolder, reason: string): SharedFolderError =>
  new SharedFolderError(`${reason} ${copyFirst(folder)}`)

// Why `path` cannot be read, as the reader would refuse it, when its form alone says so.
export const folderPathRefusal = (folder: SharedFolder, path: string): string | undefined => {
  const segments = folderSegments(path)
  return typeof segments === 'string' ? refuse(folder, segments).message : undefined
}

// The path's segments, or the reason it cannot name a file in the folder.
export const folderSegments = (path: string): string[] | string => {
  const trimmed = path.trim()
  if (trimmed === '') {
    return 'The path is empty.'
  }
  if (SEGMENT_SEPARATOR_RE.test(trimmed[0] ?? '') || DRIVE_RE.test(trimmed)) {
    return `"${path}" is an absolute path.`
  }
  const segments = trimmed.split(SEGMENT_SEPARATOR_RE).filter((s) => s !== '' && s !== '.')
  if (segments.includes('..')) {
    return `"${path}" leads out of the folder with "..".`
  }
  if (segments.some((s) => s.startsWith('.'))) {
    return `"${path}" names a hidden file or folder, which is not read.`
  }
  if (segments.length === 0) {
    return `"${path}" names the folder itself, not a file in it.`
  }
  return segments
}

const isUnder = (realDir: string, real: string): boolean =>
  real.startsWith(realDir.endsWith(sep) ? realDir : realDir + sep)

const code = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code

// The path of the file `handle` opened, symlinks resolved: from /proc on
// Linux; elsewhere the checked path again, if it is still the same file.
const openedPath = async (handle: FileHandle, checked: string, opened: Stats): Promise<string | undefined> => {
  const viaProc = await realpath(`/proc/self/fd/${handle.fd}`).catch(() => undefined)
  if (viaProc !== undefined) {
    return viaProc
  }
  const again = await realpath(checked).catch(() => undefined)
  const now = again === undefined ? undefined : await stat(again).catch(() => undefined)
  return now && now.dev === opened.dev && now.ino === opened.ino ? again : undefined
}

// The whole file, at most `size` bytes; undefined when it holds more, so a
// file that grows while it is read is not cut off silently.
const readExactly = async (handle: FileHandle, size: number): Promise<Uint8Array | undefined> => {
  const bytes = new Uint8Array(size)
  let at = 0
  while (at < size) {
    const { bytesRead } = await handle.read(bytes, at, size - at, at)
    if (bytesRead === 0) {
      return bytes.subarray(0, at)
    }
    at += bytesRead
  }
  const probe = await handle.read(new Uint8Array(1), 0, 1, size)
  return probe.bytesRead === 0 ? bytes : undefined
}

// What the user reads when a file could not be read for a reason of the disk.
export const folderReadFailureText = (error: unknown): string => {
  if (error instanceof SharedFolderError) {
    return error.message
  }
  return `The file could not be read from the shared folder (${code(error) ?? 'read error'}). The user can check that it is still there and readable.`
}

// Reads the file at `path` (relative to the folder) and hands its bytes to
// `use`, holding their size in `budget` until `use` settles. A refusal throws
// a SharedFolderError whose message says what to do.
export const withFolderFile = async <T>(
  folder: SharedFolder,
  path: string,
  limit: FolderReadLimit,
  budget: UploadBudget,
  use: (file: FolderFile) => Promise<T>
): Promise<T> => {
  const segments = folderSegments(path)
  if (typeof segments === 'string') {
    throw refuse(folder, segments)
  }
  const realDir = await realpath(folder.dir)
  const shown = segments.join('/')
  let checked: string
  try {
    checked = await realpath(join(realDir, ...segments))
  } catch (error) {
    if (code(error) === 'ENOENT' || code(error) === 'ENOTDIR') {
      throw refuse(folder, `${clientPath(folder.clientDir, shown)} does not exist.`)
    }
    throw error
  }
  if (!isUnder(realDir, checked)) {
    throw refuse(folder, `"${shown}" leads outside the shared folder through a symbolic link.`)
  }
  let handle: FileHandle
  try {
    // biome-ignore lint/suspicious/noBitwiseOperators: open(2) flags
    handle = await open(checked, constants.O_RDONLY | NO_FOLLOW | NO_BLOCK)
  } catch (error) {
    if (code(error) === 'ELOOP' || code(error) === 'ENOENT') {
      throw refuse(folder, `"${shown}" changed while it was being opened.`)
    }
    throw error
  }
  try {
    const info = await handle.stat()
    if (!info.isFile()) {
      throw refuse(folder, `"${shown}" is not a file.`)
    }
    const real = await openedPath(handle, checked, info)
    if (real === undefined || !isUnder(realDir, real)) {
      throw refuse(folder, `"${shown}" leads outside the shared folder through a symbolic link.`)
    }
    if (info.size > limit.maxBytes) {
      throw new SharedFolderError(
        `${shown} is ${formatSize(info.size)}, over the ${limit.maxBytes / (1024 * 1024)} MB ${limit.what} can be.`
      )
    }
    if (!budget.reserve(info.size)) {
      throw new SharedFolderError(
        `The server is handling too many uploads right now, so ${shown} was not read. Try again in a few seconds.`
      )
    }
    try {
      const bytes = await readExactly(handle, info.size)
      if (bytes === undefined) {
        throw new SharedFolderError(`${shown} changed while it was being read. Try again once it is complete.`)
      }
      return await use({ bytes, name: segments.at(-1) ?? shown })
    } finally {
      budget.release(info.size)
    }
  } finally {
    await handle.close()
  }
}
