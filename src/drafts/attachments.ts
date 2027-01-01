// Attachment resolution for the composition tools: turn what a caller can
// name into the JMAP blobIds `Email/set` wants.
//
// Three ways to name a file, and the order matters because the first one is
// the one we want callers to reach for:
//
//   - `blobId` — a blob that is already on the server, which is what
//     search_emails/get_email hand back for every attachment they list.
//     Forwarding a contract to a lawyer moves no bytes at all: the handle is
//     re-referenced by a new message and the blob is never downloaded, never
//     re-uploaded, and never enters the conversation.
//   - `path` — a file or folder in the user's file storage (src/files/), as
//     list_files shows it. The server reads it over WebDAV and uploads it as a
//     blob, so the bytes never enter the conversation either. A folder goes as
//     one .zip, because a year of receipts is more files than a message
//     carries (MAX_ATTACHMENTS).
//   - `content` — base64 bytes, for a file the agent has just produced. These
//     do pass through the model's context, which is why the cap is small and
//     the tool descriptions say to prefer the other two.
//
// A file on the agent's own disk reaches the first form too: upload_attachments
// hands out a URL the agent PUTs the file to, and the upload answers with a
// blobId (attachments/upload.ts), so a 10 MB PDF never passes through the model.
// The agent's filesystem and the server's are different machines, so `path`
// means the user's file storage and never a path on either disk; the
// `.describe()` text and `unnamedEntry` say so, and name the upload tool for a
// file on the agent's disk. A server that makes no links offers no upload
// tool (tools/delivery.ts), so there the texts name none: `content` is then
// the only way for a file on the agent's disk.
//
// Inline parts (`cid`) are not exposed here yet. src/jmap models them
// (`DraftAttachment.cid`), so an HTML body referencing a generated chart is a
// schema addition rather than a redesign; nothing needs one today.

import { zipSync } from 'fflate'
import { z } from 'zod'

import { displayPath, PathError } from '../files/paths.ts'
import { resolvePath } from '../files/resolve.ts'
import { type FileEntry, type FilesClient, FilesError } from '../files/webdav.ts'
import { type BlobUploadParams, type DraftAttachment } from '../jmap/index.ts'

// Ceiling on the bytes one call *uploads*, checked before anything is sent.
// 25 MB is what a receiving MTA typically accepts (and what Gmail's own
// attachment API documents), so the refusal lands here — where the message
// names the number and nothing has been staged — rather than at submission
// time, where the draft already exists and the error is Stalwart's.
//
// A `path` entry's bytes count toward it like `content`'s: both are uploaded.
//
// Deliberately not a whole-message ceiling: a `blobId` entry is not weighed,
// because its size is not in the request and finding it out would cost a
// lookup per attachment on the common, cheap path — forwarding a file that is
// already sitting on the server. Stalwart still enforces its own message size
// at submission, so an enormous forward is refused, just later and by it. The
// cap here exists to stop *this* process buffering and uploading bytes that
// could never be delivered, and for that the upload total is the right meter.
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024

export const MAX_ATTACHMENTS = 10

// The most files and folders a folder given as `path` may hold, at any depth,
// before it is refused rather than zipped.
export const MAX_ZIPPED_FILES = 500

const DEFAULT_MIME_TYPE = 'application/octet-stream'

// Base64 as RFC 4648 §4 spells it, after whitespace has been stripped. Models
// wrap long base64 across lines, so the whitespace is expected; anything else
// outside the alphabet means the bytes are not what the caller thinks they are,
// and decoding leniently would attach a silently corrupted file.
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/u
const WHITESPACE_RE = /\s+/gu
// The trailing '=' run, which is how many bytes the last quantum does *not*
// carry.
const PADDING_RE = /=*$/u

const EXTENSION_RE = /\.([a-z0-9]+)$/iu

// Media types for the artifacts an agent actually generates. Guessing from the
// extension is worth the table: `mimeType` is optional, and a PDF that arrives
// as application/octet-stream is one the recipient's client offers as an opaque
// download instead of previewing. Anything not listed falls back to
// octet-stream, which is correct-but-dull rather than wrong.
export const MIME_TYPES_BY_EXTENSION: Record<string, string> = {
  csv: 'text/csv',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  gif: 'image/gif',
  html: 'text/html',
  ics: 'text/calendar',
  jpeg: 'image/jpeg',
  jpg: 'image/jpeg',
  json: 'application/json',
  md: 'text/markdown',
  pdf: 'application/pdf',
  png: 'image/png',
  svg: 'image/svg+xml',
  txt: 'text/plain',
  webp: 'image/webp',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  zip: 'application/zip',
}

