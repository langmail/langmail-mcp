---
type: upstream
title: A repeat rule that never produces a date is walked to the year 9999, or forever
description: rrule.js checks COUNT, UNTIL and a between() window only on dates it yields, so a rule that yields none (30 February, an hourly interval that misses its BYHOUR) blocks the event loop for tens of seconds or for good; we decide first whether a rule can occur and list a series whose rule cannot as stored.
status: open
observed: 2.8.1
owner: dominik
tags: [rrule, calendar, tasks, recurrence]
---

# A rule that never occurs is walked to the year 9999

## Observe

In rrule 2.8.1, `iter` (`dist/esm/iter/index.js`) moves a counter from DTSTART
one period at a time and checks `until`, `count` and the iterator's stop
(which `between` and `after` use) only on a date it is about to yield. The
loop ends otherwise only when the counter passes `MAXYEAR` (9999,
`dateutil.js`). A rule whose filters reject every period therefore walks
every period to 9999:

- `FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30`: `between(2026-12-01, 2036-12-01)`
  took 43 s; a MINUTELY rule with the same filters 36 s; the MONTHLY rule
  `BYMONTH=4,6;BYMONTHDAY=31` 1.6 s for one year's window.
- COUNT, UNTIL or a narrow window do not help: none of them is checked
  before a date is yielded.

Sub-daily rules can be worse. `addHours`, `addMinutes` and `addSeconds`
(`dist/esm/datetime.js`) loop until the counter lands on an allowed
BYHOUR / BYMINUTE / BYSECOND, with no bound. When the interval never reaches
one, the loop never ends: `FREQ=HOURLY;INTERVAL=2;BYHOUR=3` from an even
hour, `FREQ=MINUTELY;INTERVAL=120;BYHOUR=10`, or
`FREQ=MINUTELY;BYHOUR=10;BYDAY=MO` from a Tuesday (a day that fails BYDAY
jumps the counter in 15-hour steps, which never land on 10).

rrule.js also leaves the RFC 5545 sequence for MINUTELY with BYHOUR and
SECONDLY with BYHOUR or BYMINUTE: a carry into the next hour jumps to the
next allowed hour and keeps the minute, so `FREQ=MINUTELY;INTERVAL=150;BYHOUR=5`
yields 05:xx times RFC 5545 never reaches. And `buildPoslist`
(`dist/esm/iter/poslist.js`) takes a negative BYSETPOS beyond the start of a
period's set as its first entry (`slice(-6)[0]`).

## Why it matters

The walk is synchronous. On the hosted server one such rule, in a shared
calendar, a shared task list or an invitation from outside, holds every
user's requests for as long as it runs, or for good. It is reached from
`list_tasks`, `list_calendar_events` with a window, the event write tools
that take a `recurrenceId`, and the calendar share feed
(`GET /calendar-feeds/<secret>.ics`), which needs no sign-in.

## Workaround

`ruleCanOccur` in `src/caldav/rule-occurs.ts` decides, in milliseconds,
whether rrule.js yields any date for a rule (COUNT and UNTIL aside) before
the end of 9999, following rrule.js's own stepping, quirks above included.
`seriesRule` throws for a rule that cannot occur, and each caller already
handles a rule rrule.js cannot read: `list_calendar_events` lists the series
as stored with its "could not be expanded" note, `list_tasks` with its "could
not be worked out" note, the event write tools refuse the `recurrenceId`, and
the share feed leaves the series out, as it leaves out any series it cannot
expand (`src/calendar-feeds/render.ts`).

For YEARLY and MONTHLY rules (and WEEKLY with BYSETPOS) it runs rrule.js on
the rule moved forward by whole 400-year cycles, so that the walk covers one
cycle before 9999. For the others it reads the day filters from rrule.js as a
YEARLY probe over one cycle and works out the days the interval reaches; for
the sub-daily rules rrule.js steps its own way, it mirrors rrule.js's counter.

WEEKLY rules with BYWEEKNO need one correction to the probe. rrule.js judges a
weekly period's days by the year the period starts in (`wdayset` in
`dist/esm/iterinfo/index.js` indexes them into that year's masks), so the
January days of a week that starts in December take the previous year's week
numbers (`wnomask` in `dist/esm/iterinfo/yearinfo.js`), while the YEARLY probe
takes their own year's. `FREQ=WEEKLY;BYWEEKNO=-53` therefore occurs in
DTSTART's own week at most, and `FREQ=WEEKLY;BYWEEKNO=52;BYMONTH=1` occurs
only on such January days. That
mask marks a week whole or not at all, so the check takes the week number
answer for such a January day from its week's first day in December, from a
probe of BYWEEKNO alone over December, and the other filters' answer from a
probe without BYWEEKNO over January. DTSTART's own period starts on DTSTART, so
when DTSTART is such a January day, that period's days keep their own year's
week numbers.

`src/caldav/rule-occurs.test.ts` checks the answers against rrule.js itself.

## Upstream

The endless sub-daily loop is jkbrzt/rrule#468 ("Providing hour and minute in
an hourly frequency hangs on rrule.all call", open since 2021, with an HOURLY
rule whose even interval misses an odd BYHOUR); jkbrzt/rrule#622 proposes a
fix and is still open. The walk to 9999 for a rule whose date filters reject
every day is not reported yet: report it there with the 30 February rule and
the timings above, then set `status: filed`. Python's dateutil, which rrule.js
ports, refuses a sub-daily rule whose interval misses its BYxxx
(`__construct_byset`) and bounds its other loops; the fix we would propose is
the same for rrule.js, plus ending `iter` after a full 400-year cycle without
a yielded date.

## Drop workaround when

An rrule release ends `iter` (and the `add*` loops) for a rule that yields
nothing within a bounded number of periods, so that
`rrulestr('DTSTART:20261201T090000\nRRULE:FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30').between(new Date('2026-12-01'), new Date('2036-12-01'))`
returns in milliseconds and `FREQ=HOURLY;INTERVAL=2;BYHOUR=3` from an even
hour returns at all. Then delete `src/caldav/rule-occurs.ts`, call
`rruleLib.rrulestr` again in its callers, and delete this file.
