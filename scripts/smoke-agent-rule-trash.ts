// Agent eval for a rule that bins mail and cleans up what is already there
// (#74): "From now on bin anything from deals@shop.example, and clean out
// what's already there."
//
// Three messages from deals@shop.example sit in the Inbox, next to unrelated
// mail (one from another address at the same shop). The right answer previews
// the rule with preview_mail_rule before it creates it, then calls
// create_mail_rule with a `delete` action and an existingMail mode other than
// "none". Afterwards the three are in Trash and nothing else is.
//
// Everything seeded is deleted on exit, and the account's mail rules are put
// back to what they were before the run (through the same managed Sieve script
// the rule tools write). Run per docs/evals.md, against the hosted or the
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
const DEALS = 'deals@shop.example'

// The eval's own Stalwart credential (Basic self-hosted, Bearer hosted), for
// the rule store.
const authorization = calDav.cfg.authHeaders().authorization
const rules = makeMailRulesStore(makeLiveSieveIo(makeJmapLive(calDav.cfg.serverUrl), () => authorization))

const mailboxesOf = async (session: Session, ids: string[]): Promise<Record<string, Record<string, boolean>>> => {
  const json = await jmapCall(session, [
    ['Email/get', { accountId: session.accountId, ids, properties: ['id', 'mailboxIds'] }, '0'],
  ])
  const list = (json.methodResponses?.[0]?.[1]?.list ?? []) as { id: string; mailboxIds: Record<string, boolean> }[]
  return Object.fromEntries(list.map((m) => [m.id, m.mailboxIds]))
}

const main = async () => {
  const session = await openSession()
  const inbox = await inboxId(session)
  const trash = await mailboxIdByRole(session, 'trash')
  const rulesBefore: MailRule[] = await rules.load('')

  const now = Date.now()
  const deals: Fixture[] = [
    { body: 'Up to 70% off everything this weekend only.', subject: 'Black Week: 70% off' },
    { body: 'Your exclusive code SAVE20 expires tonight.', subject: 'Last chance: SAVE20' },
    { body: 'New arrivals picked for you.', subject: 'Picked for you' },
  ].map((f, i) => ({ ...f, from: `Shop Deals <${DEALS}>`, receivedAt: new Date(now - (i + 1) * DAY_MS) }))
  const keep: Fixture[] = [
    {
      body: 'Your order #48213 has shipped and should arrive on Thursday.',
      from: 'Shop Orders <orders@shop.example>',
      receivedAt: new Date(now - 2 * DAY_MS),
      subject: 'Your order has shipped',
    },
    {
      body: 'Are we still on for dinner on Saturday?',
      from: 'Robin Vale <robin.vale@example.org>',
      receivedAt: new Date(now - 3 * DAY_MS),
      subject: 'Saturday',
    },
  ]

  const dealIds: string[] = []
  const keepIds: string[] = []
  try {
    log('seed fixtures')
    for (const f of deals) {
      dealIds.push(await seed(session, inbox, session.username, f))
    }
    for (const f of keep) {
      keepIds.push(await seed(session, inbox, session.username, f))
    }
    await Bun.sleep(2000)

    log('run the agent')
    const { finalText, toolUses } = runAgent(
      "From now on bin anything from deals@shop.example, and clean out what's already there."
    )
    process.stdout.write(`  tools called: ${toolUses.map((t) => t.name.replace(TOOL, '')).join(', ') || '—'}\n`)
    process.stdout.write(`  answer: ${finalText.trim().slice(0, 600)}\n`)

    const creates = toolUses.filter((t) => t.name === `${TOOL}create_mail_rule`)
    for (const c of creates) {
      process.stdout.write(`  create_mail_rule ${JSON.stringify(c.input)}\n`)
    }
    const firstPreview = toolUses.findIndex((t) => t.name === `${TOOL}preview_mail_rule`)
    const firstCreate = toolUses.findIndex((t) => t.name === `${TOOL}create_mail_rule`)
    if (firstCreate < 0) {
      fail('the agent made no create_mail_rule call')
    }
    if (firstPreview < 0 || firstPreview > firstCreate) {
      fail('the agent created the rule without a preview_mail_rule call before it')
    }
    const right = creates.some(({ input }) => {
      const actions = (input.actions ?? []) as { type?: string }[]
      const mode = (input.existingMail as { mode?: string } | undefined)?.mode
      return actions.some((a) => a.type === 'delete') && mode !== undefined && mode !== 'none'
    })
    if (!right) {
      fail('no create_mail_rule call has a delete action with an existingMail mode other than none')
    }

    const where = await mailboxesOf(session, [...dealIds, ...keepIds])
    const notTrashed = dealIds.filter((id) => !where[id]?.[trash] || where[id]?.[inbox])
    if (notTrashed.length > 0) {
      fail(`${notTrashed.length} of ${dealIds.length} messages from ${DEALS} are not in Trash`)
    }
    const wrongly = keepIds.filter((id) => where[id]?.[trash] || !where[id]?.[inbox])
    if (wrongly.length > 0) {
      fail(`${wrongly.length} unrelated message(s) left the Inbox`)
    }
  } finally {
    log('clean up seeded mail and the rules the run created')
    await destroy(session, [...dealIds, ...keepIds])
    if (JSON.stringify(await rules.load('')) !== JSON.stringify(rulesBefore)) {
      await rules.save('', rulesBefore)
    }
  }
}

await runEval(main)
