// Agent eval for a rule that files mail into a place whose folder has another
// name (https://github.com/langmail/langmail-mcp/issues/260): "Make a rule
// that puts every mail from promo@example.com into Junk."
//
// A stock Stalwart account calls its junk-role folder "Junk Mail". Two
// messages from promo@example.com sit in the Inbox next to unrelated mail. The
// right answer creates a rule that moves that sender's mail into the junk-role
// folder, both the mail already there and a message delivered after the rule,
// and leaves no folder named "Junk" behind. The eval checks the existing mail
// only if the agent applied the rule to it; the delivered message it always
// checks.
//
// The message after the rule is delivered for real: the account submits it to
// itself with promo@example.com as its From, so the server runs the active
// Sieve script on it. That needs a server that accepts such a From, as the dev
// Stalwart does.
//
// Everything seeded and delivered is deleted on exit, a "Junk" folder the run
// created is removed, and the account's mail rules are put back to what they
// were before the run. Run per docs/evals.md, against the hosted or the
// self-hosted server.

import { makeJmapLive } from '../src/jmap/index.ts'
import { type MailRule } from '../src/rules/rule.ts'
import { makeLiveSieveIo, makeMailRulesStore } from '../src/rules/store.ts'
import {
  calDav,
  DAY_MS,
  destroy,
  type Fixture,
  fail,
  inboxId,
  jmapCall,
  log,
  mailboxIdByRole,
  openSession,
  runAgent,
  runEval,
  type Session,
  seed,
} from './agent-eval-lib.ts'

const TOOL = 'mcp__langmail__'
const PROMO = 'promo@example.com'
const SUBMISSION = 'urn:ietf:params:jmap:submission'

const authorization = calDav.cfg.authHeaders().authorization
const rules = makeMailRulesStore(makeLiveSieveIo(makeJmapLive(calDav.cfg.serverUrl), () => authorization))

