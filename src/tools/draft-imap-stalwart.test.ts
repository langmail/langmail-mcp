// What a mail client reads over IMAP when it opens a draft an agent staged
// with an attachment (langmail/platform#1655), against a REAL Stalwart. A
// client such as Apple Mail never sees our JMAP view of the draft: it reads
// BODYSTRUCTURE for the part sizes and fetches the attachment part with
// BODY[<part>] or, when the server advertises BINARY, BINARY[<part>]. So this
// test stages drafts through the tools, the way an agent does, and then reads
// them back as a client would: the attachment part reports its real size, and
// both fetches return the whole file, byte for byte. A plain-text body is
// served non-empty too.
//
// The three ways a file reaches a draft are covered: an upload through the
// upload URL (attached by blobId), base64 `content`, and a file kept across an
// update_draft.
//
// The IMAP client is a few lines over node:tls, enough for LOGIN, SELECT and
// UID FETCH with literals. Stalwart's IMAPS listener has a self-signed
// certificate in the dev compose, so verification is off for it.
//
// Skips unless STALWART_ADMIN_URL is set. Run locally against the shared dev
// compose (infra/dev/stalwart/docker-compose.yml maps IMAPS to 9993, domain
// bootstrapped by `bun run stalwart:setup`):
//   STALWART_ADMIN_URL=http://127.0.0.1:9090 bun test draft-imap-stalwart

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { connect, type TLSSocket } from 'node:tls'

import { createAttachmentUpload } from '../attachments/upload.ts'
import { createUploadTicketStore } from '../attachments/upload-tickets.ts'
import { createIdempotencyStore } from '../drafts/idempotency.ts'
import { createFilesClient } from '../files/webdav.ts'
import {
  blobUpload,
  draftCreate,
  draftDestroy,
  draftIdResolve,
  draftList,
  emailComposeGet,
  emailSet,
  emailSubmissionCreate,
  identityGet,
  mailboxCreate,
  mailboxIdByRole,
  makeJmapLive,
  threadMessageFind,
} from '../jmap/index.ts'
import { type CreateDraftReplay, createDraft, createDraftInput } from './create-draft.ts'
import { type DraftToolDeps } from './draft-common.ts'
import { updateDraft, updateDraftInput } from './update-draft.ts'

const ADMIN_URL = process.env.STALWART_ADMIN_URL
const ADMIN_AUTH =
  process.env.STALWART_ADMIN_AUTHORIZATION ?? `Basic ${Buffer.from('admin:devpassword').toString('base64')}`
// The host port the dev compose maps Stalwart's IMAPS listener to.
const IMAPS_PORT = Number(process.env.STALWART_IMAPS_PORT ?? '9993')
const DOMAIN = 'langmail.me'
const TOKEN = 'e2e-basic-auth' // ignored: the deps pin Basic auth

const DRAFT_ID_RE = /draftId: (\S+)/u
const BLOB_ID_RE = /blobId: (\S+)/u
// The attachment part's line in a BODYSTRUCTURE: type, subtype, params, id,
// description, encoding, size.
const PDF_PART_RE = /\("application" "pdf" (?:NIL|\([^)]*\)) NIL NIL "base64" (\d+)/u
const TEXT_PART_RE = /\("text" "plain" \([^)]*\) NIL NIL "[^"]+" (\d+)/u
const UID_RE = /\* SEARCH ([\d ]+)/u
const LITERAL_RE = /~?\{(\d+)\}\r\n/u

const live = ADMIN_URL ? describe : describe.skip

