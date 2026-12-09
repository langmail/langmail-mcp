// Resolve a path the agent gave to an entry that exists, a segment at a time:
// an exact name first, else the one name that matches ignoring case. A miss
// or an ambiguous match lists what is in the nearest folder that exists, so
// the next call can succeed without a separate list_files.

import { displayPath, segmentsOf } from './paths.ts'
import { type FileEntry, type FilesClient, FilesError } from './webdav.ts'

/** The most names a miss lists from the nearest folder. */
const MAX_LISTED = 30

export type Resolved = { entry: FileEntry; ok: true } | { message: string; ok: false }

const listing = (children: FileEntry[], folders = false): string => {
  if (children.length === 0) {
    return folders ? 'It holds no folders.' : 'It is empty.'
  }
  const names = children.map((c) => (c.folder ? `${c.name}/` : c.name)).sort((a, b) => a.localeCompare(b))
  const shown = names.slice(0, MAX_LISTED).join(', ')
  const more = names.length > MAX_LISTED ? `, and ${names.length - MAX_LISTED} more` : ''
  return `${folders ? 'Its folders' : 'It holds'}: ${shown}${more}.`
}

/** Why `name` matched nothing, or more than one name, in the folder at `at`. */
const miss = (
  name: string,
  at: readonly string[],
  children: FileEntry[],
  folded: FileEntry[],
  folders = false
): string => {
  const where = displayPath(at)
  if (folded.length > 1) {
    return `"${name}" matches more than one name in ${where}, which differ only in case: ${folded.map((c) => c.name).join(', ')}. Pass the exact name.`
  }
  return `Nothing named "${name}" is in ${where}. ${listing(folders ? children.filter((c) => c.folder) : children, folders)}`
}

/**
 * The entry at `path`. `folders`: a miss lists only the folders in the
 * nearest folder that exists, for a path that must name a folder.
 */
export const resolvePath = async (
  files: FilesClient,
  authorization: string,
  path: string,
  opts: { folders?: boolean } = {}
): Promise<Resolved> => {
  const wanted = segmentsOf(path)
  // Exact first: one request when the agent copied the path from a listing.
  try {
    return { entry: await files.entry(authorization, wanted), ok: true }
  } catch (error) {
    if (!(error instanceof FilesError && error.status === 404) || wanted.length === 0) {
      throw error
    }
  }
  let at: string[] = []
  let entry: FileEntry | undefined
  for (const [i, name] of wanted.entries()) {
    const { children } = await files.list(authorization, at)
    const exact = children.find((c) => c.name === name)
    const folded = children.filter((c) => c.name.toLowerCase() === name.toLowerCase())
    const match = exact ?? (folded.length === 1 ? folded[0] : undefined)
    const isLast = i === wanted.length - 1
    if (!(match && (isLast || match.folder))) {
      return {
        message: `${displayPath(wanted)} was not found. ${miss(name, at, children, folded, opts.folders)}`,
        ok: false,
      }
    }
    at = match.segments
    entry = match
  }
  return entry ? { entry, ok: true } : { message: `${displayPath(wanted)} was not found.`, ok: false }
}
