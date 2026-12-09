// copy_files — copy files and folders into a folder of the user's file
// storage, many in one call, keeping the originals. A folder is copied with
// everything in it. It never replaces anything: a name already in the folder
// (the original itself, when it is the same folder) is refused for that item
// alone, and a folder that does not exist refuses the whole batch.

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { filesFailure } from '../files/format.ts'
import { batchResult, folderPath, MAX_ITEMS, pathsSchema, targetFolder, transferInto } from '../files/organize.ts'
import { type FilesClient } from '../files/webdav.ts'
import { bearerAuthorization } from '../jmap/index.ts'
import { ACCOUNT_WRITE } from './annotations.ts'
import { type ToolResult } from './result.ts'

const copyFilesShape = {
  folder: z
    .string()
    .min(1)
    .describe(
      'The folder to copy them into, such as "/Shared", from the top of the user\'s files. It must already exist (if it does not, tell the user; do not make it unasked). Case does not need to match.'
    ),
  paths: pathsSchema('copy'),
}

export const copyFilesInput = z.object(copyFilesShape)

export type CopyFilesArgs = z.infer<typeof copyFilesInput>

export interface CopyFilesDeps {
  files: FilesClient
}

export const copyFiles = async (
  deps: CopyFilesDeps,
  ctx: { args: CopyFilesArgs; token: string }
): Promise<ToolResult> => {
  const authorization = bearerAuthorization(ctx.token)
  try {
    const folder = await targetFolder(deps.files, authorization, ctx.args.folder, 'copied')
    if ('content' in folder) {
      return folder
    }
    const into = folderPath(folder.segments)
    const { done, refused } = await transferInto(deps.files, authorization, 'COPY', ctx.args.paths, folder)
    return batchResult({ done, head: `Copied ${done.length} item(s) to ${into}`, notDone: 'Not copied', refused })
  } catch (error) {
    return filesFailure(error)
  }
}

export const registerCopyFiles = (server: McpServer, deps: CopyFilesDeps, getToken: () => string): void => {
  server.registerTool(
    'copy_files',
    {
      annotations: ACCOUNT_WRITE,
      description:
        `Copy files and folders into a folder of the user's file storage, up to ${MAX_ITEMS} in one call, keeping the originals where they are; a folder is copied with everything in it, and each copy keeps its name. ` +
        'Use it when the user asks for a copy ("copy the 2025 contracts to Shared"): pass every path at once, as list_files shows them, and the folder. ' +
        'The folder must already exist. When it does not, nothing is copied and the result lists the folders that are there: tell the user, and do not make the folder with create_folder unless they ask for it. It never replaces anything: an item whose name the folder already has, such as an earlier copy, is not copied and is reported. ' +
        'Returns how many were copied and names each item that was not, with why. ' +
        'To move instead of copy use move_files; to change a name use rename_file.',
      inputSchema: z.object(copyFilesShape),
      title: 'Copy files',
    },
    (args) => copyFiles(deps, { args: copyFilesInput.parse(args), token: getToken() })
  )
}
