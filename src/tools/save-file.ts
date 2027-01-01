// save_file — keep text the agent wrote (notes, a summary, a CSV) as a new
// file in the user's file storage. One conditional PUT (If-None-Match: *), so
// it never replaces a file that is already there: replace_file does that, as
// a destructive tool of its own. A file on the agent's disk goes through
// upload_files instead, so its bytes stay out of the conversation.

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { filesFailure } from '../files/format.ts'
import { displayPath } from '../files/paths.ts'
import { type FilesClient, MAX_FILE_BYTES, MAX_FILE_MB } from '../files/webdav.ts'
import { contentTypeFor, nameProblem, resolveFolder } from '../files/write.ts'
import { bearerAuthorization } from '../jmap/index.ts'
import { ACCOUNT_WRITE } from './annotations.ts'
import { ALL_TRANSFERS, type FileTransfers } from './delivery.ts'
import { formatSize } from './format.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'

const saveFileShape = {
  folder: z
    .string()
    .optional()
    .describe(
      'The folder to save into, such as "/Projects/Alpha" or "projects/alpha", from the top of the user\'s files; it must exist. Case does not need to match. Leave out for the top.'
    ),
  name: z
    .string()
    .min(1)
    .describe(
      'The new file\'s name with its extension, such as "notes.md" or "budget.csv". One name, no slashes; the extension sets the file type.'
    ),
  text: z
    .string()
    // Characters, a bound the bytes check below tightens; it keeps a huge argument from being encoded at all.
    .max(MAX_FILE_BYTES)
    .describe(`The file's contents, as text. Up to ${MAX_FILE_MB} MB.`),
}

export const saveFileInput = z.object(saveFileShape)

export type SaveFileArgs = z.infer<typeof saveFileInput>

export interface SaveFileDeps {
  files: FilesClient
}

export const saveFile = async (deps: SaveFileDeps, ctx: { args: SaveFileArgs; token: string }): Promise<ToolResult> => {
  const { args } = ctx
  const problem = nameProblem(args.name)
  if (problem) {
    return errorResult(`${problem} Nothing was saved.`)
  }
  const bytes = new TextEncoder().encode(args.text)
  if (bytes.length > MAX_FILE_BYTES) {
    return errorResult(
      `The text is ${formatSize(bytes.length)}, over the ${MAX_FILE_MB} MB a file can be. Nothing was saved.`
    )
  }
  const authorization = bearerAuthorization(ctx.token)
  try {
    const folder = await resolveFolder(deps.files, authorization, args.folder ?? '/')
    if (!folder.ok) {
      return errorResult(`${folder.message} Nothing was saved.`)
    }
    const segments = [...folder.folder.segments, args.name]
    const type = contentTypeFor(args.name, { text: true })
    await deps.files.write(authorization, segments, bytes, { condition: { create: true }, contentType: type })
    return textResult(`Saved ${displayPath(segments)} (${formatSize(bytes.length)}, ${type.split(';')[0]}).`)
  } catch (error) {
    return filesFailure(error)
  }
}

export const registerSaveFile = (
  server: McpServer,
  deps: SaveFileDeps,
  getToken: () => string,
  transfers: FileTransfers = ALL_TRANSFERS
): void => {
  server.registerTool(
    'save_file',
    {
      annotations: ACCOUNT_WRITE,
      description:
        "Save text you wrote, such as notes, a summary or a CSV, as a new file in a folder of the user's file storage. " +
        'It never replaces a file: when the name is taken, nothing is saved and the result says so; then ask the user, and use replace_file only if they want the old file replaced. ' +
        'Make a missing folder with create_folder first. ' +
        (transfers.uploads
          ? 'For a file on your own disk (a PDF, a scan, a photo) use upload_files instead, so its bytes never pass through the conversation. '
          : '') +
        'The result is the saved path, size and type.',
      inputSchema: z.object(saveFileShape),
      title: 'Save file',
    },
    (args) => saveFile(deps, { args: saveFileInput.parse(args), token: getToken() })
  )
}
