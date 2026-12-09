// rename_file — give a file or folder in the user's file storage a new name in
// the same folder. A MOVE with `Overwrite: F` after a look at the folder, so it
// never replaces an item that already has the new name.

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { filesFailure } from '../files/format.ts'
import { itemPath, keyOf } from '../files/organize.ts'
import { displayPath } from '../files/paths.ts'
import { resolvePath } from '../files/resolve.ts'
import { type FilesClient, FilesError } from '../files/webdav.ts'
import { nameProblem } from '../files/write.ts'
import { bearerAuthorization } from '../jmap/index.ts'
import { ACCOUNT_WRITE } from './annotations.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'

const renameFileShape = {
  name: z
    .string()
    .min(1)
    .describe(
      'The new name, such as "2025 Lease.pdf": one name with its extension, no folder. The item stays in its folder.'
    ),
  path: z
    .string()
    .min(1)
    .describe(
      'The file or folder to rename, such as "/Scans/scan001.pdf", as list_files shows it. Case does not need to match.'
    ),
}

export const renameFileInput = z.object(renameFileShape)

export type RenameFileArgs = z.infer<typeof renameFileInput>

export interface RenameFileDeps {
  files: FilesClient
}

export const renameFile = async (
  deps: RenameFileDeps,
  ctx: { args: RenameFileArgs; token: string }
): Promise<ToolResult> => {
  const { name } = ctx.args
  const problem = nameProblem(name)
  if (problem) {
    return errorResult(`${problem} Nothing was renamed. To put it in another folder use move_files.`)
  }
  const authorization = bearerAuthorization(ctx.token)
  try {
    const resolved = await resolvePath(deps.files, authorization, ctx.args.path)
    if (!resolved.ok) {
      return errorResult(`${resolved.message} Nothing was renamed.`)
    }
    const { entry } = resolved
    if (entry.segments.length === 0) {
      return errorResult('The top of the user’s files cannot be renamed. Nothing was renamed.')
    }
    const from = itemPath(entry)
    if (entry.name === name) {
      return textResult(`${from} already has that name. Nothing changed.`)
    }
    const parent = entry.segments.slice(0, -1)
    const to = [...parent, name]
    const shown = displayPath(to)
    const taken = `${shown} already exists. Nothing was renamed: rename_file never replaces anything. Pick another name, or ask the user.`
    const { children } = await deps.files.list(authorization, parent)
    if (children.some((c) => c.name === name && keyOf(c.segments) !== keyOf(entry.segments))) {
      return errorResult(taken)
    }
    try {
      const outcome = await deps.files.transfer(authorization, 'MOVE', entry.segments, to, { folder: entry.folder })
      if (outcome === 'partial') {
        return errorResult(
          `The server renamed only part of ${from}. List ${displayPath(parent)} with list_files to see what is where.`
        )
      }
    } catch (error) {
      if (error instanceof FilesError && error.status === 412) {
        return errorResult(taken)
      }
      throw error
    }
    return textResult(`Renamed ${from} to ${entry.folder ? `${shown}/` : shown}.`)
  } catch (error) {
    return filesFailure(error)
  }
}

export const registerRenameFile = (server: McpServer, deps: RenameFileDeps, getToken: () => string): void => {
  server.registerTool(
    'rename_file',
    {
      annotations: ACCOUNT_WRITE,
      description:
        "Rename a file or folder in the user's file storage; it stays in the same folder. " +
        'Use it when the user asks for a new name ("rename scan001.pdf to 2025 Lease.pdf", "call the Misc folder Old stuff"): pass the path, as list_files shows it, and the new name alone. ' +
        'It never replaces anything: when the folder already has an item with the new name, nothing is renamed and it says so. ' +
        'Returns the new path. To put files in another folder use move_files; to keep the original use copy_files.',
      inputSchema: z.object(renameFileShape),
      title: 'Rename file',
    },
    (args) => renameFile(deps, { args: renameFileInput.parse(args), token: getToken() })
  )
}
