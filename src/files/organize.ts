// What move_files, copy_files, rename_file and delete_files share: the batch
// size, the target folder check, one MOVE or COPY per item that never
// replaces what is there, and the batch result.

import { z } from 'zod'

import { errorResult, type ToolResult, textResult } from '../tools/result.ts'
import { displayPath, PathError, segmentsOf } from './paths.ts'
import { resolvePath } from './resolve.ts'
import { type FileEntry, type FilesClient, FilesError } from './webdav.ts'

/** The most paths one call takes. */
export const MAX_ITEMS = 50

export const pathsSchema = (what: string) =>
  z
    .array(z.string().min(1))
    .min(1)
    .max(MAX_ITEMS)
    .describe(
      `The files and folders to ${what}, up to ${MAX_ITEMS}, such as ["/Scans/receipt 1.pdf", "/Scans/Old"], as list_files shows them. Case does not need to match.`
    )

/** A path a batch did not act on, and why. */
export interface Refused {
  path: string
  reason: string
}

/** "/Taxes/2025/" for a folder, "/" for the root. */
export const folderPath = (segments: readonly string[]): string =>
  segments.length === 0 ? '/' : `${displayPath(segments)}/`

/** The display path of an entry: a folder ends in a slash. */
export const itemPath = (entry: FileEntry): string =>
  entry.folder ? folderPath(entry.segments) : displayPath(entry.segments)

export const keyOf = (segments: readonly string[]): string => segments.join('/')

/** Whether `inner` is `outer` itself or below it. */
export const isWithin = (inner: readonly string[], outer: readonly string[]): boolean =>
  inner.length >= outer.length && outer.every((s, i) => inner[i] === s)

/**
 * The batch result: one summary line, then only when some paths were not
 * acted on, one line naming each with the reason. An error only when nothing
 * was done.
 */
export const batchResult = (opts: {
  already?: string[] | undefined
  /** "Moved", "Copied", "Deleted". */
  done: string[]
  head: string
  notDone: string
  refused: Refused[]
  tail?: string | undefined
}): ToolResult => {
  const lines = [`${opts.head}${opts.done.length > 0 ? `: ${opts.done.join(', ')}` : ''}.`]
  if (opts.already && opts.already.length > 0) {
    lines.push(`Already there, nothing to do (${opts.already.length}): ${opts.already.join(', ')}.`)
  }
  if (opts.refused.length > 0) {
    lines.push(
      `${opts.notDone} (${opts.refused.length}): ${opts.refused.map((r) => `${r.path} (${r.reason})`).join('; ')}.`
    )
  }
  if (opts.tail) {
    lines.push(opts.tail)
  }
  const text = lines.join('\n')
  return opts.done.length === 0 && (opts.already?.length ?? 0) === 0 ? errorResult(text) : textResult(text)
}

/** The entries without duplicates, and without one inside another folder given: it goes with that folder. */
export const topItems = (entries: readonly FileEntry[]): FileEntry[] =>
  entries
    .filter((e, i) => entries.findIndex((o) => keyOf(o.segments) === keyOf(e.segments)) === i)
    .filter(
      (e) => !entries.some((o) => o.folder && o.segments.length < e.segments.length && isWithin(e.segments, o.segments))
    )

/** A path's entry, or why it cannot be acted on. Never the root. */
export const resolveItem = async (
  files: FilesClient,
  authorization: string,
  path: string
): Promise<{ entry: FileEntry } | Refused> => {
  let shown = path
  try {
    shown = displayPath(segmentsOf(path))
    if (shown === '/') {
      return { path: '/', reason: 'the top of the user’s files is not a file or folder that can be moved or deleted' }
    }
    const resolved = await resolvePath(files, authorization, path)
    if (!resolved.ok) {
      return { path: shown, reason: 'not found; look it up with list_files' }
    }
    return { entry: resolved.entry }
  } catch (error) {
    if ((error instanceof FilesError && !error.notSetUp) || error instanceof PathError) {
      return { path: shown, reason: error.message }
    }
    throw error
  }
}

