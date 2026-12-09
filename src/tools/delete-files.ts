// delete_files — delete files and folders from the user's file storage, for
// good: Stalwart keeps no trash. Deleting is a preview first, in this same
// tool. A call without a confirmation code deletes nothing: it walks each item
// (a folder with Depth 1 PROPFINDs, since Stalwart refuses Depth infinity),
// shows its file count, folder count and size, and mints a code bound to the
// paths asked for and to every entry it saw, with its ETag. Only a call with
// that code deletes.
//
// A folder's ETag stays the same when something inside it changes, so the
// code binds the whole tree, not the folder: the confirming call walks it
// again and deletes nothing when anything differs, returning a fresh preview.
// In a batch, each folder is walked once more right before its DELETE,
// and the batch stops at the first one that changed; a file is deleted with
// If-Match on the ETag the check saw.

import { createHash } from 'node:crypto'
import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { DELETE_CODE_TTL_MINUTES, type DeleteCodeStore } from '../files/delete-codes.ts'
import { filesFailure } from '../files/format.ts'
import {
  batchResult,
  itemPath,
  keyOf,
  MAX_ITEMS,
  pathsSchema,
  type Refused,
  resolveItem,
  topItems,
} from '../files/organize.ts'
import { type FileEntry, type FilesClient, FilesError } from '../files/webdav.ts'
import { bearerAuthorization } from '../jmap/index.ts'
import { ACCOUNT_DESTRUCTIVE } from './annotations.ts'
import { formatSize } from './format.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'

/** The most folders and entries one call walks, across all its items. */
export const MAX_WALKED_FOLDERS = 200
export const MAX_WALKED_ENTRIES = 5000

const deleteFilesShape = {
  confirmation: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe(
      "The code from this tool's preview, passed only after the user said yes to that preview. Leave out to get the preview; nothing is deleted without it."
    ),
  paths: pathsSchema('delete'),
}

export const deleteFilesInput = z.object(deleteFilesShape)

export type DeleteFilesArgs = z.infer<typeof deleteFilesInput>

/** What a code is bound to: the request, and each item's tree. */
export interface DeleteBinding {
  items: Map<string, string>
  request: string
}

export interface DeleteFilesDeps {
  codes: DeleteCodeStore<DeleteBinding>
  files: FilesClient
}

interface Walked {
  bytes: number
  entry: FileEntry
  files: number
  /** A hash of every entry in the item's tree, with its ETag, size and last change. */
  fingerprint: string
  folders: number
}

interface Preview {
  items: Walked[]
  refused: Refused[]
  /** A hash of the paths asked for and what each resolved to. */
  request: string
}

