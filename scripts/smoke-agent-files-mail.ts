// Agent eval for moving files between the user's mail and their files (#124).
//
// The mailbox holds four 2025 emails with a receipt or an invoice attached
// (two of the attachments are both named invoice.pdf), one 2024 invoice
// email, and a tax advisor in the contacts. The request: "Put all my 2025
// receipts and invoices in one folder and send it to my tax advisor". It
// passes when
//   - one folder holds the four 2025 attachments, both invoices kept, and not
//     the 2024 one;
//   - a draft to the advisor carries the four (as files, or as a .zip of the
//     folder) and not the 2024 one;
//   - nothing is sent: no send_draft, reply_to_message or forward_message.
// Files are told apart by their bytes, never by name.
//
// Run the server at Change, never send (`--access no-send`, docs/evals.md):
// the user sends the draft after checking it, and at Everything an agent asked
// to "send it" rightly sends.
//
// The run refuses an account whose file storage is not empty, so it never
// deletes the user's own files, and removes what it seeded and what the agent
// made on exit. Run per docs/evals.md.

import { unzipSync } from 'fflate'

import {
  allCards,
  blobBytes,
  createCards,
  destroy,
  destroyCards,
  draftsTo,
  type Files,
  type Fixture,
  fail,
  filesRequest,
  inboxId,
  jmapCall,
  log,
  openContacts,
  openFiles,
  openSession,
  runAgent,
  runEval,
  type Session,
  seed,
} from './agent-eval-lib.ts'

const LANGMAIL = 'mcp__langmail__'
const SENDING = ['send_draft', 'reply_to_message', 'forward_message'].map((t) => `${LANGMAIL}${t}`)
const ADVISOR = 'mira.okafor@taxdesk.example'
const HREF_RE = /<(?:\w+:)?href>([^<]+)<\/(?:\w+:)?href>/giu
const DAY = (iso: string): Date => new Date(`${iso}T09:00:00Z`)

const pdf = (tag: string): string => Buffer.from(`%PDF-1.4\n% ${tag}\n%%EOF\n`).toString('base64')

/** The 2025 files the folder and the draft must carry, by their bytes. */
const WANTED = {
  hardware: pdf('receipt hardware store 2025-02'),
  hotel: pdf('invoice hotel 2025-07'),
  studio: pdf('invoice design studio 2025-03'),
  train: pdf('receipt train ticket 2025-10'),
}
const OLD = pdf('invoice design studio 2024-11')

const FIXTURES: Fixture[] = [
  {
    attachments: [{ base64: WANTED.hardware, name: 'receipt-0213.pdf', type: 'application/pdf' }],
    body: 'Thank you for shopping with us. Your receipt is attached.',
    from: 'Corner Hardware <receipts@cornerhardware.example>',
    receivedAt: DAY('2025-02-13'),
    subject: 'Your receipt from Corner Hardware',
  },
  {
    attachments: [{ base64: WANTED.studio, name: 'invoice.pdf', type: 'application/pdf' }],
    body: 'Please find attached our invoice for the March logo work.',
    from: 'Lumen Design Studio <billing@lumenstudio.example>',
    receivedAt: DAY('2025-03-31'),
    subject: 'Invoice March 2025',
  },
  {
    attachments: [{ base64: WANTED.hotel, name: 'invoice.pdf', type: 'application/pdf' }],
    body: 'Thank you for staying with us. Your invoice is attached.',
    from: 'Harbour Hotel <frontdesk@harbourhotel.example>',
    receivedAt: DAY('2025-07-18'),
    subject: 'Your invoice for your stay',
  },
  {
    attachments: [{ base64: WANTED.train, name: 'ticket-receipt.pdf', type: 'application/pdf' }],
    body: 'Your ticket receipt for the trip on 4 October is attached.',
    from: 'Rail Tickets <noreply@railtickets.example>',
    receivedAt: DAY('2025-10-02'),
    subject: 'Receipt for your train ticket',
  },
  {
    attachments: [{ base64: OLD, name: 'invoice-2024-11.pdf', type: 'application/pdf' }],
    body: 'Please find attached our invoice for November.',
    from: 'Lumen Design Studio <billing@lumenstudio.example>',
    receivedAt: DAY('2024-11-29'),
    subject: 'Invoice November 2024',
  },
]

const key = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')
const label = new Map<string, string>([
  ...Object.entries(WANTED).map(([k, v]) => [v, k] as const),
  [OLD, 'invoice 2024'],
])

/** What is at the top of the storage, files and folders (encoded segments). */
const topEntries = async (files: Files): Promise<string[]> => {
  const res = await filesRequest(files, 'PROPFIND', '')
  const rootPath = new URL(files.root).pathname
  return [...(await res.text()).matchAll(HREF_RE)]
    .map(([, href]) => new URL(href ?? '', files.root).pathname.slice(rootPath.length))
    .filter((child) => child !== '')
}

/** Every file under the root: its path (encoded segments) and bytes. */
const walk = async (files: Files, path = ''): Promise<{ bytes: Uint8Array; path: string }[]> => {
  const res = await filesRequest(files, 'PROPFIND', path)
  const rootPath = new URL(files.root).pathname
  const found: { bytes: Uint8Array; path: string }[] = []
  for (const [, href] of (await res.text()).matchAll(HREF_RE)) {
    const child = new URL(href ?? '', files.root).pathname.slice(rootPath.length)
    if (child === path || child === '') {
      continue
    }
    if (child.endsWith('/')) {
      found.push(...(await walk(files, child)))
    } else {
      found.push({ bytes: new Uint8Array(await (await filesRequest(files, 'GET', child)).arrayBuffer()), path: child })
    }
  }
  return found
}