const attachmentEntrySchemaFor = (uploads: boolean) =>
  z.object({
    blobId: z
      .string()
      .min(1)
      .optional()
      .describe(
        uploads
          ? 'Attach a file already on the server, by the blobId search_emails, get_thread, get_email, or ' +
              'get_draft listed for it, or the one an upload from upload_attachments returned. Nothing ' +
              'passes through the conversation — this is how you forward an attachment and how you attach a ' +
              'file from your disk. Prefer this over `content` whenever you can.'
          : 'Attach a file already on the server, by the blobId search_emails, get_thread, get_email, or ' +
              'get_draft listed for it. Nothing passes through the conversation — this is how you forward an ' +
              'attachment. Prefer this over `content` whenever you can.'
      ),
    content: z
      .string()
      .min(1)
      .optional()
      .describe(
        uploads
          ? 'Base64-encoded bytes of a small file you generated. The bytes pass through the conversation, so ' +
              'for a file on disk use upload_attachments and pass the `blobId` it returns instead.'
          : 'Base64-encoded bytes of a small file you generated or have on your disk. The bytes pass through ' +
              'the conversation, and this server takes no uploads, so only a small file can go this way.'
      ),
    path: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Attach a file from the user's file storage (not from your own disk), by its path as list_files shows it, " +
          'such as "/Taxes/2025/receipt.pdf"; case does not need to match. A folder, such as "/Taxes/2025", is ' +
          'attached as one .zip of everything in it. Nothing passes through the conversation.'
      ),
    filename: z
      .string()
      .min(1)
      .max(255)
      .optional()
      .describe(
        'Name the recipient sees, e.g. "invoice-2026-006.pdf". Required with `blobId` — pass the filename ' +
          `listed beside it${uploads ? ' (or the one you uploaded it as)' : ''}, or the file arrives unnamed. Always worth ` +
          "setting with `content` too. With `path` it defaults to the file's own name, or the folder's name " +
          'plus .zip.'
      ),
    mimeType: z
      .string()
      .min(3)
      .max(255)
      .optional()
      .describe('Media type, e.g. "application/pdf". Guessed from the filename extension when omitted.'),
  })

export type AttachmentEntry = z.infer<ReturnType<typeof attachmentEntrySchemaFor>>

const attachmentsSchemaFor = (uploads: boolean) =>
  z
    .array(attachmentEntrySchemaFor(uploads))
    .max(MAX_ATTACHMENTS)
    .describe(
      `Files to attach, at most ${MAX_ATTACHMENTS}. Each entry names its file in one way: by \`blobId\` (already ` +
        `in the mailbox${uploads ? ', or uploaded with upload_attachments' : ''}), by \`path\` (a file or folder in the user's file ` +
        'storage, as list_files shows it) — with neither does anything pass through the conversation — or by base64 ' +
        `\`content\` (a small file you ${uploads ? 'just generated' : 'generated or have on your disk'}). The \`path\` and \`content\` entries may come to at most ` +
        `${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB between them. This server runs elsewhere and cannot read your ` +
        (uploads
          ? 'disk: upload a file from your disk with upload_attachments instead.'
          : 'disk, and it takes no uploads: a file from your disk can go only as `content`, within that limit.')
    )

export const attachmentsSchema = attachmentsSchemaFor(true)

// For a server that offers no upload tool (tools/delivery.ts): the same
// schema, with texts that name none.
export const attachmentsSchemaWithoutUploads = attachmentsSchemaFor(false)

export interface AttachmentUploadDeps {
  blobUpload: (p: BlobUploadParams) => Promise<string>
  // The user's file storage, which `path` entries are read from.
  files: FilesClient
  // False when the server offers no upload tool: the answers then name none.
  uploads?: boolean
}

export interface AttachmentResolution {
  accountId: string
  authorization: string
  entries: AttachmentEntry[]
}

