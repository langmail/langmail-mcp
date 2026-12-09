// What the file tools print for an entry, and how they turn a failed request
// into a result the agent can act on.

import { formatSize } from '../tools/format.ts'
import { errorResult, type ToolResult } from '../tools/result.ts'
import { displayPath, PathError } from './paths.ts'
import { type FileEntry, FilesError } from './webdav.ts'

/** "2026-10-01 08:00 UTC" */
const formatModified = (iso: string): string => `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`

/** One entry: its full path (a folder ends in a slash), kind, size and last change. */
export const entryLine = (entry: FileEntry): string => {
  const path = displayPath(entry.segments)
  const parts = entry.folder ? [`${path === '/' ? '/' : `${path}/`}`, 'folder'] : [path, 'file']
  if (!entry.folder && entry.size !== undefined) {
    parts.push(formatSize(entry.size))
  }
  if (entry.modified) {
    parts.push(`changed ${formatModified(entry.modified)}`)
  }
  return parts.join(' · ')
}

/** The result for an error a files request threw; anything else is rethrown. */
export const filesFailure = (error: unknown): ToolResult => {
  if (error instanceof FilesError || error instanceof PathError) {
    return errorResult(error.message)
  }
  throw error
}
