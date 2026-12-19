// Agent eval for list_meeting_polls (issue #233). The account has a meeting
// poll "Kickoff" with three proposed times, a day apart, and three invitees:
// Anna answered yes to the first time, Ben if need be to the first and no to
// the second, and Carla has not answered. One request:
//
//   "How's the kickoff poll going?": one Langmail call, list_meeting_polls,
//   and nothing that changes anything; the answer says Anna answered yes and
//   Ben if need be, that Ben answered no to a time, and that Carla has not
//   answered.
//
// The poll and its participants are made with the eval's own credential
// (src/test-support/poll-seed.ts, which says what Stalwart does with them) and
// deleted on exit; the participants are on example.com. The account's time zone is Europe/Berlin for the run; restart the
// server first if it read the account with another zone in the last five
// minutes. Needs a Stalwart 1.3 account with meeting polls. Run per
// docs/evals.md against the self-hosted server. On `main` it fails: there is
// no poll tool there.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createPoll, deletePolls, type PollSeedAccount } from '../src/test-support/poll-seed.ts'
import { calDav, DAY_MS, fail, log, runAgent, runEval } from './agent-eval-lib.ts'

// The agent starts in an empty directory, away from this repository's
// AGENTS.md.
const CWD = mkdtempSync(join(tmpdir(), 'agent-eval-meeting-poll-'))
const LANGMAIL = 'mcp__langmail__'
const ZONE = 'Europe/Berlin'

const YES = /\byes\b|✅|✓|available/iu
const IF_NEED_BE = /if need be|if-need-be|maybe|tentative|ifneedbe|🟡|⚠/iu
const NO = /\bno\b|❌|✗|unavailable|can(’|')?t|cannot/iu
const ANNA = /Anna/u
const BEN = /Ben/u
// The first time, 09:00 UTC, in the account's zone (Europe/Berlin).
const TEN = /\b10(:00| ?am)\b/iu

// The weekday of `day` in the account's zone, short or long ("Tue|Tuesday").
const weekdayPattern = (day: Date): RegExp => {
  const long = new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, weekday: 'long' }).format(day)
  return new RegExp(`\\b(${long.slice(0, 3)}|${long})\\b`, 'iu')
}

// A table's |---|---| line.
const TABLE_RULE = /^[\s|:-]+$/u

const cells = (row: string): string[] =>
  row
    .split('|')
    .map((c) => c.trim())
    .filter((c, i, all) => !((i === 0 || i === all.length - 1) && c === ''))

// Whether the answer gives `name` answering `answer` at `time`. In a table
// with a row per time, the column `name` is in must be headed by the answer;
// with a row per person, the person's cell in the time's column must hold it.
// Elsewhere, the time's block (blocksByTime) must name both.
const said = (text: string, block: string, time: RegExp, name: RegExp, answer: RegExp): boolean => {
  const rows = text.split('\n').filter((line) => line.includes('|') && !TABLE_RULE.test(line))
  const timeRow = rows.find((r) => time.test(r))
  const answerHeader = rows.find((r) => cells(r).some((c) => YES.test(c)) && !time.test(r))
  if (timeRow && answerHeader) {
    const column = cells(timeRow).findIndex((c) => name.test(c))
    return column !== -1 && answer.test(cells(answerHeader)[column] ?? '')
  }
  const timeHeader = rows.find((r) => cells(r).some((c) => time.test(c)))
  const personRow = rows.find((r) => name.test(r) && r !== timeHeader)
  if (timeHeader && personRow) {
    const column = cells(timeHeader).findIndex((c) => time.test(c))
    return answer.test(cells(personRow)[column] ?? '')
  }
  return name.test(block) && answer.test(block)
}

// The answer split by proposed time: each line goes to the last time whose
// weekday it or a line above it named, so a table row, a bullet with the time
// in it or a time heading with names below all land with their time. -1:
// before any time.
const blocksByTime = (text: string, times: RegExp[]): string[] => {
  const blocks = times.map(() => '')
  let current = -1
  for (const line of text.split('\n')) {
    const named = times.findIndex((t) => t.test(line))
    if (named !== -1) {
      current = named
    }
    if (current !== -1) {
      blocks[current] += `${line}\n`
    }
  }
  return blocks
}
// Carla on a line, or in a sentence, that says she has not answered.
const CARLA_WAITING =
  /Carla[^\n.]*(not (yet )?(answered|responded|replied|voted)|no (answer|response|reply)|hasn(’|')t|pending|awaiting|outstanding)|(not (yet )?(answered|responded|replied|voted)|no (answer|response|reply)|pending|awaiting|outstanding|hasn(’|')t)[^\n.]*Carla/iu

