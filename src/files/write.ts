// What the four write tools (save_file, upload_files, create_folder,
// replace_file) share: the rules for a new name, the folder a file goes
// into, a file's media type, and the quota check before an upload.

import { MIME_TYPES_BY_EXTENSION, mimeTypeFor } from '../drafts/attachments.ts'
import { formatSize } from '../tools/format.ts'
import { displayPath } from './paths.ts'
import { resolvePath } from './resolve.ts'
import { type FileEntry, type FilesClient } from './webdav.ts'

const MAX_NAME_LENGTH = 255
const CONTROL_RE = /\p{Cc}/u
const SEPARATOR_RE = /[/\\]/u
const UNSAFE_RE = /[/\\\p{Cc}\p{Cf}]/gu
const EXTENSION_RE = /(?<=.)\.[^.\s]{1,10}$/u

/**
 * Why `name` cannot name a new file or folder, or undefined when it can. A
 * name is one segment, taken as given: never split or tidied into another.
 */
export const nameProblem = (name: string): string | undefined => {
  if (name.trim() === '') {
    return 'The name is empty.'
  }
  if (name !== name.trim()) {
    return `"${name}" starts or ends with a space.`
  }
  if (name === '.' || name === '..') {
    return `"${name}" cannot be a name.`
  }
  if (SEPARATOR_RE.test(name)) {
    return `"${name}" holds a slash; a name is one file or folder, and the folder goes in its own argument.`
  }
  if (CONTROL_RE.test(name)) {
    return `"${name}" holds a control character.`
  }
  if (name.length > MAX_NAME_LENGTH) {
    return `The name is longer than ${MAX_NAME_LENGTH} characters.`
  }
}

/** The media type a file named `name` is stored as; text gets its charset. */
export const contentTypeFor = (name: string, opts: { mimeType?: string | undefined; text?: boolean } = {}): string => {
  const guessed = mimeTypeFor({ filename: name, ...(opts.mimeType ? { mimeType: opts.mimeType } : {}) })
  const type = opts.text && guessed === 'application/octet-stream' ? 'text/plain' : guessed
  return opts.text && type.startsWith('text/') ? `${type}; charset=utf-8` : type
}

export type FolderResult = { folder: FileEntry; ok: true } | { message: string; ok: false }

/** The folder at `path` (case does not need to match), or why there is none. */
export const resolveFolder = async (files: FilesClient, authorization: string, path: string): Promise<FolderResult> => {
  const resolved = await resolvePath(files, authorization, path, { folders: true })
  if (!resolved.ok) {
    return { message: `${resolved.message} Make a new folder with create_folder.`, ok: false }
  }
  if (!resolved.entry.folder) {
    return { message: `${displayPath(resolved.entry.segments)} is a file, not a folder.`, ok: false }
  }
  return { folder: resolved.entry, ok: true }
}

/**
 * Why `bytes` more will not fit in the user's storage, or undefined when they
 * fit or the server reports no quota. Asked only before an upload whose size
 * is known, so a large file is not sent for nothing; every write is also
 * refused whole by the server when storage runs out (507).
 */
export const quotaProblem = async (
  files: FilesClient,
  authorization: string,
  bytes: number
): Promise<string | undefined> => {
  if (bytes <= 0) {
    return
  }
  const available = await files.quotaAvailable(authorization)
  if (available === undefined || bytes <= available) {
    return
  }
  return (
    `The user's file storage is too full: ${formatSize(available)} free, ${formatSize(bytes)} needed. ` +
    'Tell the user: they need to make room in their files first.'
  )
}

/**
 * A name from elsewhere (an attachment's) made into one a file can have:
 * slashes, control and format characters (a right-to-left override that
 * disguises an extension) become "_", outer spaces go, and a name too
 * long is cut, keeping its extension. With no name left, "attachment" with
 * the extension of its media type.
 */
export const storedName = (name: string | null | undefined, type?: string | null): string => {
  let cleaned = (name ?? '').replaceAll(UNSAFE_RE, '_').trim()
  if (cleaned === '.' || cleaned === '..') {
    cleaned = ''
  }
  if (cleaned.length > MAX_NAME_LENGTH) {
    const extension = EXTENSION_RE.exec(cleaned)?.[0] ?? ''
    cleaned = `${cleaned.slice(0, MAX_NAME_LENGTH - extension.length).trimEnd()}${extension}`
  }
  if (cleaned !== '') {
    return cleaned
  }
  const extension = Object.entries(MIME_TYPES_BY_EXTENSION).find(([, t]) => t === type?.split(';')[0]?.trim())?.[0]
  return extension ? `attachment.${extension}` : 'attachment'
}

/** `name` for n = 1, else "invoice (2).pdf": the number goes before the extension. */
export const numberedName = (name: string, n: number): string => {
  if (n <= 1) {
    return name
  }
  const extension = EXTENSION_RE.exec(name)?.[0] ?? ''
  const suffix = ` (${n})`
  const stem = name
    .slice(0, name.length - extension.length)
    .slice(0, MAX_NAME_LENGTH - extension.length - suffix.length)
  return `${stem}${suffix}${extension}`
}
