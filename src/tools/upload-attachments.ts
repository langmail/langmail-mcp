// upload_attachments tool — mint short-lived, single-use URLs the agent PUTs
// local files to. The mirror of download_attachment: the bytes go the agent's
// disk → MCP server → Stalwart's blob store via PUT /attachments/uploads/:token,
// never through the model context, and each PUT answers with the blobId
// create_draft / update_draft already accept.
//
// One step, no confirm call: the blobId only exists once Stalwart has the
// bytes (it is content-derived), so the upload response carries it rather
// than this tool, and nothing has to resolve a staged reference later.
//
// Batched, because "attach these three scans" is the normal request: one call
// mints a URL per file, up to the number of attachments a draft can carry.
//
// With a self-hosted server's shared folder (MCP_SHARED_DIR) the tool takes
// each file's path relative to that folder instead, reads it there and stores
// it as a blob itself, so the result carries the `attachments` entries with
// their blobIds and no link has to open on the user's computer
// (shared-folder/read.ts).

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import {
  attachEntry,
  processUploadBudget,
  UNREFERENCED_BLOB_TTL_MINUTES,
  type UploadBudget,
} from '../attachments/upload.ts'
import {
  type AttachmentTicketInput,
  UPLOAD_TICKET_TTL_MINUTES,
  type UploadTicketStore,
} from '../attachments/upload-tickets.ts'
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, mimeTypeFor } from '../drafts/attachments.ts'
import { bearerAuthorization, blobUpload, type JmapLive } from '../jmap/index.ts'
import { folderReadFailureText, withFolderFile } from '../shared-folder/read.ts'
import { type SharedFolder } from '../shared-folder/save.ts'
import { ACCOUNT_WRITE } from './annotations.ts'
import { noLinksResult } from './delivery.ts'
import { formatSize } from './format.ts'
import { errorResult, type ToolResult, textResult } from './result.ts'

const MAX_MB = MAX_ATTACHMENT_BYTES / (1024 * 1024)

const MEDIA_TYPE_RE = /^[\w.+-]+\/[\w.+-]+$/u

const fileSchema = z.object({
  filename: z
    .string()
    .min(1)
    .max(255)
    .describe('Name the recipient will see, e.g. "Bescheid-2025.pdf". Pass the same name to create_draft.'),
  mimeType: z
    .string()
    .max(255)
    // It becomes the blob's Content-Type header, so refuse anything that is
    // not `type/subtype` here, before a URL is spent on it.
    .regex(MEDIA_TYPE_RE, 'Expected a media type such as "application/pdf".')
    .optional()
    .describe('Media type, e.g. "application/pdf". Guessed from the filename extension when omitted.'),
  sizeBytes: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe(`The file's size in bytes, if you know it — a file over ${MAX_MB} MB is refused before you upload.`),
})

const uploadAttachmentsShape = {
  files: z
    .array(fileSchema)
    .min(1)
    .max(MAX_ATTACHMENTS)
    .describe(`The local files to upload, at most ${MAX_ATTACHMENTS} per call. Each gets its own URL.`),
}

export const uploadAttachmentsInput = z.object(uploadAttachmentsShape)

export type UploadAttachmentsArgs = z.infer<typeof uploadAttachmentsInput>

// The folder form: a path in the shared folder instead of a size to check.
const folderFileSchema = z.object({
  filename: z
    .string()
    .min(1)
    .max(255)
    .optional()
    .describe('Name the recipient will see, e.g. "Bescheid-2025.pdf". The file\'s own name when omitted.'),
  mimeType: fileSchema.shape.mimeType,
  path: z
    .string()
    .min(1)
    .max(4096)
    .describe(
      'The file\'s path relative to the folder the user shares with this server, such as "contract.pdf" or "scans/passport.jpg". Not an absolute path.'
    ),
})

const uploadFolderAttachmentsShape = {
  files: z
    .array(folderFileSchema)
    .min(1)
    .max(MAX_ATTACHMENTS)
    .describe(`The files in the shared folder to attach, at most ${MAX_ATTACHMENTS} per call.`),
}

export const uploadFolderAttachmentsInput = z.object(uploadFolderAttachmentsShape)

export type UploadFolderAttachmentsArgs = z.infer<typeof uploadFolderAttachmentsInput>

export interface UploadAttachmentsDeps {
  // Holds a folder file's bytes while they are stored; the process budget by default.
  budget?: UploadBudget
  // False when the server serves no links (MCP_LINKS off): nothing is minted.
  links?: boolean
  mintUploadTicket: (input: AttachmentTicketInput) => { expiresAt: number; token: string }
  // Base URL minted links live under, e.g. https://mcp.langmail.me.
  publicUrl: string
  resolveAccountId: (authorization: string) => Promise<string>
  // Set: files are read from this folder (MCP_SHARED_DIR), not uploaded through links.
  sharedFolder?: SharedFolder
  // Stores bytes as a blob in the account and returns its blobId.
  storeBlob?: (input: { accountId: string; authorization: string; bytes: Uint8Array; type: string }) => Promise<string>
}

