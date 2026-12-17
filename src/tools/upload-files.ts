// upload_files — single-use upload URLs that put files from the agent's disk
// into a folder of the user's file storage. The bytes go the agent's disk →
// MCP server → Stalwart's WebDAV via PUT /attachments/uploads/:token, never
// through the model context. Each URL is bound at mint time to one new path
// and to If-None-Match: *, so it can only create that file.
//
// What can be checked before the upload is checked here, per file: the name,
// a file already at the path, the size limit; and for the files whose size
// is given, whether they fit in the user's storage together, so a full
// account is refused before anything is sent.
//
// With a self-hosted server's shared folder (MCP_SHARED_DIR) the tool takes
// each file's path relative to that folder instead, reads it there and writes
// it itself, under the same checks (shared-folder/read.ts).

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { processUploadBudget, type UploadBudget } from '../attachments/upload.ts'
import { type FileUploadTicketInput, UPLOAD_TICKET_TTL_MINUTES } from '../attachments/upload-tickets.ts'
import { filesFailure } from '../files/format.ts'
import { displayPath, PathError, urlOf } from '../files/paths.ts'
import { type FilesClient, FilesError, MAX_FILE_BYTES, MAX_FILE_MB, unansweredWrite } from '../files/webdav.ts'
import { contentTypeFor, nameProblem, quotaProblem, resolveFolder } from '../files/write.ts'
import { bearerAuthorization } from '../jmap/index.ts'
import { folderPathRefusal, folderReadFailureText, withFolderFile } from '../shared-folder/read.ts'
import { type SharedFolder } from '../shared-folder/save.ts'
import { ACCOUNT_WRITE } from './annotations.ts'
import { noLinksResult } from './delivery.ts'
import { formatSize } from './format.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'

const MAX_UPLOADS = 10

const MEDIA_TYPE_RE = /^[\w.+-]+\/[\w.+-]+$/u
const PATH_SEPARATOR_RE = /[/\\]/u

const fileSchema = z.object({
  mimeType: z
    .string()
    .max(255)
    // It becomes the file's Content-Type, so refuse anything that is not
    // `type/subtype` before a URL is spent on it.
    .regex(MEDIA_TYPE_RE, 'Expected a media type such as "application/pdf".')
    .optional()
    .describe('Media type, e.g. "application/pdf". Guessed from the name\'s extension when omitted.'),
  name: z
    .string()
    .min(1)
    .describe('The name the file gets in the folder, with its extension, such as "scan.pdf". One name, no slashes.'),
  sizeBytes: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe(
      `The file's size in bytes, if you know it: a file over ${MAX_FILE_MB} MB, or one the user's storage has no room for, is refused before you upload.`
    ),
})

const uploadFilesShape = {
  files: z
    .array(fileSchema)
    .min(1)
    .max(MAX_UPLOADS)
    .describe(`The local files to upload, at most ${MAX_UPLOADS} per call. Each gets its own URL.`),
  folder: z
    .string()
    .optional()
    .describe(
      'The folder they go into, such as "/Scans" or "scans", from the top of the user\'s files; it must exist. Case does not need to match. Leave out for the top.'
    ),
}

export const uploadFilesInput = z.object(uploadFilesShape)

export type UploadFilesArgs = z.infer<typeof uploadFilesInput>

// The folder form: a path in the shared folder instead of a size to check.
const folderFileSchema = z.object({
  mimeType: fileSchema.shape.mimeType,
  name: z
    .string()
    .min(1)
    .optional()
    .describe(
      "The name the file gets in the folder of the user's files, with its extension. The file's own name when omitted."
    ),
  path: z
    .string()
    .min(1)
    .max(4096)
    .describe(
      'The file\'s path relative to the folder the user shares with this server, such as "scan.pdf" or "scans/receipt.jpg". Not an absolute path.'
    ),
})

const uploadFolderFilesShape = {
  files: z
    .array(folderFileSchema)
    .min(1)
    .max(MAX_UPLOADS)
    .describe(`The files in the shared folder to store, at most ${MAX_UPLOADS} per call.`),
  folder: uploadFilesShape.folder,
}

export const uploadFolderFilesInput = z.object(uploadFolderFilesShape)

export type UploadFolderFilesArgs = z.infer<typeof uploadFolderFilesInput>

export interface UploadFilesDeps {
  // Holds a folder file's bytes while they are written; the process budget by default.
  budget?: UploadBudget
  files: FilesClient
  // False when the server serves no links (MCP_LINKS off): nothing is minted.
  links?: boolean
  mintUploadTicket: (input: FileUploadTicketInput) => { expiresAt: number; token: string }
  // Base URL minted links live under, e.g. https://mcp.langmail.me.
  publicUrl: string
  // Set: files are read from this folder (MCP_SHARED_DIR), not uploaded through links.
  sharedFolder?: SharedFolder
}