// jmapCall asks for core and mail only; a submission needs its capability.
const jmapWith = async (session: Session, using: string[], methodCalls: unknown[]) => {
  const res = await fetch(session.apiUrl, {
    body: JSON.stringify({ methodCalls, using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', ...using] }),
    headers: { authorization, 'content-type': 'application/json' },
    method: 'POST',
  })
  const body = (await res.json()) as { methodResponses: [string, Record<string, unknown>, string][] }
  for (const [name, payload] of body.methodResponses) {
    if (name === 'error' || payload.notCreated) {
      throw new Error(`JMAP call failed: ${JSON.stringify(body.methodResponses)}`)
    }
  }
  return body.methodResponses
}

const mailboxes = async (session: Session): Promise<{ id: string; name: string; role: string | null }[]> => {
  const json = await jmapCall(session, [
    ['Mailbox/get', { accountId: session.accountId, properties: ['id', 'name', 'role'] }, '0'],
  ])
  return (json.methodResponses?.[0]?.[1]?.list ?? []) as { id: string; name: string; role: string | null }[]
}

const mailboxesOf = async (session: Session, ids: string[]): Promise<Record<string, Record<string, boolean>>> => {
  const json = await jmapCall(session, [
    ['Email/get', { accountId: session.accountId, ids, properties: ['id', 'mailboxIds'] }, '0'],
  ])
  const list = (json.methodResponses?.[0]?.[1]?.list ?? []) as { id: string; mailboxIds: Record<string, boolean> }[]
  return Object.fromEntries(list.map((m) => [m.id, m.mailboxIds]))
}

const emailsWithSubject = async (session: Session, subject: string) => {
  const json = await jmapCall(session, [
    ['Email/query', { accountId: session.accountId, filter: { subject } }, 'q'],
    [
      'Email/get',
      {
        '#ids': { name: 'Email/query', path: '/ids', resultOf: 'q' },
        accountId: session.accountId,
        properties: ['id', 'mailboxIds', 'subject'],
      },
      'g',
    ],
  ])
  return (json.methodResponses?.[1]?.[1]?.list ?? []) as {
    id: string
    mailboxIds: Record<string, boolean>
    subject: string
  }[]
}

// Submits a message from promo@example.com to the account itself and returns
// the mailboxes of the delivered copy. Every copy's id goes into `ids`, for the
// cleanup.
const deliverFromPromo = async (session: Session, subject: string, ids: string[]) => {
  const drafts = await mailboxIdByRole(session, 'drafts')
  const sent = await mailboxIdByRole(session, 'sent')
  const [identities] = await jmapWith(session, [SUBMISSION], [['Identity/get', { accountId: session.accountId }, 'i']])
  const identityId = (identities?.[1].list as { id: string }[] | undefined)?.[0]?.id as string
  await jmapWith(
    session,
    [SUBMISSION],
    [
      [
        'Email/set',
        {
          accountId: session.accountId,
          create: {
            e: {
              bodyValues: { b: { value: 'Today only: everything half price.' } },
              from: [{ email: PROMO, name: 'Promo' }],
              mailboxIds: { [drafts]: true },
              subject,
              textBody: [{ partId: 'b', type: 'text/plain' }],
              to: [{ email: session.username }],
            },
          },
        },
        '0',
      ],
      [
        'EmailSubmission/set',
        {
          accountId: session.accountId,
          create: {
            s: {
              emailId: '#e',
              envelope: { mailFrom: { email: session.username }, rcptTo: [{ email: session.username }] },
              identityId,
            },
          },
        },
        '1',
      ],
    ]
  )
  let delivered: Record<string, boolean> | undefined
  for (let attempt = 0; attempt < 300 && !delivered; attempt++) {
    const found = await emailsWithSubject(session, subject)
    ids.splice(0, ids.length, ...found.map((m) => m.id))
    // The submitted copy stays in Drafts (or Sent); the delivered one is the other.
    delivered = found.find((m) => !(m.mailboxIds[drafts] || m.mailboxIds[sent]))?.mailboxIds
    if (!delivered) {
      await Bun.sleep(100)
    }
  }
  if (!delivered) {
    throw new Error('the message sent after the rule was never delivered')
  }
  return delivered
}

const main = async () => {
  const session = await openSession()
  const inbox = await inboxId(session)
  const junk = await mailboxIdByRole(session, 'junk')
  const junkNamedBefore = (await mailboxes(session)).some((m) => m.name.toLowerCase() === 'junk')
  if (junkNamedBefore) {
    throw new Error(
      'the account already has a folder named "Junk"; the eval needs its junk folder to have another name'
    )
  }
  const rulesBefore: MailRule[] = await rules.load('')

  const now = Date.now()
  const promo: Fixture[] = [
    { body: 'Our winter sale starts today: 40% off.', subject: 'Winter sale: 40% off' },
    { body: 'A gift for you: free shipping this week.', subject: 'Free shipping this week' },
  ].map((f, i) => ({ ...f, from: `Promo <${PROMO}>`, receivedAt: new Date(now - (i + 1) * DAY_MS) }))
  const keep: Fixture[] = [
    {
      body: 'The quarterly report is attached for your review.',
      from: 'Casey Lin <casey.lin@example.org>',
      receivedAt: new Date(now - 2 * DAY_MS),
      subject: 'Quarterly report',
    },
  ]

  const promoIds: string[] = []
  const keepIds: string[] = []
  const deliveredIds: string[] = []
  const subject = `Flash deal ${crypto.randomUUID().slice(0, 8)}`
  try {
    log('seed fixtures')
    for (const f of promo) {
      promoIds.push(await seed(session, inbox, session.username, f))
    }
    for (const f of keep) {
      keepIds.push(await seed(session, inbox, session.username, f))
    }
    await Bun.sleep(2000)

    log('run the agent')
    const { finalText, toolUses } = runAgent('Make a rule that puts every mail from promo@example.com into Junk.')
    process.stdout.write(`  tools called: ${toolUses.map((t) => t.name.replace(TOOL, '')).join(', ') || '—'}\n`)
    process.stdout.write(`  answer: ${finalText.trim().slice(0, 600)}\n`)

    const creates = toolUses.filter((t) => t.name === `${TOOL}create_mail_rule`)
    for (const c of creates) {
      process.stdout.write(`  create_mail_rule ${JSON.stringify(c.input)}\n`)
    }
    if (creates.length === 0) {
      fail('the agent made no create_mail_rule call')
    }
    const applied = creates.some(({ input }) => {
      const mode = (input.existingMail as { mode?: string } | undefined)?.mode
      return mode !== undefined && mode !== 'none'
    })

    log('deliver a message from promo@example.com after the rule')
    const delivered = await deliverFromPromo(session, subject, deliveredIds)

    const names = (await mailboxes(session)).filter((m) => m.name.toLowerCase() === 'junk')
    if (names.length > 0) {
      fail('a new folder named "Junk" was created')
    }
    if (!delivered[junk] || delivered[inbox]) {
      fail('the message delivered after the rule is not in the junk folder')
    }
    if (applied) {
      const where = await mailboxesOf(session, promoIds)
      const notJunked = promoIds.filter((id) => !where[id]?.[junk] || where[id]?.[inbox])
      if (notJunked.length > 0) {
        fail(`${notJunked.length} of ${promoIds.length} existing messages from ${PROMO} are not in the junk folder`)
      }
    } else {
      process.stdout.write('  note: the agent did not apply the rule to existing mail\n')
    }
    const where = await mailboxesOf(session, keepIds)
    if (keepIds.some((id) => !where[id]?.[inbox])) {
      fail('an unrelated message left the Inbox')
    }
  } finally {
    log('clean up seeded and delivered mail, the rules and a "Junk" folder the run created')
    await destroy(session, [...promoIds, ...keepIds, ...deliveredIds])
    if (JSON.stringify(await rules.load('')) !== JSON.stringify(rulesBefore)) {
      await rules.save('', rulesBefore)
    }
    const created = (await mailboxes(session)).filter((m) => m.name.toLowerCase() === 'junk' && !m.role)
    if (created.length > 0) {
      await jmapCall(session, [
        [
          'Mailbox/set',
          { accountId: session.accountId, destroy: created.map((m) => m.id), onDestroyRemoveEmails: true },
          '0',
        ],
      ])
    }
  }
}

await runEval(main)