/** The target folder, or the refusal that leaves the whole batch undone and lists the folders that exist. */
export const targetFolder = async (
  files: FilesClient,
  authorization: string,
  path: string,
  verb: string
): Promise<FileEntry | ToolResult> => {
  const resolved = await resolvePath(files, authorization, path, { folders: true })
  if (!resolved.ok) {
    return errorResult(
      `The target folder does not exist, so nothing was ${verb}. ${resolved.message} Tell the user; if they want that folder, make it with create_folder, then call this again.`
    )
  }
  if (!resolved.entry.folder) {
    return errorResult(`${displayPath(resolved.entry.segments)} is a file, not a folder. Nothing was ${verb}.`)
  }
  return resolved.entry
}

/**
 * MOVE or COPY each path into `folder`, one after another, so two paths with
 * one name end as one done and one refused. A path inside another folder
 * given goes with that folder. A name already in the folder is
 * refused, looked up once and sent with `Overwrite: F` as the backstop.
 */
type ItemOutcome = 'already' | 'done' | Refused

/** Why `entry` cannot go to `to` in `folder` before anything is sent, or undefined. */
const blocked = (
  method: 'COPY' | 'MOVE',
  entry: FileEntry,
  folder: FileEntry,
  taken: ReadonlySet<string>
): ItemOutcome | undefined => {
  const verb = method === 'MOVE' ? 'moved' : 'copied'
  const to = [...folder.segments, entry.name]
  const inPlace = keyOf(to) === keyOf(entry.segments)
  if (method === 'MOVE' && inPlace) {
    return 'already'
  }
  if (entry.folder && isWithin(folder.segments, entry.segments)) {
    return { path: itemPath(entry), reason: `a folder cannot be ${verb} into itself` }
  }
  if (taken.has(entry.name)) {
    return {
      path: itemPath(entry),
      reason: inPlace
        ? 'that is the original itself, already in this folder'
        : `${displayPath(to)} already exists and is never replaced`,
    }
  }
}

/** One MOVE or COPY; a 412 from the server is a taken name like one seen in the listing. */
const transferOne = async (
  files: FilesClient,
  authorization: string,
  method: 'COPY' | 'MOVE',
  entry: FileEntry,
  folder: FileEntry
): Promise<ItemOutcome> => {
  const verb = method === 'MOVE' ? 'moved' : 'copied'
  const to = [...folder.segments, entry.name]
  const path = itemPath(entry)
  try {
    const outcome = await files.transfer(authorization, method, entry.segments, to, { folder: entry.folder })
    return outcome === 'done'
      ? 'done'
      : {
          path,
          reason: `the server ${verb} only part of this folder; list both places with list_files to see what is where`,
        }
  } catch (error) {
    if (!(error instanceof FilesError) || error.notSetUp) {
      throw error
    }
    return {
      path,
      reason: error.status === 412 ? `${displayPath(to)} already exists and is never replaced` : error.message,
    }
  }
}

/**
 * MOVE or COPY each path into `folder`, one after another, so two paths with
 * one name end as one done and one refused. A path inside another folder
 * given goes with that folder. A name already in the folder is
 * refused, looked up once and sent with `Overwrite: F` as the backstop.
 */
export const transferInto = async (
  files: FilesClient,
  authorization: string,
  method: 'COPY' | 'MOVE',
  paths: readonly string[],
  folder: FileEntry
): Promise<{ already: string[]; done: string[]; refused: Refused[] }> => {
  const taken = new Set((await files.list(authorization, folder.segments)).children.map((c) => c.name))
  const result = { already: [] as string[], done: [] as string[], refused: [] as Refused[] }
  const entries: FileEntry[] = []
  for (const path of paths) {
    const item = await resolveItem(files, authorization, path)
    if ('entry' in item) {
      entries.push(item.entry)
    } else {
      result.refused.push(item)
    }
  }
  for (const entry of topItems(entries)) {
    const outcome =
      blocked(method, entry, folder, taken) ?? (await transferOne(files, authorization, method, entry, folder))
    if (outcome === 'already') {
      result.already.push(itemPath(entry))
    } else if (outcome === 'done') {
      taken.add(entry.name)
      result.done.push(itemPath(entry))
    } else {
      result.refused.push(outcome)
    }
  }
  return result
}
