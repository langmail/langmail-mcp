---
type: upstream
title: Stalwart's Email/query cannot find a message by its Message-ID
description: On Stalwart 1.2.2 an Email/query `header` condition (RFC 8621 §4.4.1) matches nothing, not even the presence form `["Message-ID"]`, and a `text` condition does not search the Message-ID either. A task Apple Mail made names its email only by Message-ID, so list_tasks reads the Message-IDs of the mail received before the task was created and matches them itself (`emailIdsByMessageId` in `src/jmap/email.ts`); drafts keep their links in keywords.
status: open
observed: 1.2.2
owner: dominik
tags: [stalwart, jmap, email, search]
---

# Stalwart's Email/query cannot find a message by its Message-ID

## Observe

Checked on the dev Stalwart (1.2.2, `infra/dev/stalwart/docker-compose.yml`)
on 2026-12-07, while building `create_task` (langmail/langmail-mcp#89):

1. Two messages with `Message-ID: <inv-1-…@billing.example.com>` and
   `<inv-2-…@billing.example.com>` were imported into the Inbox with
   `Email/import`, and a `text` query for a word of their body found both,
   so the search index had caught up.
2. Each of these Email/query filters answered `ids: []`:
   - `{ header: ["Message-ID", "<inv-1-…@billing.example.com>"] }`
   - `{ header: ["Message-ID", "inv-1-…@billing.example.com"] }`
   - `{ header: ["Message-ID"] }` (any message that has the header)
   - `{ text: "inv-1-…@billing.example.com" }`, with and without the brackets,
     and the local part alone
   - an `OR` of the `header` conditions
3. `Email/get` with `properties: ["messageId"]` returns the Message-IDs as
   expected.

`src/tools/tasks-stalwart.test.ts` (`bun run test:stalwart`) replays the
`header` query.

## Why it matters

A task Apple Mail makes ("remind me about this") carries only
`URL:message:%3C<Message-ID>%3E`. `list_tasks` prints the id of a task's
email so `get_email` opens it in one call, which needs the JMAP id behind
that Message-ID. Composition hit the same gap earlier: a reply draft's
`In-Reply-To` cannot be resolved by query either.

## Workaround

- `emailIdsByMessageId` in `src/jmap/email.ts`: for each task, the
  Message-IDs of the 200 newest messages received up to an hour after the
  task's `CREATED`, read in one request with every other task's (eight tasks
  at most, Stalwart's `maxCallsInRequest` of 16), matched on the client. An
  email outside that window is not found, and `list_tasks` prints its
  Message-ID instead.
- `create_task` writes the JMAP email id on the task as well
  (`X-JMAP-EMAIL-ID`, `src/caldav/vtodo.ts`), so its own tasks need no
  lookup.
- Drafts keep the message they answer and their stable id in keywords
  (`DRAFT_REPLY_TO_KEYWORD_PREFIX`, `DRAFT_ID_KEYWORD_PREFIX` in
  `src/jmap/drafts.ts`).

## Upstream

Not reported yet; the support portal shows no report of it (searched
2026-12-07; topic 2021 is about `subject`/`header` and a leading `[tag]`,
not this). Root cause not read in source. Proposed fix: index the
Message-ID header (or the headers RFC 8621 §4.4.1 lets a client query) so a
`header` condition matches.

## Drop workaround when

A Stalwart release answers an Email/query
`{ header: ["Message-ID", "<id>"] }` with the message: the `upstream:`
test in `src/tools/tasks-stalwart.test.ts` then fails. Replace the window
read in `emailIdsByMessageId` with that query.