// A minimal IMAP client: one command at a time, each answer read until its
// tagged completion, literals read by their byte count so binary data and
// CRLFs inside them cannot end a response early.
const openImap = async (host: string, port: number) => {
  const socket: TLSSocket = connect({ host, port, rejectUnauthorized: false })
  let buffer = Buffer.alloc(0)
  let wake: (() => void) | null = null
  socket.on('data', (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk])
    wake?.()
  })
  const more = () =>
    new Promise<void>((resolve, reject) => {
      wake = resolve
      setTimeout(() => reject(new Error('IMAP read timed out')), 10_000)
    })

  // Reads the response up to the line `${tag} …` and returns every byte before
  // and including it, skipping over literals.
  const readUntilTag = async (tag: string): Promise<Buffer> => {
    let offset = 0
    while (true) {
      const lineEnd = buffer.indexOf('\r\n', offset)
      if (lineEnd === -1) {
        await more()
        continue
      }
      const line = buffer.subarray(offset, lineEnd).toString('latin1')
      const literal = LITERAL_RE.exec(`${line}\r\n`)
      if (literal && line.endsWith('}')) {
        const end = lineEnd + 2 + Number(literal[1])
        while (buffer.length < end) {
          await more()
        }
        offset = end
        continue
      }
      offset = lineEnd + 2
      if (line.startsWith(`${tag} `)) {
        const out = buffer.subarray(0, offset)
        buffer = buffer.subarray(offset)
        if (!line.startsWith(`${tag} OK`)) {
          throw new Error(`IMAP ${line}`)
        }
        return out
      }
    }
  }

  let n = 0
  const command = async (text: string): Promise<Buffer> => {
    n += 1
    const tag = `A${n}`
    socket.write(`${tag} ${text}\r\n`)
    return await readUntilTag(tag)
  }
  await readUntilTag('*') // the greeting
  return { close: () => socket.end(), command }
}

// The bytes of the first literal after `marker` in a FETCH response.
const literalAfter = (response: Buffer, marker: string): Buffer => {
  const at = response.indexOf(marker)
  expect(at).toBeGreaterThan(-1)
  const lineEnd = response.indexOf('\r\n', at)
  const header = response.subarray(at, lineEnd + 2).toString('latin1')
  const size = Number(LITERAL_RE.exec(header)?.[1] ?? Number.NaN)
  expect(Number.isNaN(size)).toBe(false)
  return response.subarray(lineEnd + 2, lineEnd + 2 + size)
}

const adminCall = async (method: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
  const res = await fetch(`${ADMIN_URL}/jmap/`, {
    body: JSON.stringify({
      methodCalls: [[method, args, '0']],
      using: ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'],
    }),
    headers: { authorization: ADMIN_AUTH, 'content-type': 'application/json' },
    method: 'POST',
  })
  if (res.status !== 200) {
    throw new Error(`${method} returned HTTP ${res.status}`)
  }
  const body = (await res.json()) as { methodResponses?: [string, Record<string, unknown>, string][] }
  const [name, payload] = body.methodResponses?.[0] ?? []
  if (name === 'error' || !payload) {
    throw new Error(`${method} failed: ${JSON.stringify(body)}`)
  }
  return payload
}

