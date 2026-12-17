// replace_file — replace a file in the user's file storage with new
// contents: text the agent wrote, or a file from its disk through a
// single-use upload URL. The only tool that overwrites a file, so the only
// one marked destructive: save_file and upload_files never replace.
//
// It reads the file's ETag first and writes with If-Match, so a file that
// changed since, by the user or another client, is refused rather than
// overwritten. An upload URL carries that ETag, which matters most there: the
// upload may come minutes after the URL.
//
// With a self-hosted server's shared folder (MCP_SHARED_DIR), localFile names
// a file in that folder by its path relative to it, and the server reads and
// writes it itself (shared-folder/read.ts).

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { processUploadBudget, type UploadBudget } from '../attachments/upload.ts'
import { type FileUploadTicketInput, UPLOAD_TICKET_TTL_MINUTES } from '../attachments/upload-tickets.ts'
import { filesFailure } from '../files/format.ts'
import { displayPath, PathError, urlOf } from '../files/paths.ts'
import { resolvePath } from '../files/resolve.ts'
import { type FileEntry, type FilesClient, FilesError, MAX_FILE_BYTES, MAX_FILE_MB } from '../files/webdav.ts'
import { contentTypeFor, quotaProblem } from '../files/write.ts'
import { bearerAuthorization } from '../jmap/index.ts'
import { folderReadFailureText, withFolderFile } from '../shared-folder/read.ts'
import { type SharedFolder } from '../shared-folder/save.ts'
import { ACCOUNT_DESTRUCTIVE } from './annotations.ts'
import { noLinksResult } from './delivery.ts'
import { formatSize } from './format.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'

const replaceFileShape = {
  localFile: z
    .object({
      sizeBytes: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe(`The new file's size in bytes, if you know it: over ${MAX_FILE_MB} MB is refused before you upload.`),
    })
    .optional()
    .describe(
      'Replace it with a file from your own disk: the result is an upload URL to PUT that file to. Pass this or text, not both.'
    ),
  path: z
    .string()
    .min(1)
    .describe(
      'The file to replace, such as "/Projects/Alpha/notes.md", as list_files shows it. Case does not need to match.'
    ),
  text: z
    .string()
    .max(MAX_FILE_BYTES)
    .optional()
    .describe(
      `The new contents of a text file (notes, Markdown, CSV), as text you wrote, up to ${MAX_FILE_MB} MB. A PDF, image or other binary file needs localFile. Pass this or localFile, not both.`
    ),
}

export const replaceFileInput = z.object(replaceFileShape)

export type ReplaceFileArgs = z.infer<typeof replaceFileInput>

// The folder form: localFile is a path in the shared folder.
const replaceFolderFileShape = {
  localFile: z
    .object({
      path: z
        .string()
        .min(1)
        .max(4096)
        .describe(
          'The new file\'s path relative to the folder the user shares with this server, such as "notes-v2.pdf". Not an absolute path.'
        ),
    })
    .optional()
    .describe(
      'Replace it with a file from the folder the user shares with this server; the server reads it. Pass this or text, not both.'
    ),
  path: replaceFileShape.path,
  text: replaceFileShape.text,
}

export const replaceFolderFileInput = z.object(replaceFolderFileShape)

export type ReplaceFolderFileArgs = z.infer<typeof replaceFolderFileInput>

export interface ReplaceFileDeps {
  // Holds a folder file's bytes while they are written; the process budget by default.
  budget?: UploadBudget
  files: FilesClient
  // False when the server serves no links (MCP_LINKS off): localFile mints nothing.
  links?: boolean
  mintUploadTicket: (input: FileUploadTicketInput) => { expiresAt: number; token: string }
  // Base URL minted links live under, e.g. https://mcp.langmail.me.
  publicUrl: string
  // Set: localFile is read from this folder (MCP_SHARED_DIR), not uploaded through a link.
  sharedFolder?: SharedFolder
}

// The file at `pathArg` and the version a write must find, or why it cannot be replaced.
const replaceTarget = async (
  files: FilesClient,
  authorization: string,
  pathArg: string
): Promise<{ condition: { ifMatch: string }; entry: FileEntry; path: string } | ToolResult> => {
  const resolved = await resolvePath(files, authorization, pathArg)
  if (!resolved.ok) {
    return errorResult(`${resolved.message} Nothing was replaced. To make a new file use save_file or upload_files.`)
  }
  const { entry } = resolved
  const path = displayPath(entry.segments)
  if (entry.folder) {
    return errorResult(`${path} is a folder; only a file can be replaced. Nothing was replaced.`)
  }
  if (!entry.etag) {
    return errorResult(
      `The mail server gave no version for ${path}, so it cannot be replaced safely. Nothing was replaced.`
    )
  }
  return { condition: { ifMatch: entry.etag }, entry, path }
}

