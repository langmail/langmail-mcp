// move_files — put files and folders into another folder of the user's file
// storage, many in one call, each keeping its name. A folder moves with
// everything in it. It never replaces anything: a name already in the folder
// is refused for that item alone, and a folder that does not exist refuses
// the whole batch, so a typo never becomes a new folder.

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { filesFailure } from '../files/format.ts'
import { batchResult, folderPath, MAX_ITEMS, pathsSchema, targetFolder, transferInto } from '../files/organize.ts'
import { type FilesClient } from '../files/webdav.ts'
import { bearerAuthorization } from '../jmap/index.ts'
import { ACCOUNT_WRITE } from './annotations.ts'
import { type ToolResult } from './result.ts'

const moveFilesShape = {
  folder: z
    .string()
    .min(1)
    .describe(
      'The folder to move them into, such as "/Taxes/2025", from the top of the user\'s files. It must already exist (if it does not, tell the user; do not make it unasked). Case does not need to match.'
    ),
  paths: pathsSchema('move'),
}

export const moveFilesInput = z.object(moveFilesShape)

export type MoveFilesArgs = z.infer<typeof moveFilesInput>

export interface MoveFilesDeps {
  files: FilesClient
}

export const moveFiles = async (
  deps: MoveFilesDeps,
  ctx: { args: MoveFilesArgs; token: string }
): Promise<ToolResult> => {
  const authorization = bearerAuthorization(ctx.token)
  try {
    const folder = await targetFolder(deps.files, authorization, ctx.args.folder, 'moved')
    if ('content' in folder) {
      return folder
    }
    const into = folderPath(folder.segments)
    const { already, done, refused } = await transferInto(deps.files, authorization, 'MOVE', ctx.args.paths, folder)
    return batchResult({
      already,
      done,
      head: `Moved ${done.length} item(s) to ${into}`,
      notDone: 'Not moved',
      refused,
    })
  } catch (error) {
    return filesFailure(error)
  }
}

export const registerMoveFiles = (server: McpServer, deps: MoveFilesDeps, getToken: () => string): void => {
  server.registerTool(
    'move_files',
    {
      annotations: ACCOUNT_WRITE,
      description:
        `Move files and folders into another folder of the user's file storage, up to ${MAX_ITEMS} in one call, each keeping its name; a folder moves with everything in it. For email messages use move_emails. ` +
        'Use it when the user asks to put files somewhere ("put my 2025 receipts in Taxes/2025"): pass every path at once, as list_files shows them, and the folder. ' +
        'The folder must already exist. When it does not, nothing is moved and the result lists the folders that are there: tell the user, and do not make the folder with create_folder unless they ask for it. It never replaces anything: an item whose name the folder already has is left where it is and reported. ' +
        'Returns how many moved and names each item that did not, with why; an item already in the folder is reported as such, so calling it again is safe. ' +
        'To keep the originals use copy_files; to change a name in place use rename_file; to make a folder the user asked for use create_folder.',
      inputSchema: z.object(moveFilesShape),
      title: 'Move files',
    },
    (args) => moveFiles(deps, { args: moveFilesInput.parse(args), token: getToken() })
  )
}
