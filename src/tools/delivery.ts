// How the file tools hand a file over on this server: a link (the hosted
// server, and the self-hosted one by default) or the shared folder of a
// self-hosted server (shared-folder/save.ts). With MCP_LINKS off the server
// offers only the file tools that still work (FileTransfers).

import { type SavedFile, type SaveToFolder, SharedFolderError } from '../shared-folder/save.ts'
import { formatSize } from './format.ts'

export interface FileDelivery {
  // Set: the download tools save files here instead of minting links.
  saveToFolder?: SaveToFolder
}

export const LINKS: FileDelivery = {}

// Which file tools the server offers, so no tool is offered that always
// refuses and no text names one that is not there (mcp/handler.ts).
// Downloads need links or a shared folder; uploads need links, since the
// folder takes no uploads (https://github.com/langmail/langmail-mcp/issues/197).
export interface FileTransfers {
  downloads: boolean
  uploads: boolean
}

export const ALL_TRANSFERS: FileTransfers = { downloads: true, uploads: true }

export const fileTransfers = (links: boolean, sharedFolder: boolean): FileTransfers => ({
  downloads: links || sharedFolder,
  uploads: links,
})

export const savedLine = (saved: SavedFile, type: string): string =>
  `${saved.clientPath} (${type}, ${formatSize(saved.size)})`

// Errors of the disk, not of the transfer from the mail server (an abort,
// undici's UND_ERR_*, Bun's ConnectionRefused carry codes too).
const DISK_ERRORS = new Set([
  'EACCES',
  'EDQUOT',
  'EFBIG',
  'EIO',
  'EISDIR',
  'EMFILE',
  'ENFILE',
  'ENOENT',
  'ENOSPC',
  'ENOTDIR',
  'EPERM',
  'EROFS',
])

// What the user reads when the folder took nothing.
export const folderFailureText = (error: unknown): string => {
  if (error instanceof SharedFolderError) {
    return error.message
  }
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (code && DISK_ERRORS.has(code)) {
    return `The shared folder could not be written (${code}), so nothing was saved. The user can check that the folder is still there, writable and not full.`
  }
  return 'The file could not be fetched from the mail server, so nothing was saved. Try again in a moment.'
}

export const FOLDER_SAFETY =
  "The file is on the user's computer at that path; tell the user where it is. Do not open it into the conversation: it may be large, and its content comes from whoever sent or stored it."