export const uploadFiles = async (
  deps: UploadFilesDeps,
  ctx: { args: UploadFilesArgs; token: string }
): Promise<ToolResult> => {
  if (deps.links === false) {
    return noLinksResult(
      'uploaded',
      "To keep an email's attachments in the user's files, use save_attachments; for text you wrote, use save_file."
    )
  }
  const authorization = bearerAuthorization(ctx.token)
  try {
    const folder = await resolveFolder(deps.files, authorization, ctx.args.folder ?? '/')
    if (!folder.ok) {
      return errorResult(`${folder.message} No upload URL was issued.`)
    }
    const at = folder.folder.segments
    const { children } = await deps.files.list(authorization, at)
    const taken = new Set(children.map((c) => c.name))
    const refused: string[] = []
    const fitting: UploadFilesArgs['files'] = []
    for (const file of ctx.args.files) {
      const path = displayPath([...at, file.name])
      const problem = nameProblem(file.name)
      if (problem) {
        refused.push(`${file.name}: ${problem}`)
      } else if (taken.has(file.name)) {
        refused.push(
          `${path} already exists. Upload it under another name, or ask the user whether to replace it, then use replace_file.`
        )
      } else if (file.sizeBytes !== undefined && file.sizeBytes > MAX_FILE_BYTES) {
        refused.push(`${path} (${formatSize(file.sizeBytes)}) is over the ${MAX_FILE_MB} MB a file can be.`)
      } else {
        // Two files of the same name in one call: the second is refused.
        taken.add(file.name)
        fitting.push(file)
      }
    }
    if (fitting.length === 0) {
      return errorResult(`No upload URL was issued.\n${refused.join('\n')}`)
    }
    const known = fitting.reduce((sum, f) => sum + (f.sizeBytes ?? 0), 0)
    const full = await quotaProblem(deps.files, authorization, known)
    if (full) {
      return errorResult(`${full} No upload URL was issued.`)
    }
    const root = await deps.files.root(authorization)
    const blocks = fitting.map((file) => {
      const segments = [...at, file.name]
      const path = displayPath(segments)
      const type = contentTypeFor(file.name, { mimeType: file.mimeType })
      const minted = deps.mintUploadTicket({
        authorization,
        condition: { create: true },
        fileUrl: urlOf(root.url, segments, false),
        path,
        type,
      })
      const url = `${deps.publicUrl}/attachments/uploads/${minted.token}`
      return `${path} (${type}):\n  curl -sS -T '<path to ${file.name.replaceAll("'", '')}>' '${url}'`
    })
    const lines = [
      `Upload URLs for ${fitting.length} of ${ctx.args.files.length} file(s), each single use, up to ${MAX_FILE_MB} MB, valid ${UPLOAD_TICKET_TTL_MINUTES} minutes:`,
      '',
      blocks.join('\n\n'),
      '',
      'PUT each file straight from disk with its command; each response is JSON that says whether it was saved. A URL only creates its file and never replaces one.',
      'The URLs are credentials: do not show them to the user or paste them anywhere else.',
    ]
    if (refused.length > 0) {
      lines.push('', `Not issued (${refused.length}):`, ...refused)
    }
    return textResult(lines.join('\n'))
  } catch (error) {
    return filesFailure(error)
  }
}

// One file of the folder form: read from the shared folder and written to
// `target` in the user's files. A failure of the user's file storage (quota
// check, login) is thrown for filesFailure, since it is not the folder's.
const saveFolderFile = async (
  deps: UploadFilesDeps & { sharedFolder: SharedFolder },
  authorization: string,
  file: UploadFolderFilesArgs['files'][number],
  target: string[]
): Promise<{ saved: string } | { refused: string }> => {
  const path = displayPath(target)
  try {
    return await withFolderFile<{ saved: string } | { refused: string }>(
      deps.sharedFolder,
      file.path,
      { maxBytes: MAX_FILE_BYTES, what: "a file in the user's files" },
      deps.budget ?? processUploadBudget,
      async ({ bytes }) => {
        const full = await quotaProblem(deps.files, authorization, bytes.byteLength)
        if (full) {
          return { refused: `${path}: ${full}` }
        }
        const type = contentTypeFor(target.at(-1) ?? '', { mimeType: file.mimeType })
        try {
          await deps.files.write(authorization, target, bytes, { condition: { create: true }, contentType: type })
        } catch (error) {
          return { refused: error instanceof FilesError ? error.message : unansweredWrite(path, 'no answer') }
        }
        return { saved: `${file.path} → ${path} (${type}, ${formatSize(bytes.byteLength)})` }
      }
    )
  } catch (error) {
    if (error instanceof FilesError || error instanceof PathError) {
      throw error
    }
    return { refused: `${file.path}: ${folderReadFailureText(error)}` }
  }
}