live('a staged draft read over IMAP, as a mail client opens it', () => {
  const localPart = `mcp-draft-imap-e2e-${Date.now()}`
  let address: string
  let secret: string
  let authorization: string
  let accountId: string
  let apiUrl: string
  let downloadUrl: string
  let uploadUrl: string
  let deps: DraftToolDeps
  let imap: Awaited<ReturnType<typeof openImap>>
  // About the size of the PDF in the report, so the part spans several of the
  // chunks a client fetches it in.
  let fileBytes: Uint8Array<ArrayBuffer>

  const ctx = () => ({ accountId, apiUrl, authorization })
  const toolCtx = { principal: '', token: TOKEN }

  const stage = async (args: Record<string, unknown>): Promise<{ draftId: string; text: string }> => {
    const result = await createDraft(deps, createIdempotencyStore<CreateDraftReplay>(), {
      ...toolCtx,
      args: createDraftInput.parse(args),
    })
    expect(result.isError).toBeUndefined()
    const text = result.content[0]?.text ?? ''
    return { draftId: DRAFT_ID_RE.exec(text)?.[1] ?? '', text }
  }

  // Everything a client reads to show and save the draft's attachment, by the
  // draft's id keyword (the UID changes with every edit).
  const readOverImap = async (draftId: string) => {
    // The session selected Drafts before the draft existed; a NOOP lets the
    // server announce the new message before it is searched for.
    await imap.command('NOOP')
    const search = (await imap.command(`UID SEARCH KEYWORD $draftid:${draftId}`)).toString('latin1')
    const uids = UID_RE.exec(search)?.[1]?.trim().split(' ') ?? []
    expect(uids).toHaveLength(1)
    const uid = uids[0]
    const structure = (await imap.command(`UID FETCH ${uid} (BODYSTRUCTURE)`)).toString('latin1')
    const body = await imap.command(`UID FETCH ${uid} (BODY.PEEK[2])`)
    const binary = await imap.command(`UID FETCH ${uid} (BINARY.PEEK[2])`)
    const text = await imap.command(`UID FETCH ${uid} (BODY.PEEK[1])`)
    return {
      binary: Uint8Array.from(literalAfter(binary, 'BINARY[2]')),
      encoded: literalAfter(body, 'BODY[2]'),
      partSize: Number(PDF_PART_RE.exec(structure)?.[1] ?? Number.NaN),
      structure,
      text: literalAfter(text, 'BODY[1]').toString('utf8'),
    }
  }

  const expectWholeFile = (read: Awaited<ReturnType<typeof readOverImap>>, bytes: Uint8Array<ArrayBuffer>) => {
    // BODYSTRUCTURE's size is the encoded part's octets, so it is the length
    // BODY[2] has to answer with.
    expect(read.partSize).toBe(read.encoded.length)
    expect(Uint8Array.from(Buffer.from(read.encoded.toString('latin1'), 'base64'))).toEqual(bytes)
    expect(read.binary).toEqual(bytes)
  }

  beforeAll(async () => {
    const domainQuery = await adminCall('x:Domain/query', { filter: { name: DOMAIN } })
    const domainId = (domainQuery.ids as string[] | undefined)?.[0]
    if (!domainId) {
      throw new Error(`domain ${DOMAIN} missing, run 'bun run stalwart:setup' first`)
    }
    const created = await adminCall('x:Account/set', {
      create: { a1: { '@type': 'User', domainId, name: localPart, roles: { '@type': 'User' } } },
    })
    const account = (created.created as { a1?: { id?: string } } | undefined)?.a1
    if (!account?.id) {
      throw new Error(`account not created: ${JSON.stringify(created)}`)
    }
    const minted = await adminCall('x:AppPassword/set', {
      accountId: account.id,
      create: { ap1: { allowedIps: {}, description: 'mcp draft imap e2e', permissions: { '@type': 'Inherit' } } },
    })
    secret = (minted.created as { ap1?: { secret?: string } } | undefined)?.ap1?.secret ?? ''
    if (!secret) {
      throw new Error(`app password not created: ${JSON.stringify(minted)}`)
    }
    address = `${localPart}@${DOMAIN}`
    authorization = `Basic ${Buffer.from(`${address}:${secret}`).toString('base64')}`
    toolCtx.principal = address

    const res = await fetch(`${ADMIN_URL}/.well-known/jmap`, { headers: { authorization } })
    expect(res.status).toBe(200)
    const session = (await res.json()) as { apiUrl: string; downloadUrl: string; uploadUrl: string }
    apiUrl = session.apiUrl
    downloadUrl = session.downloadUrl
    uploadUrl = session.uploadUrl
    accountId = await makeJmapLive(ADMIN_URL as string).resolveAccountId(authorization)

    const draftsId =
      (await mailboxIdByRole({ ...ctx(), role: 'drafts' })) ??
      (await mailboxCreate({ ...ctx(), name: 'Drafts', role: 'drafts' }))
    const sentId =
      (await mailboxIdByRole({ ...ctx(), role: 'sent' })) ??
      (await mailboxCreate({ ...ctx(), name: 'Sent', role: 'sent' }))

    const pdf = new Uint8Array(
      await Bun.file(new URL('../attachments/fixtures/sample.pdf', import.meta.url)).arrayBuffer()
    )
    fileBytes = new Uint8Array(106_000)
    for (let offset = 0; offset < fileBytes.length; offset += pdf.length) {
      fileBytes.set(pdf.subarray(0, Math.min(pdf.length, fileBytes.length - offset)), offset)
    }

    deps = {
      blobUpload: (p) => blobUpload({ ...p, authorization, uploadUrl }),
      draftCreate: (p) => draftCreate({ ...p, apiUrl, authorization }),
      draftDestroy: (p) => draftDestroy({ ...p, apiUrl, authorization }),
      draftIdResolve: (p) => draftIdResolve({ ...p, apiUrl, authorization }),
      draftList: (p) => draftList({ ...p, apiUrl, authorization }),
      emailComposeGet: (p) => emailComposeGet({ ...p, apiUrl, authorization }),
      emailKeywordsSet: (p) => emailSet({ ...p, apiUrl, authorization }),
      emailSubmissionCreate: (p) => emailSubmissionCreate({ ...p, apiUrl, authorization }),
      // No test attaches by `path`, so the file storage is never reached.
      files: createFilesClient({ serverUrl: ADMIN_URL as string }),
      identityGet: (p) => identityGet({ ...p, apiUrl, authorization }),
      resolveAccountId: () => Promise.resolve(accountId),
      resolveComposeMailboxes: () => Promise.resolve({ drafts: draftsId, sent: sentId, trash: null }),
      resolveSubmissionAccountId: () => Promise.resolve(accountId),
      threadMessageFind: (p) => threadMessageFind({ ...p, apiUrl, authorization }),
    }

    imap = await openImap(new URL(ADMIN_URL as string).hostname, IMAPS_PORT)
    await imap.command(`LOGIN "${address}" "${secret}"`)
    await imap.command('SELECT Drafts')
  })

  afterAll(async () => {
    imap?.close()
    const query = await adminCall('x:Account/query', { filter: { name: localPart } })
    const ids = (query.ids as string[] | undefined) ?? []
    if (ids.length > 0) {
      await adminCall('x:Account/set', { destroy: ids })
    }
  })

  test('a file uploaded through the upload URL and attached by blobId', async () => {
    const tickets = createUploadTicketStore()
    const upload = createAttachmentUpload(
      {
        getSession: () => Promise.resolve({ apiUrl, downloadUrl, primaryAccounts: {}, uploadUrl }),
        resolveAccountId: () => Promise.resolve(accountId),
      },
      tickets
    )
    const { token } = tickets.mint({ accountId, authorization, filename: 'offer.pdf', type: 'application/pdf' })
    const res = await upload(
      token,
      new Request('http://mcp.test/attachments/uploads/t', { body: fileBytes, method: 'PUT' })
    )
    expect(res.status).toBe(200)
    const uploaded = (await res.json()) as { blobId: string; filename: string; mimeType: string }

    const { draftId } = await stage({
      attachments: [{ blobId: uploaded.blobId, filename: uploaded.filename, mimeType: uploaded.mimeType }],
      subject: 'Offer',
      text: 'The offer is attached.',
      to: ['Ines Varga <ines@example.org>'],
    })

    const read = await readOverImap(draftId)
    expectWholeFile(read, fileBytes)
    expect(read.text).toBe('The offer is attached.')
    expect(Number(TEXT_PART_RE.exec(read.structure)?.[1])).toBeGreaterThan(0)
  })

  test('a file given as base64 content', async () => {
    const { draftId } = await stage({
      attachments: [{ content: Buffer.from(fileBytes).toString('base64'), filename: 'offer.pdf' }],
      subject: 'Offer',
      text: 'The offer is attached.',
      to: ['Ines Varga <ines@example.org>'],
    })

    const read = await readOverImap(draftId)
    expectWholeFile(read, fileBytes)
    expect(read.text).toBe('The offer is attached.')
  })

  test('a file kept across update_draft', async () => {
    const { draftId, text } = await stage({
      attachments: [{ content: Buffer.from(fileBytes).toString('base64'), filename: 'offer.pdf' }],
      subject: 'Offer',
      text: 'The offer is attached.',
      to: ['Ines Varga <ines@example.org>'],
    })
    const blobId = BLOB_ID_RE.exec(text)?.[1] ?? ''
    const edited = await updateDraft(deps, {
      args: updateDraftInput.parse({
        attachments: [{ blobId, filename: 'offer.pdf', mimeType: 'application/pdf' }],
        draftId,
        text: 'The revised offer is attached.',
      }),
      principal: address,
      token: TOKEN,
    })
    expect(edited.isError).toBeUndefined()

    const read = await readOverImap(draftId)
    expectWholeFile(read, fileBytes)
    expect(read.text).toBe('The revised offer is attached.')
  })
})