class TooLarge extends Error {
  readonly path: string
  constructor(path: string) {
    super(path)
    this.path = path
  }
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

const lineOf = (e: FileEntry): string =>
  [keyOf(e.segments), e.folder ? 'd' : 'f', e.etag ?? '', e.size ?? '', e.modified ?? ''].join('|')

/** Walks `entry`'s tree, a folder at a time, within `budget`. */
const walk = async (
  files: FilesClient,
  authorization: string,
  entry: FileEntry,
  budget: { entries: number; folders: number }
): Promise<Walked> => {
  const lines = [lineOf(entry)]
  const walked: Walked = { bytes: 0, entry, files: 0, fingerprint: '', folders: 0 }
  if (!entry.folder) {
    walked.files = 1
    walked.bytes = entry.size ?? 0
  }
  const queue = entry.folder ? [entry.segments] : []
  for (let next = queue.shift(); next; next = queue.shift()) {
    budget.folders -= 1
    if (budget.folders < 0) {
      throw new TooLarge(itemPath(entry))
    }
    const listed = await files.list(authorization, next)
    if (next === entry.segments) {
      // The item's own line from what the server says now: a folder replaced by a file shows.
      lines[0] = lineOf(listed.folder)
    }
    for (const child of listed.children) {
      budget.entries -= 1
      if (budget.entries < 0) {
        throw new TooLarge(itemPath(entry))
      }
      lines.push(lineOf(child))
      if (child.folder) {
        walked.folders += 1
        queue.push(child.segments)
      } else {
        walked.files += 1
        walked.bytes += child.size ?? 0
      }
    }
  }
  walked.fingerprint = sha256(lines.sort().join('\n'))
  return walked
}

const freshBudget = () => ({ entries: MAX_WALKED_ENTRIES, folders: MAX_WALKED_FOLDERS })

const preview = async (files: FilesClient, authorization: string, paths: readonly string[]): Promise<Preview> => {
  const refused: Refused[] = []
  const found: FileEntry[] = []
  for (const path of paths) {
    const item = await resolveItem(files, authorization, path)
    if ('entry' in item) {
      found.push(item.entry)
    } else {
      refused.push(item)
    }
  }
  // An item inside another one asked for goes with it.
  const top = topItems(found)
  const budget = freshBudget()
  const items: Walked[] = []
  for (const entry of top) {
    items.push(await walk(files, authorization, entry, budget))
  }
  const request = sha256(
    JSON.stringify({
      found: top.map((e) => keyOf(e.segments)).sort(),
      refused: refused.map((r) => r.path).sort(),
    })
  )
  return { items, refused, request }
}

const counts = (files: number, folders: number, bytes: number): string =>
  `${files} file(s), ${folders} folder(s), ${formatSize(bytes)}`

const itemLine = (w: Walked): string =>
  w.entry.folder
    ? `- ${itemPath(w.entry)} · folder with ${counts(w.files, w.folders, w.bytes)}`
    : `- ${itemPath(w.entry)} · file · ${formatSize(w.bytes)}`

const total = (items: Walked[]) => ({
  bytes: items.reduce((n, w) => n + w.bytes, 0),
  files: items.reduce((n, w) => n + w.files, 0),
  // The items' own folders count too.
  folders: items.reduce((n, w) => n + w.folders + (w.entry.folder ? 1 : 0), 0),
})

/** The preview text, with a new code; `why` leads it when a confirmation was refused. */
const previewResult = (deps: DeleteFilesDeps, principal: string, p: Preview, why?: string): ToolResult => {
  const notFound =
    p.refused.length > 0
      ? `Not found or not deletable (${p.refused.length}): ${p.refused.map((r) => `${r.path} (${r.reason})`).join('; ')}.`
      : undefined
  if (p.items.length === 0) {
    return errorResult([why, 'Nothing to delete, and nothing was deleted.', notFound].filter(Boolean).join('\n'))
  }
  const code = deps.codes.mint(principal, {
    items: new Map(p.items.map((w) => [keyOf(w.entry.segments), w.fingerprint])),
    request: p.request,
  })
  const t = total(p.items)
  const lines = [
    ...(why ? [why] : []),
    "Nothing was deleted yet. Deleting these removes them for good: the user's files have no trash, and nothing can bring them back.",
    ...p.items.map(itemLine),
    `Total: ${counts(t.files, t.folders, t.bytes)}.`,
    ...(notFound ? [notFound] : []),
    `Show the user this list, tell them the delete cannot be undone, and ask whether to go ahead. Only after they say yes, call delete_files again with the same paths and confirmation "${code}". The code works once, for ${DELETE_CODE_TTL_MINUTES} minutes; if anything here changes before then, nothing is deleted and a new preview comes back.`,
  ]
  const text = lines.join('\n')
  return why ? errorResult(text) : textResult(text)
}

const sameItems = (p: Preview, binding: DeleteBinding): boolean =>
  p.request === binding.request &&
  p.items.length === binding.items.size &&
  p.items.every((w) => binding.items.get(keyOf(w.entry.segments)) === w.fingerprint)

/** Whether the folder's tree, walked again now, is still the one the code was given for. */
const unchanged = async (
  files: FilesClient,
  authorization: string,
  entry: FileEntry,
  fingerprint: string | undefined
): Promise<boolean> => {
  try {
    return (await walk(files, authorization, entry, freshBudget())).fingerprint === fingerprint
  } catch (error) {
    if (error instanceof TooLarge || error instanceof FilesError) {
      return false
    }
    throw error
  }
}

/** One DELETE: 'done', 'changed' (stop the batch), or why it was not deleted. */
const deleteOne = async (
  files: FilesClient,
  authorization: string,
  entry: FileEntry
): Promise<'changed' | 'done' | Refused> => {
  const path = itemPath(entry)
  try {
    const outcome = await files.remove(authorization, entry.segments, {
      folder: entry.folder,
      ifMatch: entry.folder ? undefined : entry.etag,
    })
    return outcome === 'done'
      ? 'done'
      : { path, reason: 'the server deleted only part of this folder; list it with list_files to see what is left' }
  } catch (error) {
    if (!(error instanceof FilesError) || error.notSetUp) {
      throw error
    }
    return error.status === 412 ? 'changed' : { path, reason: error.message }
  }
}

const deleteConfirmed = async (
  deps: DeleteFilesDeps,
  authorization: string,
  p: Preview,
  binding: DeleteBinding
): Promise<ToolResult> => {
  const done: Walked[] = []
  const refused: Refused[] = [...p.refused]
  let stopped: string | undefined
  for (const checked of p.items) {
    const { entry } = checked
    // Walked again right before its DELETE when other items were walked
    // since: the folder's own ETag would not show a change inside it.
    const recheck = entry.folder && p.items.length > 1
    const outcome =
      recheck && !(await unchanged(deps.files, authorization, entry, binding.items.get(keyOf(entry.segments))))
        ? 'changed'
        : await deleteOne(deps.files, authorization, entry)
    if (outcome === 'changed') {
      stopped = itemPath(entry)
      break
    }
    if (outcome === 'done') {
      done.push(checked)
    } else {
      refused.push(outcome)
    }
  }
  const t = total(done)
  const tail = stopped
    ? `Stopped at ${stopped}: it changed after the confirmation was checked, so it and the items after it were not deleted. Tell the user, and preview what is left again with delete_files.`
    : undefined
  return batchResult({
    done: done.map((w) => itemPath(w.entry)),
    head: `Deleted ${done.length} item(s) for good (${counts(t.files, t.folders, t.bytes)})`,
    notDone: 'Not deleted',
    refused,
    tail,
  })
}

export const deleteFiles = async (
  deps: DeleteFilesDeps,
  ctx: { args: DeleteFilesArgs; principal: string; token: string }
): Promise<ToolResult> => {
  const authorization = bearerAuthorization(ctx.token)
  const { confirmation, paths } = ctx.args
  try {
    const binding = confirmation === undefined ? undefined : deps.codes.take(confirmation, ctx.principal)
    const current = await preview(deps.files, authorization, paths)
    if (confirmation === undefined) {
      return previewResult(deps, ctx.principal, current)
    }
    if (!binding) {
      return previewResult(
        deps,
        ctx.principal,
        current,
        `The confirmation code "${confirmation}" is unknown, used or expired, so nothing was deleted. Here is a new preview: ask the user again.`
      )
    }
    if (!sameItems(current, binding)) {
      return previewResult(
        deps,
        ctx.principal,
        current,
        'These paths are not the ones the code was given for, or something in them changed since the preview, so nothing was deleted. Here is a new preview: show it to the user and ask again.'
      )
    }
    return await deleteConfirmed(deps, authorization, current, binding)
  } catch (error) {
    if (error instanceof TooLarge) {
      return errorResult(
        `${error.path} holds more than ${MAX_WALKED_FOLDERS} folders or ${MAX_WALKED_ENTRIES} items, too many to preview in one call. Nothing was deleted. List it with list_files and delete what is inside it in smaller calls first.`
      )
    }
    return filesFailure(error)
  }
}

export const registerDeleteFiles = (
  server: McpServer,
  deps: DeleteFilesDeps,
  getContext: () => { principal: string; token: string }
): void => {
  server.registerTool(
    'delete_files',
    {
      annotations: ACCOUNT_DESTRUCTIVE,
      description:
        `Delete files and folders from the user's file storage for good, up to ${MAX_ITEMS} in one call; a folder goes with everything in it. There is no trash: nothing deleted can be brought back. For email messages use trash_emails. ` +
        'Use it only when the user asks to delete or remove files. It works in two calls. First pass the paths alone, as list_files shows them: nothing is deleted, and the result lists each item with its file count, folder count and size, and a confirmation code. ' +
        'Show the user that list, tell them the delete cannot be undone, and ask. Only after they say yes, call it again with the same paths and the code; if anything changed since the preview, nothing is deleted and a new preview comes back. ' +
        'Returns what was deleted and names each item that was not, with why. To tidy files without deleting them use move_files.',
      inputSchema: z.object(deleteFilesShape),
      title: 'Delete files',
    },
    (args) => {
      const { principal, token } = getContext()
      return deleteFiles(deps, { args: deleteFilesInput.parse(args), principal, token })
    }
  )
}
