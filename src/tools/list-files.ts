// list_files — one folder of the user's file storage, or, with `name`, the
// files and folders below it whose name contains that text. Stalwart's WebDAV
// has no search across the tree, so a name search walks the folders, a level
// at a time, and stops at a folder count or a time limit.

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { entryLine, filesFailure } from '../files/format.ts'
import { displayPath } from '../files/paths.ts'
import { resolvePath } from '../files/resolve.ts'
import { type FileEntry, type FilesClient } from '../files/webdav.ts'
import { bearerAuthorization } from '../jmap/index.ts'
import { READ_ONLY } from './annotations.ts'
import { ALL_TRANSFERS, type FileTransfers } from './delivery.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'

/** A name search lists at most this many folders, */
export const MAX_SEARCH_FOLDERS = 200
/** and stops after this long. */
const MAX_SEARCH_MS = 10_000
/** A name search shows at most this many matches. */
const MAX_MATCHES = 100
/** A folder listing shows at most this many entries. */
export const MAX_LISTED = 500
/** Folders a name search lists at once. */
const PARALLEL_LISTS = 4

const listFilesShape = {
  name: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'Find files and folders whose name contains this text (case-insensitive), anywhere below path, such as "lease" or "invoice 2025". Leave out to list path itself.'
    ),
  path: z
    .string()
    .optional()
    .describe(
      'The folder, such as "/Home" or "Home/Taxes", from the top of the user\'s files. Leave out for the top. Case does not need to match.'
    ),
}

export const listFilesInput = z.object(listFilesShape)

export type ListFilesArgs = z.infer<typeof listFilesInput>

export interface ListFilesDeps {
  files: FilesClient
  now?: () => number
}

const byName = (a: FileEntry, b: FileEntry): number =>
  Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name)

const listFolder = async (deps: ListFilesDeps, authorization: string, folder: FileEntry): Promise<ToolResult> => {
  const { children } = await deps.files.list(authorization, folder.segments)
  const where = displayPath(folder.segments)
  if (children.length === 0) {
    return textResult(
      folder.segments.length === 0 ? "The user's file storage is empty: no files or folders yet." : `${where} is empty.`
    )
  }
  const sorted = children.toSorted(byName)
  const shown = sorted.slice(0, MAX_LISTED)
  const lines = [`${where} holds ${children.length} item(s):`, ...shown.map(entryLine)]
  if (sorted.length > shown.length) {
    lines.push(`Showing the first ${shown.length}. Pass name to find a file, or list a folder further down.`)
  }
  return textResult(lines.join('\n'))
}

interface Walk {
  /** Folders listed. */
  listed: number
  matches: FileEntry[]
  /** Whether the walk stopped at a limit before the end. */
  stopped: boolean
  /** Folders that could not be listed (a 403 on one subfolder): skipped, and said. */
  unreadable: number
}

/** Walks the tree below `folder` a level at a time, until the end or a limit. */
const walk = async (deps: ListFilesDeps, authorization: string, folder: FileEntry, needle: string): Promise<Walk> => {
  const now = deps.now ?? Date.now
  const deadline = now() + MAX_SEARCH_MS
  const found: Walk = { listed: 0, matches: [], stopped: false, unreadable: 0 }
  let queue: string[][] = [folder.segments]
  while (queue.length > 0) {
    if (found.listed >= MAX_SEARCH_FOLDERS || now() >= deadline) {
      found.stopped = true
      break
    }
    const batch = queue.slice(0, Math.min(PARALLEL_LISTS, MAX_SEARCH_FOLDERS - found.listed))
    queue = queue.slice(batch.length)
    found.listed += batch.length
    const results = await Promise.allSettled(batch.map((segments) => deps.files.list(authorization, segments)))
    for (const result of results) {
      if (result.status === 'rejected') {
        found.unreadable += 1
        continue
      }
      const { children } = result.value
      found.matches.push(...children.filter((child) => child.name.toLowerCase().includes(needle)))
      queue.push(...children.filter((child) => child.folder).map((child) => child.segments))
    }
  }
  return found
}

const searchBelow = async (
  deps: ListFilesDeps,
  authorization: string,
  folder: FileEntry,
  name: string
): Promise<ToolResult> => {
  const { listed, matches, stopped, unreadable } = await walk(deps, authorization, folder, name.toLowerCase())
  const where = displayPath(folder.segments)
  const lines: string[] = []
  if (matches.length === 0) {
    lines.push(`Nothing named like "${name}" below ${where}.`)
  } else {
    const shown = matches.toSorted((a, b) => a.segments.join('/').localeCompare(b.segments.join('/')))
    lines.push(
      `${matches.length} item(s) named like "${name}" below ${where}:`,
      ...shown.slice(0, MAX_MATCHES).map(entryLine)
    )
    if (matches.length > MAX_MATCHES) {
      lines.push(`Showing the first ${MAX_MATCHES}. Pass a longer name or a narrower path.`)
    }
  }
  if (stopped) {
    lines.push(
      `The search stopped after ${listed} folder(s) without reaching the end, so more may match. Pass a narrower path: list_files without name shows the folders in ${where}.`
    )
  }
  if (unreadable > 0) {
    lines.push(`${unreadable} folder(s) could not be read and were skipped.`)
  }
  return textResult(lines.join('\n'))
}

export const listFiles = async (
  deps: ListFilesDeps,
  ctx: { args: ListFilesArgs; token: string }
): Promise<ToolResult> => {
  const authorization = bearerAuthorization(ctx.token)
  try {
    const resolved = await resolvePath(deps.files, authorization, ctx.args.path ?? '/')
    if (!resolved.ok) {
      return errorResult(resolved.message)
    }
    const { entry } = resolved
    if (!entry.folder) {
      return textResult(`${displayPath(entry.segments)} is a file, not a folder:\n${entryLine(entry)}`)
    }
    return ctx.args.name
      ? await searchBelow(deps, authorization, entry, ctx.args.name)
      : await listFolder(deps, authorization, entry)
  } catch (error) {
    return filesFailure(error)
  }
}

export const registerListFiles = (
  server: McpServer,
  deps: ListFilesDeps,
  getToken: () => string,
  transfers: FileTransfers = ALL_TRANSFERS
): void => {
  server.registerTool(
    'list_files',
    {
      annotations: READ_ONLY,
      description:
        "List a folder of the user's file storage (their saved documents; for email attachments use search_emails), or find files by name anywhere below it. " +
        'Each line gives the full path, file or folder, size and last change. ' +
        'Pass name to search ("where is my lease?"): it matches part of the name, ignoring case; a search over many folders stops early and says so. ' +
        (transfers.downloads
          ? 'Read a file with read_file, or get it as a download link with download_files, using the path shown here.'
          : 'Read a file with read_file, using the path shown here.'),
      inputSchema: z.object(listFilesShape),
      title: 'List files',
    },
    (args) => listFiles(deps, { args: listFilesInput.parse(args), token: getToken() })
  )
}