export interface UploadAttachmentsContext {
  args: UploadAttachmentsArgs
  token: string
}

export const uploadAttachments = async (
  deps: UploadAttachmentsDeps,
  ctx: UploadAttachmentsContext
): Promise<ToolResult> => {
  const { args, token } = ctx
  if (deps.links === false) {
    return noLinksResult(
      'uploaded',
      "To attach a file that is in the user's file storage, pass its path in create_draft's attachments."
    )
  }
  // Per file, like the other batch tools: an oversized file is named and
  // skipped, the rest still get URLs. Only a batch where nothing fits is an error.
  const isOversized = (f: { sizeBytes?: number | undefined }): boolean =>
    f.sizeBytes !== undefined && f.sizeBytes > MAX_ATTACHMENT_BYTES
  const fitting = args.files.filter((f) => !isOversized(f))
  const oversized = args.files.filter(isOversized)
  const refusedLine = (): string => {
    const named = oversized.map((f) => `${f.filename} (${formatSize(f.sizeBytes ?? 0)})`).join(', ')
    return (
      `Not uploadable (${oversized.length}): ${named} — over the ${MAX_MB} MB an attachment ` +
      'can be. Send it smaller, split it, or link to it instead.'
    )
  }
  if (fitting.length === 0) {
    return errorResult(`${refusedLine()} No upload URL was issued.`)
  }
  const authorization = bearerAuthorization(token)
  const accountId = await deps.resolveAccountId(authorization)

  const blocks = fitting.map((file) => {
    const type = mimeTypeFor({ filename: file.filename, ...(file.mimeType ? { mimeType: file.mimeType } : {}) })
    const minted = deps.mintUploadTicket({ accountId, authorization, filename: file.filename, type })
    const url = `${deps.publicUrl}/attachments/uploads/${minted.token}`
    return (
      `${file.filename} (${type}), expires ${new Date(minted.expiresAt).toISOString()}:\n` +
      `  curl -sS -T '<path to ${file.filename.replaceAll("'", '')}>' '${url}'\n` +
      `  then attach: ${attachEntry('<blobId>', file.filename, type)}`
    )
  })
  const refused = oversized.length > 0 ? `\n\n${refusedLine()}` : ''

  return textResult(
    // The count leads, so a batch with a refused file reads differently from
    // a clean one before the reader reaches the blocks.
    `Upload URLs for ${fitting.length} of ${args.files.length} file(s), each single use, up to ${MAX_MB} MB, ` +
      `valid ${UPLOAD_TICKET_TTL_MINUTES} minutes:\n\n` +
      `${blocks.join('\n\n')}${refused}\n\n` +
      'PUT each file straight from disk with its command. Each response is JSON with that file’s `blobId`. ' +
      'Then pass each file’s `then attach` entry, with its `blobId` filled in, in the `attachments` of ' +
      `create_draft or update_draft within ${UNREFERENCED_BLOB_TTL_MINUTES} minutes of uploading.\n` +
      'The URLs are credentials: do not show them to the user or paste them anywhere else.'
  )
}

// The folder form: read each file from the shared folder and store it as a
// blob. Per file, like the link form: a refused file is named, the rest are
// stored; only a batch where nothing was stored is an error.
export const uploadFolderAttachments = async (
  deps: UploadAttachmentsDeps & { sharedFolder: SharedFolder },
  ctx: { args: UploadFolderAttachmentsArgs; token: string }
): Promise<ToolResult> => {
  const { storeBlob } = deps
  if (!storeBlob) {
    throw new Error('upload_attachments with a shared folder needs storeBlob')
  }
  const authorization = bearerAuthorization(ctx.token)
  const accountId = await deps.resolveAccountId(authorization)
  const stored: string[] = []
  const refused: string[] = []
  for (const file of ctx.args.files) {
    try {
      const line = await withFolderFile<{ stored: string } | { refused: string }>(
        deps.sharedFolder,
        file.path,
        { maxBytes: MAX_ATTACHMENT_BYTES, what: 'an attachment' },
        deps.budget ?? processUploadBudget,
        async ({ bytes, name }) => {
          const filename = file.filename ?? name
          if (bytes.byteLength === 0) {
            return { refused: `${file.path}: the file is empty, so it was not attached.` }
          }
          const type = mimeTypeFor({ filename, ...(file.mimeType ? { mimeType: file.mimeType } : {}) })
          try {
            const blobId = await storeBlob({ accountId, authorization, bytes, type })
            return {
              stored: `${file.path} (${type}, ${formatSize(bytes.byteLength)}): ${attachEntry(blobId, filename, type)}`,
            }
          } catch {
            return { refused: `${file.path}: the mail server did not accept the file. Try again in a moment.` }
          }
        }
      )
      if ('stored' in line) {
        stored.push(line.stored)
      } else {
        refused.push(line.refused)
      }
    } catch (error) {
      refused.push(`${file.path}: ${folderReadFailureText(error)}`)
    }
  }
  const notUploaded = refused.length > 0 ? [`Not uploaded (${refused.length}):`, ...refused] : []
  if (stored.length === 0) {
    return errorResult(['Nothing was uploaded.', ...notUploaded].join('\n'))
  }
  return textResult(
    [
      `Uploaded ${stored.length} of ${ctx.args.files.length} file(s) from the shared folder. Pass each entry below in the ` +
        `\`attachments\` of create_draft or update_draft within ${UNREFERENCED_BLOB_TTL_MINUTES} minutes:`,
      ...stored,
      ...(notUploaded.length > 0 ? ['', ...notUploaded] : []),
    ].join('\n')
  )
}