export const mimeTypeFor = (entry: AttachmentEntry): string => {
  if (entry.mimeType) {
    return entry.mimeType
  }
  const extension = EXTENSION_RE.exec(entry.filename ?? '')?.[1]?.toLowerCase()
  return (extension ? MIME_TYPES_BY_EXTENSION[extension] : undefined) ?? DEFAULT_MIME_TYPE
}

// How the caller referred to an entry, for error messages. The index alone
// ("attachment 2") is unhelpfully abstract when the agent passed three files.
const label = (entry: AttachmentEntry, index: number): string =>
  entry.filename ? `"${entry.filename}"` : `attachment ${index + 1}`

const unnamedEntry = (index: number, uploads: boolean): string =>
  `Attachment ${index + 1} names no file. Give it \`blobId\` (for a file already in the mailbox — ` +
  "the blobId that search_emails or get_email listed), `path` (a file or folder in the user's file storage, " +
  'as list_files shows it) or `content` (base64 bytes). This MCP server runs on a different machine from you ' +
  (uploads
    ? 'and cannot read your filesystem, so upload a file from your disk with upload_attachments and pass the ' +
      '`blobId` it returns.'
    : 'and cannot read your filesystem or take uploads, so a small file from your disk can go only as `content`.')

const overBudget = (): string =>
  `These attachments come to more than the ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB of new files a ` +
  'message can carry, so nothing was staged. Send fewer or smaller files, attach one already in the ' +
  'mailbox by `blobId` instead of re-uploading it, or link to the large one.'

// A stored file's or folder's bytes, read in the validation pass so a refusal
// leaves nothing uploaded. `budget` is what the 25 MB upload cap leaves.
type StoredRead = { bytes: Uint8Array; name: string; type: string | undefined } | { error: string }

const missingPath = (message: string, uploads: boolean): string =>
  `${message} Nothing was staged. \`path\` names a file in the user's file storage, not on your disk: ` +
  (uploads
    ? 'find it with list_files, or upload a file from your disk with upload_attachments.'
    : 'find it with list_files.')

// Every file under `folder`, at any depth, with its path inside the folder.
const walkFolder = async (
  files: FilesClient,
  authorization: string,
  folder: FileEntry
): Promise<{ entries: { entry: FileEntry; inside: string }[] } | { error: string }> => {
  const found: { entry: FileEntry; inside: string }[] = []
  const queue: FileEntry[] = [folder]
  let walked = 0
  for (let next = queue.shift(); next; next = queue.shift()) {
    const { children } = await files.list(authorization, next.segments)
    for (const child of children) {
      walked += 1
      if (child.folder) {
        queue.push(child)
      } else {
        found.push({ entry: child, inside: child.segments.slice(folder.segments.length).join('/') })
      }
      // Folders count too: each one costs a listing.
      if (walked > MAX_ZIPPED_FILES) {
        return {
          error:
            `${displayPath(folder.segments)} holds more than ${MAX_ZIPPED_FILES} files and folders, too many to attach as one ` +
            '.zip, so nothing was staged. Attach a smaller folder or the files that matter.',
        }
      }
    }
  }
  return { entries: found }
}

const readStored = async (
  files: FilesClient,
  authorization: string,
  path: string,
  budget: number,
  uploads: boolean
): Promise<StoredRead> => {
  const resolved = await resolvePath(files, authorization, path)
  if (!resolved.ok) {
    return { error: missingPath(resolved.message, uploads) }
  }
  const { entry } = resolved
  if (!entry.folder) {
    if ((entry.size ?? 0) > budget) {
      return { error: overBudget() }
    }
    const read = await files.read(authorization, entry.segments, budget)
    if (read.more) {
      return { error: overBudget() }
    }
    return { bytes: read.bytes, name: entry.name, type: entry.contentType ?? read.contentType }
  }
  if (entry.segments.length === 0) {
    return {
      error: "The top of the user's files cannot be attached as a whole. Nothing was staged. Name a folder in it.",
    }
  }
  const walked = await walkFolder(files, authorization, entry)
  if ('error' in walked) {
    return walked
  }
  if (walked.entries.length === 0) {
    return {
      error: `${displayPath(entry.segments)} holds no files, so there is nothing to attach. Nothing was staged.`,
    }
  }
  if (walked.entries.reduce((sum, e) => sum + (e.entry.size ?? 0), 0) > budget) {
    return { error: overBudget() }
  }
  const zipped: Record<string, Uint8Array> = {}
  let read = 0
  for (const { entry: file, inside } of walked.entries) {
    const got = await files.read(authorization, file.segments, budget - read)
    if (got.more) {
      return { error: overBudget() }
    }
    read += got.bytes.length
    zipped[inside] = got.bytes
  }
  // Stored, not deflated: the documents a folder holds (PDFs, scans, photos)
  // are compressed already, and deflating up to 25 MB synchronously would
  // stall every other request on the server.
  const bytes = zipSync(zipped, { level: 0 })
  // The zip's headers come on top of the files' bytes.
  if (bytes.length > budget) {
    return { error: overBudget() }
  }
  return { bytes, name: `${entry.name}.zip`, type: 'application/zip' }
}

