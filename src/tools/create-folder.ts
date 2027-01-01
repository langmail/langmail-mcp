// create_folder — make a folder in the user's file storage, with every
// missing folder above it ("Projects/Alpha" when there is no Projects yet).
// A folder that is already there, in any case, is used as it is: asking for
// one that exists changes nothing and says so.

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { filesFailure } from '../files/format.ts'
import { displayPath, segmentsOf } from '../files/paths.ts'
import { type FileEntry, type FilesClient } from '../files/webdav.ts'
import { nameProblem } from '../files/write.ts'
import { bearerAuthorization } from '../jmap/index.ts'
import { ACCOUNT_WRITE } from './annotations.ts'
import { ALL_TRANSFERS, type FileTransfers } from './delivery.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'

const createFolderShape = {
  path: z
    .string()
    .min(1)
    .describe(
      'The folder to make, such as "/Projects/Alpha", from the top of the user\'s files. Folders on the path that are missing are made too; ones that exist are used whatever their case.'
    ),
}

export const createFolderInput = z.object(createFolderShape)

export type CreateFolderArgs = z.infer<typeof createFolderInput>

export interface CreateFolderDeps {
  files: FilesClient
}

const folderPath = (segments: readonly string[]): string => `${displayPath(segments)}/`

/** The existing child named `name`: exact, else the one that matches ignoring case. */
const existing = (children: FileEntry[], name: string): FileEntry | FileEntry[] | undefined => {
  const exact = children.find((c) => c.name === name)
  if (exact) {
    return exact
  }
  const folded = children.filter((c) => c.name.toLowerCase() === name.toLowerCase())
  if (folded.length > 1) {
    return folded
  }
  return folded[0]
}

/** The folders to walk, or the refusal for a path that cannot be made. */
const wantedSegments = (path: string): string[] | ToolResult => {
  let wanted: string[]
  try {
    wanted = segmentsOf(path)
  } catch (error) {
    return filesFailure(error)
  }
  if (wanted.length === 0) {
    return errorResult('The top of the user\'s files always exists. Name the folder to make, such as "/Projects".')
  }
  const problem = wanted.map(nameProblem).find((p) => p !== undefined)
  return problem ? errorResult(`${problem} Nothing was created.`) : wanted
}

/** What the walk to `at` made: nothing, the folder alone, or it and folders above it. */
const createdResult = (at: readonly string[], created: string[]): ToolResult => {
  if (created.length === 0) {
    return textResult(`${folderPath(at)} already exists. Nothing changed.`)
  }
  if (created.length === 1) {
    return textResult(`Created ${folderPath(at)}.`)
  }
  return textResult(`Created ${folderPath(at)}. New folder(s): ${created.join(', ')}.`)
}

export const createFolder = async (
  deps: CreateFolderDeps,
  ctx: { args: CreateFolderArgs; token: string }
): Promise<ToolResult> => {
  const wanted = wantedSegments(ctx.args.path)
  if (!Array.isArray(wanted)) {
    return wanted
  }
  const authorization = bearerAuthorization(ctx.token)
  const created: string[] = []
  let at: string[] = []
  try {
    for (const name of wanted) {
      // Below a folder this call made, nothing exists yet: no listing needed.
      const match = created.length > 0 ? undefined : existing((await deps.files.list(authorization, at)).children, name)
      if (Array.isArray(match)) {
        return errorResult(
          `"${name}" matches more than one name in ${displayPath(at)}, which differ only in case: ${match.map((c) => c.name).join(', ')}. Pass the exact name. Nothing was created.`
        )
      }
      if (match && !match.folder) {
        return errorResult(`${displayPath(match.segments)} is a file, so no folder can go there. Nothing was created.`)
      }
      if (match) {
        at = match.segments
        continue
      }
      at = [...at, name]
      if (await deps.files.mkcol(authorization, at)) {
        created.push(folderPath(at))
        continue
      }
      // Something appeared there meanwhile: as good when it is a folder.
      if (!(await deps.files.entry(authorization, at)).folder) {
        return errorResult(`${displayPath(at)} is a file, so no folder can go there. Nothing was created.`)
      }
    }
  } catch (error) {
    const failed = filesFailure(error)
    if (created.length === 0) {
      return failed
    }
    return errorResult(`Created ${created.join(', ')}, then stopped: ${failed.content[0]?.text ?? ''}`)
  }
  return createdResult(at, created)
}

export const registerCreateFolder = (
  server: McpServer,
  deps: CreateFolderDeps,
  getToken: () => string,
  transfers: FileTransfers = ALL_TRANSFERS
): void => {
  server.registerTool(
    'create_folder',
    {
      annotations: ACCOUNT_WRITE,
      description:
        'Make a folder in the user\'s file storage, such as "/Projects/Alpha", together with any missing folder above it. ' +
        `Use it when the user asks for a new folder, or before ${transfers.uploads ? 'save_file or upload_files' : 'save_file'} when the folder they named does not exist yet. ` +
        'The result names the folders that were new; a folder that already exists changes nothing, so it is safe to call again. ' +
        'To see which folders exist use list_files.',
      inputSchema: z.object(createFolderShape),
      title: 'Create folder',
    },
    (args) => createFolder(deps, { args: createFolderInput.parse(args), token: getToken() })
  )
}