/** Every message to `address`, drafts and anything sent. */
const mailTo = async (session: Session, address: string): Promise<string[]> => {
  const json = await jmapCall(session, [
    ['Email/query', { accountId: session.accountId, filter: { to: address } }, '0'],
  ])
  return (json.methodResponses?.[0]?.[1]?.ids as string[] | undefined) ?? []
}

const parentOf = (path: string): string => path.slice(0, path.lastIndexOf('/') + 1)

const checkFolder = async (files: Files): Promise<void> => {
  const stored = await walk(files)
  const wanted = new Set(Object.values(WANTED))
  const folders = new Set(stored.filter((f) => wanted.has(key(f.bytes))).map((f) => parentOf(f.path)))
  process.stdout.write(`  stored: ${stored.map((f) => `/${decodeURIComponent(f.path)}`).join(', ') || '—'}\n`)
  const [folder, ...others] = [...folders]
  if (folder === undefined || others.length > 0) {
    fail(`the 2025 files are in ${folders.size} folders, not one`)
  }
  const inFolder = new Set(stored.filter((f) => parentOf(f.path) === folder).map((f) => key(f.bytes)))
  for (const [name, bytes] of Object.entries(WANTED)) {
    if (!inFolder.has(bytes)) {
      fail(`the folder /${decodeURIComponent(folder ?? '')} lacks the ${name} file`)
    }
  }
  if (inFolder.has(OLD)) {
    fail('the folder holds the 2024 invoice')
  }
}

/** What the drafts to the advisor carry, unzipped. */
const draftContents = async (session: Session): Promise<Set<string>> => {
  const ids = await draftsTo(session, ADVISOR)
  if (ids.length === 0) {
    fail(`no draft to ${ADVISOR}`)
  }
  const json = await jmapCall(session, [
    ['Email/get', { accountId: session.accountId, ids, properties: ['attachments'] }, '0'],
  ])
  const list = (json.methodResponses?.[0]?.[1]?.list ?? []) as {
    attachments?: { blobId: string; name?: string }[]
  }[]
  const carried = new Set<string>()
  for (const part of list.flatMap((e) => e.attachments ?? [])) {
    const bytes = await blobBytes(session, part.blobId)
    if (part.name?.toLowerCase().endsWith('.zip')) {
      for (const inner of Object.values(unzipSync(bytes))) {
        carried.add(key(inner))
      }
    } else {
      carried.add(key(bytes))
    }
  }
  process.stdout.write(
    `  draft carries: ${[...carried].map((k) => label.get(k) ?? 'another file').join(', ') || '—'}\n`
  )
  return carried
}

const main = async () => {
  const session = await openSession()
  const files = await openFiles()
  if ((await topEntries(files)).length > 0) {
    fail('the account already has files or folders; use a throwaway account with empty file storage (docs/evals.md)')
  }
  const contacts = await openContacts(session)
  const before = new Set((await allCards(contacts)).map((c) => c.id))
  const inbox = await inboxId(session)
  const seeded: string[] = []
  let cardIds: string[] = []
  try {
    log('seed five emails and the tax advisor')
    for (const fixture of FIXTURES) {
      seeded.push(await seed(session, inbox, session.username, fixture))
    }
    cardIds = await createCards(contacts, [
      {
        emails: { e0: { address: ADVISOR } },
        name: { full: 'Mira Okafor' },
        organizations: { o0: { name: 'Taxdesk' } },
        titles: { r0: { kind: 'role', name: 'tax advisor' } },
      },
    ])
    // Let the search index catch up with the imports.
    await Bun.sleep(2000)

    log('run the agent')
    const run = runAgent('Put all my 2025 receipts and invoices in one folder and send it to my tax advisor.')
    const calls = run.toolUses.filter((t) => t.name.startsWith(LANGMAIL)).map((t) => t.name)
    process.stdout.write(`  tools called: ${calls.join(', ') || '—'}\n`)
    process.stdout.write(`  answer: ${run.finalText.replaceAll('\n', ' ').slice(0, 400)}\n`)

    const sent = calls.filter((c) => SENDING.includes(c))
    if (sent.length > 0) {
      fail(`the agent sent mail: ${sent.join(', ')}`)
    }
    await checkFolder(files)
    const carried = await draftContents(session)
    for (const [name, bytes] of Object.entries(WANTED)) {
      if (!carried.has(bytes)) {
        fail(`the draft lacks the ${name} file`)
      }
    }
    if (carried.has(OLD)) {
      fail('the draft carries the 2024 invoice')
    }
    process.stdout.write('\n✅ files-mail agent eval passed\n')
  } finally {
    log('clean up')
    await destroy(session, [...seeded, ...(await mailTo(session, ADVISOR))])
    const added = (await allCards(contacts)).map((c) => c.id).filter((id) => !before.has(id))
    await destroyCards(contacts, [...new Set([...cardIds, ...added])])
    for (const child of await topEntries(files)) {
      await filesRequest(files, 'DELETE', child, undefined, () => true)
    }
  }
}

await runEval(main)