// A stored path's refusal, or a files error the agent can act on.
const storedFailure = (error: unknown): { error: string } => {
  if (error instanceof FilesError || error instanceof PathError) {
    return { error: `${error.message} Nothing was staged.` }
  }
  // The WebDAV request's own deadline, which also bounds reading the body.
  if (error instanceof Error && error.name === 'TimeoutError') {
    return {
      error: "The mail server's file storage did not answer in time, so nothing was staged. Try again.",
    }
  }
  throw error
}

// Decode one base64 payload, or say why it isn't one. Whitespace is stripped
// first because a wrapped payload is the normal case, not a malformed one.
const cleanBase64 = (content: string, name: string): { cleaned: string } | { error: string } => {
  const cleaned = content.replaceAll(WHITESPACE_RE, '')
  // Whitespace-only content survives the schema's `.min(1)` and then satisfies
  // every base64 check, because the empty string is valid base64 for zero bytes.
  // Left alone it would upload an empty blob and report a staged attachment, so
  // a generated file that came out empty would reach the recipient as an empty
  // one — the silent version of the failure the caller most needs told about.
  if (cleaned.length === 0) {
    return {
      error:
        `The \`content\` of ${name} is empty, so nothing was staged. The file has no bytes — check it was ` +
        'actually written before attaching it.',
    }
  }
  if (cleaned.length % 4 !== 0 || !BASE64_RE.test(cleaned)) {
    return {
      error:
        `The \`content\` of ${name} is not valid base64, so nothing was staged. Encode the file's raw bytes ` +
        'as base64 — not its text, and not a data: URL.',
    }
  }
  return { cleaned }
}

// What a validated base64 payload will weigh once decoded, computed from its
// length rather than by decoding it.
//
// This is what lets the size cap be enforced before `Buffer.from` runs. Every
// 4 characters carry 3 bytes, less one byte per '=' of padding — exact, not an
// estimate — so an oversized payload is refused without ever allocating the
// decoded copy of it. Decoding first to find out how big it is would let a
// caller who ignored the documented cap make us allocate the very thing the cap
// exists to refuse.
export const decodedByteLength = (cleaned: string): number => {
  const padding = PADDING_RE.exec(cleaned)?.[0].length ?? 0
  return (cleaned.length / 4) * 3 - padding
}

// A `path` entry's bytes, with the name and media type it is attached under:
// the caller's, else the stored file's name and the type its name suggests,
// else the type the storage holds it as.
const storedUpload = async (
  files: FilesClient,
  authorization: string,
  entry: AttachmentEntry & { path: string },
  budget: number,
  uploads: boolean
): Promise<{ bytes: Uint8Array; name: string; type: string } | { error: string }> => {
  let stored: StoredRead
  try {
    stored = await readStored(files, authorization, entry.path, budget, uploads)
  } catch (error) {
    return storedFailure(error)
  }
  if ('error' in stored) {
    return stored
  }
  const name = entry.filename ?? stored.name
  const guessed = mimeTypeFor({ ...entry, filename: name })
  const type =
    entry.mimeType === undefined && guessed === DEFAULT_MIME_TYPE && stored.type
      ? stored.type.split(';')[0]?.trim() || guessed
      : guessed
  return { bytes: stored.bytes, name, type }
}