// --- live-deps wiring ----------------------------------------------------

export const makeLiveDeps = (
  live: JmapLive,
  uploadTickets: UploadTicketStore,
  publicUrl: string,
  links = true,
  sharedFolder?: SharedFolder
): UploadAttachmentsDeps => ({
  links,
  mintUploadTicket: uploadTickets.mint,
  publicUrl,
  resolveAccountId: live.resolveAccountId,
  ...(sharedFolder ? { sharedFolder } : {}),
  storeBlob: async ({ accountId, authorization, bytes, type }) => {
    const session = await live.getSession(authorization)
    return blobUpload({ accountId, authorization, content: bytes, type, uploadUrl: session.uploadUrl })
  },
})

// --- MCP registration ----------------------------------------------------

const FOLDER_DESCRIPTION =
  "Attach files from the user's computer to an email: files in the folder the user shares with this server, named " +
  'by their path relative to that folder, such as "contract.pdf". Use it for any file there (a PDF, a scan, a ' +
  "spreadsheet) instead of reading it into create_draft's `content`; to put a file into the user's file storage, use " +
  'upload_files instead, and use `blobId` straight away when the file is already in the mailbox. The server reads ' +
  'each file and stores it, so its bytes never pass through the conversation; the result lists one `attachments` ' +
  'entry per file, with its `blobId`, `filename` and `mimeType`. Pass those entries in the `attachments` of ' +
  `create_draft or update_draft within ${UNREFERENCED_BLOB_TTL_MINUTES} minutes. Up to ${MAX_ATTACHMENTS} files per ` +
  `call; a file over ${MAX_MB} MB, or one that is not in the folder, is named and skipped while the rest are stored. ` +
  'A file elsewhere on the computer has to be copied into the folder first: ask the user to do that.'

export const registerUploadAttachments = (
  server: McpServer,
  deps: UploadAttachmentsDeps,
  getToken: () => string
): void => {
  const { sharedFolder } = deps
  if (sharedFolder) {
    server.registerTool(
      'upload_attachments',
      {
        annotations: ACCOUNT_WRITE,
        description: FOLDER_DESCRIPTION,
        inputSchema: z.object(uploadFolderAttachmentsShape),
        title: 'Upload attachments',
      },
      (args) =>
        uploadFolderAttachments(
          { ...deps, sharedFolder },
          { args: uploadFolderAttachmentsInput.parse(args), token: getToken() }
        )
    )
    return
  }
  server.registerTool(
    'upload_attachments',
    {
      annotations: ACCOUNT_WRITE,
      description:
        'Get short-lived upload URLs for files on your own disk that should go out as email attachments, ' +
        'so their bytes never pass through the conversation. Use it for any local file — a PDF, a scan, a ' +
        'spreadsheet — instead of reading it as base64 into create_draft’s `content`; to put a file into the ' +
        "user's file storage, use upload_files instead. Use `blobId` " +
        'straight away when the file is already in the mailbox. The result is one URL and curl ' +
        "command per file: PUT the file to it (`curl -sS -T '<file>' '<url>'`), and the response is JSON " +
        'with a `blobId`. Pass that `blobId` with the `filename` and `mimeType` the result lists in the ' +
        `\`attachments\` of create_draft or update_draft within ${UNREFERENCED_BLOB_TTL_MINUTES} minutes. Up to ` +
        `${MAX_ATTACHMENTS} files per call; a file over ${MAX_MB} MB is named and skipped while the rest get ` +
        'URLs. Each URL takes one file and expires after ' +
        `${UPLOAD_TICKET_TTL_MINUTES} minutes. The URLs are credentials: never echo them to the user.`,
      inputSchema: z.object(uploadAttachmentsShape),
      title: 'Upload attachments',
    },
    (args) => {
      const parsed = uploadAttachmentsInput.parse(args)
      return uploadAttachments(deps, { args: parsed, token: getToken() })
    }
  )
}