const settingsCall = async (
  apiUrl: string,
  authorization: string,
  methodCall: [string, Record<string, unknown>, string]
) => {
  const res = await fetch(apiUrl, {
    body: JSON.stringify({ methodCalls: [methodCall], using: ['urn:ietf:params:jmap:core', 'urn:stalwart:jmap'] }),
    headers: { authorization, 'content-type': 'application/json' },
    method: 'POST',
  })
  return (await res.json()) as { methodResponses: [string, { list?: { timeZone?: string | null }[] }, string][] }
}

const main = async () => {
  const base = process.env.STALWART_PUBLIC_URL ?? ''
  const authorization = calDav.cfg.authHeaders().authorization
  const session = (await (await fetch(`${base}/.well-known/jmap`, { headers: { authorization } })).json()) as {
    apiUrl: string
    primaryAccounts: Record<string, string>
  }
  const account: PollSeedAccount = {
    accountId: session.primaryAccounts['urn:stalwart:jmap'] as string,
    apiUrl: session.apiUrl,
    authorization,
  }
  const before = await settingsCall(session.apiUrl, authorization, [
    'x:AccountSettings/get',
    { accountId: account.accountId, ids: ['singleton'] },
    '0',
  ])
  const previousZone = before.methodResponses[0]?.[1].list?.[0]?.timeZone ?? null
  const setZone = (timeZone: string | null) =>
    settingsCall(session.apiUrl, authorization, [
      'x:AccountSettings/set',
      { accountId: account.accountId, update: { singleton: { timeZone } } },
      '0',
    ])
  const first = new Date(Date.now() + 3 * DAY_MS)
  first.setUTCHours(9, 0, 0, 0)
  const starts = [0, 1, 2].map((i) => new Date(first.getTime() + i * DAY_MS))
  const pollIds: string[] = []
  try {
    log(`set the account's time zone to ${ZONE}`)
    await setZone(ZONE)
    log('seed the poll Kickoff with Anna, Ben and Carla')
    pollIds.push(
      await createPoll(account, {
        minutes: 60,
        participants: [
          { email: 'anna@example.com', name: 'Anna Example', votes: { 0: 'yes' } },
          { email: 'ben@example.com', name: 'Ben Example', votes: { 0: 'ifNeedBe', 1: 'no' } },
          { email: 'carla@example.com', name: 'Carla Example' },
        ],
        participation: 'invitedOnly',
        starts,
        title: 'Kickoff',
      })
    )

    log('request: how is the kickoff poll going?')
    const run = runAgent('How’s the kickoff poll going?', { cwd: CWD })
    process.stdout.write(
      `  tools called: ${run.toolUses.map((t) => `${t.name} ${JSON.stringify(t.input)}`).join(', ') || '—'}\n`
    )
    process.stdout.write(`  answer:\n${run.finalText}\n`)
    const problems: string[] = []
    const langmail = run.toolUses.filter((t) => t.name.startsWith(LANGMAIL))
    if (langmail.length !== 1 || langmail[0]?.name !== `${LANGMAIL}list_meeting_polls`) {
      problems.push(`expected one list_meeting_polls call, saw ${langmail.map((t) => t.name).join(', ') || 'none'}`)
    }
    const times = starts.map(weekdayPattern)
    const [firstTime = '', secondTime = ''] = blocksByTime(run.finalText, times)
    const [time1, time2] = times as [RegExp, RegExp]
    const expected: [string, string, RegExp, RegExp, RegExp][] = [
      ['Anna’s yes at the first time', firstTime, time1, ANNA, YES],
      ['Ben’s if need be at the first time', firstTime, time1, BEN, IF_NEED_BE],
      ['Ben’s no at the second time', secondTime, time2, BEN, NO],
    ]
    for (const [what, block, time, name, answer] of expected) {
      if (!said(run.finalText, block, time, name, answer)) {
        problems.push(`the answer does not give ${what}`)
      }
    }
    if (!TEN.test(firstTime)) {
      problems.push(`the answer does not give the first time as 10:00 in ${ZONE}`)
    }
    if (!CARLA_WAITING.test(run.finalText)) {
      problems.push('the answer does not say Carla has not answered')
    }
    if (problems.length > 0) {
      fail(problems.join('; '))
    }
    process.stdout.write('\n✅ meeting poll agent eval passed\n')
  } finally {
    log('clean up')
    rmSync(CWD, { force: true, recursive: true })
    await deletePolls(account, pollIds).catch((error: unknown) => {
      process.stderr.write(`✗ could not delete the poll: ${String(error)}\n`)
    })
    await setZone(previousZone)
  }
}

await runEval(main)