// One entry: an attachment that references a blob already on the server, or
// one whose bytes still need uploading (its blobId is a placeholder until the
// upload runs, so the resolved list keeps the caller's ordering rather than
// putting uploads last). `budget` is what the upload cap leaves.
const resolveEntry = async (
  deps: AttachmentUploadDeps,
  authorization: string,
  entry: AttachmentEntry,
  index: number,
  budget: number
): Promise<{ attachment: DraftAttachment; bytes?: Uint8Array } | { error: string }> => {
  const given = (['blobId', 'path', 'content'] as const).filter((key) => entry[key] !== undefined)
  if (given.length > 1) {
    return {
      error:
        `${label(entry, index)} gives ${given.map((key) => `\`${key}\``).join(' and ')}, so it is ambiguous ` +
        'which file was meant and nothing was staged. Pass only one of them.',
    }
  }
  if (entry.path !== undefined) {
    const stored = await storedUpload(
      deps.files,
      authorization,
      { ...entry, path: entry.path },
      budget,
      deps.uploads !== false
    )
    if ('error' in stored) {
      return stored
    }
    return { attachment: { blobId: '', name: stored.name, type: stored.type }, bytes: stored.bytes }
  }
  const type = mimeTypeFor(entry)
  if (entry.blobId) {
    // A blobId carries bytes and nothing else — no name, no media type. Those
    // live on the *part* of the message the blob was read from, and this call
    // has no way back to it, so an entry that omits `filename` would forward
    // the file as an unnamed application/octet-stream: the recipient gets an
    // opaque download of a document that had a perfectly good name one
    // message ago. Refusing costs the caller nothing, because whatever listed
    // the blobId (get_email, search_emails, get_draft) printed the filename on
    // the very same line — and naming it also settles the media type, which
    // `mimeTypeFor` reads off the extension.
    if (entry.filename === undefined) {
      return {
        error:
          `Attachment ${index + 1} gives a \`blobId\` but no \`filename\`, so nothing was staged. Pass the ` +
          'filename listed beside that blobId — without it the file would arrive unnamed, as an ' +
          'unrecognised download.',
      }
    }
    return { attachment: { blobId: entry.blobId, name: entry.filename, type } }
  }
  if (!entry.content) {
    return { error: unnamedEntry(index, deps.uploads !== false) }
  }
  const base64 = cleanBase64(entry.content, label(entry, index))
  if ('error' in base64) {
    return base64
  }
  // Weighed before it is decoded — see `decodedByteLength`.
  if (decodedByteLength(base64.cleaned) > budget) {
    return { error: overBudget() }
  }
  return {
    attachment: { blobId: '', type, ...(entry.filename === undefined ? {} : { name: entry.filename }) },
    // The Buffer is handed on as-is: it already *is* a Uint8Array, so wrapping
    // it in one would allocate and copy the whole payload a second time and
    // hold both until the uploads run — up to another 25 MB per request, on top
    // of the JSON and the cleaned base64 string already in memory.
    bytes: Buffer.from(base64.cleaned, 'base64'),
  }
}

// Resolve every entry to a blobId, uploading the ones that arrived as bytes.
//
// The whole list is validated — and the combined size checked — before a single
// upload runs, so a call that names one good file and one 40 MB one leaves no
// orphaned blob behind and no half-attached draft.
export const resolveAttachments = async (
  deps: AttachmentUploadDeps,
  p: AttachmentResolution
): Promise<{ attachments: DraftAttachment[] } | { error: string }> => {
  const uploads: { bytes: Uint8Array; index: number; type: string }[] = []
  const resolved: DraftAttachment[] = []
  let totalBytes = 0

  for (const [index, entry] of p.entries.entries()) {
    const one = await resolveEntry(deps, p.authorization, entry, index, MAX_ATTACHMENT_BYTES - totalBytes)
    if ('error' in one) {
      return one
    }
    resolved.push(one.attachment)
    if (one.bytes) {
      totalBytes += one.bytes.length
      uploads.push({ bytes: one.bytes, index: resolved.length - 1, type: one.attachment.type ?? DEFAULT_MIME_TYPE })
    }
  }

  for (const upload of uploads) {
    const blobId = await deps.blobUpload({
      accountId: p.accountId,
      authorization: p.authorization,
      content: upload.bytes,
      type: upload.type,
      uploadUrl: '',
    })
    const target = resolved[upload.index]
    if (target) {
      target.blobId = blobId
    }
  }
  return { attachments: resolved }
}