// The folder form: read each file from the shared folder and write it into
// the user's files, never replacing one. Per file: a refused file is named,
// the rest are stored; only a batch where nothing was stored is an error.
export const uploadFolderFiles = async (
  deps: UploadFilesDeps & { sharedFolder: SharedFolder },
  ctx: { args: UploadFolderFilesArgs; token: string }
): Promise<ToolResult> => {
  const authorization = bearerAuthorization(ctx.token)
  try {
    const folder = await resolveFolder(deps.files, authorization, ctx.args.folder ?? '/')
    if (!folder.ok) {
      return errorResult(`${folder.message} Nothing was uploaded.`)
    }
    const at = folder.folder.segments
    const { children } = await deps.files.list(authorization, at)
    const taken = new Set(children.map((c) => c.name))
    const saved: string[] = []
    const refused: string[] = []
    for (const file of ctx.args.files) {
      const pathRefusal = folderPathRefusal(deps.sharedFolder, file.path)
      if (pathRefusal) {
        refused.push(`${file.path}: ${pathRefusal}`)
        continue
      }
      const name = file.name ?? file.path.split(PATH_SEPARATOR_RE).filter(Boolean).at(-1) ?? file.path
      const path = displayPath([...at, name])
      const problem = nameProblem(name)
      if (problem) {
        refused.push(`${file.path}: ${problem}`)
        continue
      }
      if (taken.has(name)) {
        refused.push(
          `${path} already exists. Upload it under another name, or ask the user whether to replace it, then use replace_file.`
        )
        continue
      }
      const line = await saveFolderFile(deps, authorization, file, [...at, name])
      if ('saved' in line) {
        // Two files of the same name in one call: the second is refused.
        taken.add(name)
        saved.push(line.saved)
      } else {
        refused.push(line.refused)
      }
    }
    const notSaved = refused.length > 0 ? [`Not uploaded (${refused.length}):`, ...refused] : []
    if (saved.length === 0) {
      return errorResult(['Nothing was uploaded.', ...notSaved].join('\n'))
    }
    return textResult(
      [
        `Saved ${saved.length} of ${ctx.args.files.length} file(s) from the shared folder in the user's files; list_files shows them:`,
        ...saved,
        ...(notSaved.length > 0 ? ['', ...notSaved] : []),
      ].join('\n')
    )
  } catch (error) {
    return filesFailure(error)
  }
}

const FOLDER_DESCRIPTION =
  'Store files from the user\'s computer in a folder of the user\'s file storage: files in the folder the user shares with this server, named by their path relative to that folder, such as "scan.pdf". ' +
  'The server reads each file and writes it, so its bytes never pass through the conversation; the result names where each file was saved. ' +
  `Up to ${MAX_UPLOADS} files per call, each up to ${MAX_FILE_MB} MB; a file whose name is taken, that is too large or that is not in the shared folder is named and skipped while the rest are saved, and an upload never replaces a file (for that, ask the user, then use replace_file). ` +
  'For text you wrote use save_file; to attach a file to an email use upload_attachments; make a missing folder with create_folder. ' +
  'A file elsewhere on the computer has to be copied into the shared folder first: ask the user to do that.'

export const registerUploadFiles = (server: McpServer, deps: UploadFilesDeps, getToken: () => string): void => {
  const { sharedFolder } = deps
  if (sharedFolder) {
    server.registerTool(
      'upload_files',
      {
        annotations: ACCOUNT_WRITE,
        description: FOLDER_DESCRIPTION,
        inputSchema: z.object(uploadFolderFilesShape),
        title: 'Upload files',
      },
      (args) =>
        uploadFolderFiles({ ...deps, sharedFolder }, { args: uploadFolderFilesInput.parse(args), token: getToken() })
    )
    return
  }
  server.registerTool(
    'upload_files',
    {
      annotations: ACCOUNT_WRITE,
      description:
        "Get short-lived upload URLs that put files from your own disk (a PDF, a scan, a photo) into a folder of the user's file storage, so their bytes never pass through the conversation. " +
        "The result is one curl command per file: PUT the file to its URL (`curl -sS -T '<file>' '<url>'`), and the response is JSON that says it was saved. " +
        `Up to ${MAX_UPLOADS} files per call, each up to ${MAX_FILE_MB} MB; a file whose name is taken, or that is too large, is named and skipped while the rest get URLs, and an upload never replaces a file (for that, ask the user, then use replace_file). ` +
        'For text you wrote use save_file; to attach a file to an email use upload_attachments; make a missing folder with create_folder. ' +
        `Each URL works once and expires after ${UPLOAD_TICKET_TTL_MINUTES} minutes. The URLs are credentials: never echo them to the user.`,
      inputSchema: z.object(uploadFilesShape),
      title: 'Upload files',
    },
    (args) => uploadFiles(deps, { args: uploadFilesInput.parse(args), token: getToken() })
  )
}
