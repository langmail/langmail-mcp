// save_attachments — copy the attachments of one or several emails into a
// folder of the user's file storage. The bytes go Stalwart (JMAP blob
// download) → MCP server → Stalwart (WebDAV PUT), never through the model.
// It never replaces a file: a name already in the folder gets a " (2)"-style
// suffix, and the result names the file it was saved as.
//
// `emails` is a list of { emailId, blobIds? } rather than the plain `ids` of
// the message batch tools: "all my 2025 receipts" spans many messages, and
// one of them may carry a logo or a second file the user did not ask for.

import { type McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'

import { filesFailure } from '../files/format.ts'
import { batchResult, folderPath, type Refused, targetFolder } from '../files/organize.ts'
import { displayPath } from '../files/paths.ts'
import { type FileEntry, type FilesClient, FilesError, MAX_FILE_BYTES, MAX_FILE_MB } from '../files/webdav.ts'
import { contentTypeFor, numberedName, quotaProblem, storedName } from '../files/write.ts'
import {
  type BlobReadParams,
  bearerAuthorization,
  blobRead,
  type EmailBodyPart,
  type EmailDetailRecord,
  type EmailGetDetailParams,
  emailGetDetail,
  JmapError,
  type JmapLive,
} from '../jmap/index.ts'
import { ACCOUNT_WRITE } from './annotations.ts'
import { ALL_TRANSFERS, type FileTransfers } from './delivery.ts'
import { formatSize, isInlinePart } from './format.ts'
import { errorResult, type ToolResult } from './result.ts'

/** The most emails one call takes. */
const MAX_EMAILS = 50
/** The most numbered names tried for one attachment before giving up. */
const MAX_SUFFIX = 99
/** The most attachments one call saves; the rest are named as not tried. */
const MAX_SAVED = 100
// Only the attachment metadata is needed; the detail call always resolves
// text bodies, so cap them to almost nothing.
const METADATA_BODY_VALUE_BYTES = 16

const saveAttachmentsShape = {
  emails: z
    .array(
      z.object({
        blobIds: z
          .array(z.string().min(1))
          .min(1)
          .optional()
          .describe(
            'Only these attachments of the email, by the blobIds search_emails, get_thread or get_email listed. Leave out to save all of its attachments except inline images (a logo in a signature); name one of those here to save it.'
          ),
        emailId: z.string().min(1).describe('The email, by the id search_emails or get_thread returned.'),
      })
    )
    .min(1)
    .max(MAX_EMAILS)
    .describe(
      `The emails whose attachments to save, up to ${MAX_EMAILS}: all of each one's attachments, or only the ones \`blobIds\` names.`
    ),
  folder: z
    .string()
    .min(1)
    .describe(
      'The folder to save them into, such as "/Taxes/2025", from the top of the user\'s files. It must already exist; make a new one with create_folder first. Case does not need to match.'
    ),
}

export const saveAttachmentsInput = z.object(saveAttachmentsShape)

export type SaveAttachmentsArgs = z.infer<typeof saveAttachmentsInput>

export interface SaveAttachmentsDeps {
  /** The blob's bytes up to `limit`, and whether it holds more. */
  blobRead: (p: BlobReadParams) => Promise<{ bytes: Uint8Array; more: boolean }>
  emailGetDetail: (p: EmailGetDetailParams) => Promise<EmailDetailRecord[]>
  files: FilesClient
  resolveAccountId: (authorization: string) => Promise<string>
}

interface Pick {
  emailId: string
  part: EmailBodyPart & { blobId: string }
}

/** The attachments each email asked for, and why the rest cannot be saved. */
const pickAttachments = (
  args: SaveAttachmentsArgs,
  emails: EmailDetailRecord[]
): { picks: Pick[]; refused: Refused[] } => {
  const byId = new Map(emails.map((e) => [e.id, e]))
  const picks: Pick[] = []
  const refused: Refused[] = []
  const seen = new Set<string>()
  for (const wanted of args.emails) {
    const email = byId.get(wanted.emailId)
    if (!email) {
      refused.push({ path: `email ${wanted.emailId}`, reason: 'not found; look it up with search_emails' })
      continue
    }
    const parts = (email.attachments ?? []).filter((p): p is Pick['part'] => Boolean(p.blobId))
    const chosen = wanted.blobIds
      ? wanted.blobIds.flatMap((blobId) => {
          const part = parts.find((p) => p.blobId === blobId)
          if (!part) {
            refused.push({
              path: `blobId ${blobId}`,
              reason: `email ${wanted.emailId} has no attachment with that blobId; get_email lists its attachments`,
            })
          }
          return part ? [part] : []
        })
      : parts.filter((p) => !isInlinePart(p))
    if (chosen.length === 0 && !wanted.blobIds) {
      refused.push({
        path: `email ${wanted.emailId}`,
        reason:
          parts.length === 0 ? 'it has no attachments' : 'it has only inline images; name one by blobId to save it',
      })
    }
    for (const part of chosen) {
      // The same attachment named twice is saved once.
      const key = `${wanted.emailId}\u0000${part.blobId}`
      if (!seen.has(key)) {
        seen.add(key)
        picks.push({ emailId: wanted.emailId, part })
      }
    }
  }
  return { picks, refused }
}

/** Writes `bytes` under the first free name from `name`, never replacing; the name it got. */
const writeUnique = async (
  files: FilesClient,
  authorization: string,
  folder: FileEntry,
  taken: Set<string>,
  name: string,
  bytes: Uint8Array,
  contentType: string
): Promise<string | undefined> => {
  for (let n = 1; n <= MAX_SUFFIX; n += 1) {
    const candidate = numberedName(name, n)
    if (taken.has(candidate.toLowerCase())) {
      continue
    }
    try {
      await files.write(authorization, [...folder.segments, candidate], bytes, {
        condition: { create: true },
        contentType,
      })
      taken.add(candidate.toLowerCase())
      return candidate
    } catch (error) {
      // Taken meanwhile, or missed by the listing: try the next number.
      if (error instanceof FilesError && error.status === 412) {
        taken.add(candidate.toLowerCase())
        continue
      }
      throw error
    }
  }
}

/** One attachment saved: the line naming where it went, or why it was not saved. */
const saveOne = async (
  deps: SaveAttachmentsDeps,
  p: { accountId: string; authorization: string; folder: FileEntry; part: Pick['part']; taken: Set<string> }
): Promise<string | (Refused & { full?: boolean })> => {
  const { part } = p
  const name = storedName(part.name, part.type)
  let read: { bytes: Uint8Array; more: boolean }
  try {
    read = await deps.blobRead({
      accountId: p.accountId,
      authorization: p.authorization,
      blobId: part.blobId,
      limit: MAX_FILE_BYTES,
      name,
      type: part.type ?? 'application/octet-stream',
    })
  } catch (error) {
    // One unreadable attachment (gone, or too slow) is refused alone, so the
    // result still names what was saved and a retry makes no duplicates.
    const status = error instanceof JmapError ? ` (HTTP ${error.status})` : ''
    return { path: name, reason: `could not be read from the mailbox${status}; try this one again` }
  }
  const { bytes, more } = read
  if (more) {
    return { path: name, reason: `over the ${MAX_FILE_MB} MB a file can be` }
  }
  let saved: string | undefined
  try {
    const type = contentTypeFor(name, { mimeType: part.type ?? undefined })
    saved = await writeUnique(deps.files, p.authorization, p.folder, p.taken, name, bytes, type)
  } catch (error) {
    if (!(error instanceof FilesError) || error.notSetUp) {
      throw error
    }
    return { full: error.status === 507, path: name, reason: error.message }
  }
  if (saved === undefined) {
    return { path: name, reason: `the folder already holds ${name} and ${MAX_SUFFIX - 1} numbered copies` }
  }
  const path = displayPath([...p.folder.segments, saved])
  if (saved !== name) {
    return `${path} (${name} was taken)`
  }
  if (!part.name) {
    return `${path} (unnamed in the email)`
  }
  return saved === part.name ? path : `${path} (named "${part.name}" in the email)`
}

export const saveAttachments = async (
  deps: SaveAttachmentsDeps,
  ctx: { args: SaveAttachmentsArgs; token: string }
): Promise<ToolResult> => {
  const authorization = bearerAuthorization(ctx.token)
  try {
    const folder = await targetFolder(deps.files, authorization, ctx.args.folder, 'saved')
    if ('content' in folder) {
      return folder
    }
    const accountId = await deps.resolveAccountId(authorization)
    const emails = await deps.emailGetDetail({
      accountId,
      apiUrl: '',
      authorization,
      ids: [...new Set(ctx.args.emails.map((e) => e.emailId))],
      maxBodyValueBytes: METADATA_BODY_VALUE_BYTES,
    })
    const { picks, refused } = pickAttachments(ctx.args, emails)
    for (const rest of picks.slice(MAX_SAVED)) {
      refused.push({
        path: storedName(rest.part.name, rest.part.type),
        reason: `not tried: one call saves at most ${MAX_SAVED}; call again for the rest`,
      })
    }
    const fitting = picks.slice(0, MAX_SAVED).filter((pick) => {
      if ((pick.part.size ?? 0) <= MAX_FILE_BYTES) {
        return true
      }
      refused.push({
        path: storedName(pick.part.name, pick.part.type),
        reason: `${formatSize(pick.part.size ?? 0)}, over the ${MAX_FILE_MB} MB a file can be`,
      })
      return false
    })
    const into = folderPath(folder.segments)
    const full = await quotaProblem(
      deps.files,
      authorization,
      fitting.reduce((sum, pick) => sum + (pick.part.size ?? 0), 0)
    )
    if (full) {
      return batchResult({
        done: [],
        head: `Saved 0 attachment(s) to ${into}`,
        notDone: 'Not saved',
        refused,
        tail: full,
      })
    }
    // Case-insensitive, so a numbered name never lands beside one that differs only in case.
    const taken = new Set(
      (await deps.files.list(authorization, folder.segments)).children.map((c) => c.name.toLowerCase())
    )
    const done: string[] = []
    for (const [i, { part }] of fitting.entries()) {
      const outcome = await saveOne(deps, { accountId, authorization, folder, part, taken })
      if (typeof outcome === 'string') {
        done.push(outcome)
        continue
      }
      refused.push(outcome)
      // Full storage refuses every write after this one too.
      if (outcome.full) {
        for (const rest of fitting.slice(i + 1)) {
          refused.push({ path: storedName(rest.part.name, rest.part.type), reason: 'not tried: the storage is full' })
        }
        break
      }
    }
    return batchResult({ done, head: `Saved ${done.length} attachment(s) to ${into}`, notDone: 'Not saved', refused })
  } catch (error) {
    if (error instanceof JmapError) {
      return errorResult(
        `The mail server answered reading the emails with HTTP ${error.status}. Nothing was saved; try again.`
      )
    }
    return filesFailure(error)
  }
}

// --- live-deps wiring ----------------------------------------------------

export const makeLiveDeps = (live: JmapLive, files: FilesClient): SaveAttachmentsDeps => ({
  blobRead: async (p) => blobRead({ ...p, downloadUrl: (await live.getSession(p.authorization)).downloadUrl }),
  emailGetDetail: async (p) => emailGetDetail({ ...p, apiUrl: (await live.getSession(p.authorization)).apiUrl }),
  files,
  resolveAccountId: live.resolveAccountId,
})

// --- MCP registration ----------------------------------------------------

export const registerSaveAttachments = (
  server: McpServer,
  deps: SaveAttachmentsDeps,
  getToken: () => string,
  transfers: FileTransfers = ALL_TRANSFERS
): void => {
  server.registerTool(
    'save_attachments',
    {
      annotations: ACCOUNT_WRITE,
      description:
        "Save email attachments into a folder of the user's file storage, from up to " +
        `${MAX_EMAILS} emails and ${MAX_SAVED} attachments in one call: all attachments of each email, or the ones you name by blobId. ` +
        'Use it when the user wants attachments kept in their files ("put my 2025 invoices in a Taxes folder"): pass every email at once, by the ids search_emails returned. ' +
        'The files go from the mailbox to the files directly and never pass through the conversation. The folder must already exist; make a new one with create_folder first. ' +
        'Each file keeps its name; it never replaces a file, and a name the folder already has gets a number, such as "invoice (2).pdf". ' +
        'Returns the path each attachment was saved as, and names each one that was not, with why. ' +
        "To attach a file from the user's files to an email, pass its `path` in create_draft's or update_draft's attachments" +
        (transfers.downloads ? '; to get an attachment onto your own disk use download_attachment.' : '.'),
      inputSchema: z.object(saveAttachmentsShape),
      title: 'Save attachments',
    },
    (args) => saveAttachments(deps, { args: saveAttachmentsInput.parse(args), token: getToken() })
  )
}
