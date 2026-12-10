// Shared by the live Stalwart suites (`bun run test:stalwart`) that check what
// an IMAP client is served: a mail client such as Apple Mail reads a draft we
// staged over IMAP, not JMAP, so "the file is attached" has to hold there too.
//
// Just enough IMAP4rev2 (RFC 9051) for that: LOGIN, SELECT, UID SEARCH and one
// UID FETCH section at a time, so each answer carries at most one literal. The
// dev Stalwart serves IMAP over TLS on 993 with a self-signed certificate,
// which is why the certificate is not verified; this never leaves the test
// stack (infra/dev/stalwart/docker-compose.yml maps it to 9993).

import { connect, type TLSSocket } from 'node:tls'

export interface ImapSession {
  close(): void
  // The literal a single-section `UID FETCH` answers with, as raw bytes, or
  // null when the server answered without one.
  fetchSection(uid: number, section: string): Promise<Buffer | null>
  // The untagged lines and the tagged completion of one command, as text.
  run(command: string): Promise<string>
  // The UIDs in the selected mailbox whose Subject contains `subject`.
  searchSubject(subject: string): Promise<number[]>
}

const LITERAL_RE = /\{(\d+)\}\r\n/u
const SEARCH_RE = /^\* (?:SEARCH|ESEARCH)[^\r\n]*/mu
const UID_RE = /\d+/gu
const GREETING_RE = /^\* OK/mu

// Each command waits at most this long for its tagged completion.
const COMMAND_TIMEOUT_MS = 4000

export const openImap = async (p: {
  host: string
  mailbox: string
  password: string
  port: number
  user: string
}): Promise<ImapSession> => {
  const socket: TLSSocket = connect({ host: p.host, port: p.port, rejectUnauthorized: false })
  let buffered = Buffer.alloc(0)
  socket.on('data', (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk])
  })
  let tagCounter = 0

  // Everything up to and including the line that starts with `done`, read
  // from the latin1 view so byte offsets and string offsets agree.
  const until = async (done: RegExp): Promise<Buffer> => {
    const deadline = Date.now() + COMMAND_TIMEOUT_MS
    while (Date.now() < deadline) {
      const text = buffered.toString('latin1')
      const match = done.exec(text)
      if (match) {
        const lineEnd = text.indexOf('\r\n', match.index)
        if (lineEnd !== -1) {
          const out = buffered.subarray(0, lineEnd + 2)
          buffered = buffered.subarray(lineEnd + 2)
          return out
        }
      }
      await Bun.sleep(20)
    }
    throw new Error(`IMAP: no answer matching ${done} within ${COMMAND_TIMEOUT_MS} ms`)
  }

  const raw = async (command: string): Promise<Buffer> => {
    tagCounter += 1
    const tag = `t${tagCounter}`
    socket.write(`${tag} ${command}\r\n`)
    const out = await until(new RegExp(`^${tag} (OK|NO|BAD)`, 'mu'))
    const text = out.toString('latin1')
    if (!new RegExp(`^${tag} OK`, 'mu').test(text)) {
      throw new Error(`IMAP ${command.split(' ')[0]} failed: ${text.slice(-200)}`)
    }
    return out
  }

  await until(GREETING_RE)
  const quoted = (value: string): string => `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
  await raw(`LOGIN ${quoted(p.user)} ${quoted(p.password)}`)
  await raw(`SELECT ${quoted(p.mailbox)}`)

  return {
    close: () => {
      socket.end()
    },
    fetchSection: async (uid, section) => {
      const out = await raw(`UID FETCH ${uid} (${section})`)
      const text = out.toString('latin1')
      const literal = LITERAL_RE.exec(text)
      if (!literal) {
        return null
      }
      const start = literal.index + literal[0].length
      return Buffer.from(out.subarray(start, start + Number(literal[1])))
    },
    run: async (command) => (await raw(command)).toString('latin1'),
    searchSubject: async (subject) => {
      const text = (await raw(`UID SEARCH SUBJECT ${quoted(subject)}`)).toString('latin1')
      return (SEARCH_RE.exec(text)?.[0].match(UID_RE) ?? []).map(Number)
    },
  }
}