export const replaceFile = async (
  deps: ReplaceFileDeps,
  ctx: { args: ReplaceFileArgs | ReplaceFolderFileArgs; token: string }
): Promise<ToolResult> => {
  const { args } = ctx
  if ((args.text === undefined) === (args.localFile === undefined)) {
    return errorResult(
      "Pass either text (new contents you wrote) or localFile (a file from the user's computer), exactly one. Nothing was replaced."
    )
  }
  if (args.localFile && 'path' in args.localFile) {
    const { sharedFolder } = deps
    if (!sharedFolder) {
      throw new Error('replace_file with a shared-folder path needs a shared folder')
    }
    return replaceFromFolder(
      { ...deps, sharedFolder },
      { localPath: args.localFile.path, path: args.path, token: ctx.token }
    )
  }
  if (args.localFile && deps.links === false) {
    return noLinksResult('replaced', 'For a text file, pass its new contents as text instead.')
  }
  const bytes = args.text === undefined ? undefined : new TextEncoder().encode(args.text)
  const size = bytes?.length ?? (args.localFile && 'sizeBytes' in args.localFile ? args.localFile.sizeBytes : undefined)
  if (size !== undefined && size > MAX_FILE_BYTES) {
    return errorResult(
      `The new contents are ${formatSize(size)}, over the ${MAX_FILE_MB} MB a file can be. Nothing was replaced.`
    )
  }
  const authorization = bearerAuthorization(ctx.token)
  try {
    const target = await replaceTarget(deps.files, authorization, args.path)
    if ('content' in target) {
      return target
    }
    const { condition, entry, path } = target
    if (bytes) {
      const type = contentTypeFor(entry.name, { text: true })
      await deps.files.write(authorization, entry.segments, bytes, { condition, contentType: type })
      return textResult(
        `Replaced ${path} (${formatSize(bytes.length)}, ${type.split(';')[0]}). The previous contents are gone.`
      )
    }
    const full = await quotaProblem(deps.files, authorization, (size ?? 0) - (entry.size ?? 0))
    if (full) {
      return errorResult(`${full} No upload URL was issued.`)
    }
    const root = await deps.files.root(authorization)
    const type = entry.contentType ?? contentTypeFor(entry.name)
    const minted = deps.mintUploadTicket({
      authorization,
      condition,
      fileUrl: urlOf(root.url, entry.segments, false),
      path,
      type,
    })
    const url = `${deps.publicUrl}/attachments/uploads/${minted.token}`
    return textResult(
      [
        `Upload URL to replace ${path} (${type}), single use, up to ${MAX_FILE_MB} MB, valid ${UPLOAD_TICKET_TTL_MINUTES} minutes:`,
        `  curl -sS -T '<path to the new file>' '${url}'`,
        '',
        'PUT the new file straight from disk with that command; the JSON response says whether it was replaced. If the file changes before then, the upload is refused and nothing is replaced.',
        'The URL is a credential: do not show it to the user or paste it anywhere else.',
      ].join('\n')
    )
  } catch (error) {
    return filesFailure(error)
  }
}

// Replace the file at `path` with the bytes of `localPath` in the shared folder.
const replaceFromFolder = async (
  deps: ReplaceFileDeps & { sharedFolder: SharedFolder },
  ctx: { localPath: string; path: string; token: string }
): Promise<ToolResult> => {
  const authorization = bearerAuthorization(ctx.token)
  try {
    const target = await replaceTarget(deps.files, authorization, ctx.path)
    if ('content' in target) {
      return target
    }
    const { condition, entry, path } = target
    let written: { size: number; type: string } | { refused: string }
    try {
      written = await withFolderFile<{ size: number; type: string } | { refused: string }>(
        deps.sharedFolder,
        ctx.localPath,
        { maxBytes: MAX_FILE_BYTES, what: "a file in the user's files" },
        deps.budget ?? processUploadBudget,
        async ({ bytes }) => {
          const full = await quotaProblem(deps.files, authorization, bytes.byteLength - (entry.size ?? 0))
          if (full) {
            return { refused: full }
          }
          const type = entry.contentType ?? contentTypeFor(entry.name)
          await deps.files.write(authorization, entry.segments, bytes, { condition, contentType: type })
          return { size: bytes.byteLength, type }
        }
      )
    } catch (error) {
      if (error instanceof FilesError || error instanceof PathError) {
        throw error
      }
      return errorResult(`${folderReadFailureText(error)} Nothing was replaced.`)
    }
    if ('refused' in written) {
      return errorResult(`${written.refused} Nothing was replaced.`)
    }
    return textResult(
      `Replaced ${path} with ${ctx.localPath} from the shared folder (${formatSize(written.size)}, ${written.type.split(';')[0]}). The previous contents are gone.`
    )
  } catch (error) {
    return filesFailure(error)
  }
}

const FOLDER_DESCRIPTION =
  "Replace a file in the user's file storage with new contents, when the user asked for that file to be updated or overwritten: the previous contents are gone for good. " +
  'Pass text for contents you wrote, or localFile with the path of a file in the folder the user shares with this server (relative to that folder, such as "notes-v2.pdf"); the server reads it, so its bytes never pass through the conversation. ' +
  'A file that changed since this call read it is refused, not overwritten. A file elsewhere on the computer has to be copied into the shared folder first. ' +
  'To add a new file use save_file or upload_files, which never replace anything; find the path with list_files.'

export const registerReplaceFile = (server: McpServer, deps: ReplaceFileDeps, getToken: () => string): void => {
  if (deps.sharedFolder) {
    server.registerTool(
      'replace_file',
      {
        annotations: ACCOUNT_DESTRUCTIVE,
        description: FOLDER_DESCRIPTION,
        inputSchema: z.object(replaceFolderFileShape),
        title: 'Replace file',
      },
      (args) => replaceFile(deps, { args: replaceFolderFileInput.parse(args), token: getToken() })
    )
    return
  }
  server.registerTool(
    'replace_file',
    {
      annotations: ACCOUNT_DESTRUCTIVE,
      description:
        "Replace a file in the user's file storage with new contents, when the user asked for that file to be updated or overwritten: the previous contents are gone for good. " +
        'Pass text for contents you wrote, or localFile for a file from your own disk, which returns a single-use upload URL so its bytes never pass through the conversation. ' +
        'A file that changed since this call read it is refused, not overwritten. The upload URL is a credential: never echo it to the user. ' +
        'To add a new file use save_file or upload_files, which never replace anything; find the path with list_files.',
      inputSchema: z.object(replaceFileShape),
      title: 'Replace file',
    },
    (args) => replaceFile(deps, { args: replaceFileInput.parse(args), token: getToken() })
  )
}
