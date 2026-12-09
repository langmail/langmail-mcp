// Whether a repeat rule produces any date at all, decided before rrule.js walks
// it. rrule.js checks its limits (COUNT, UNTIL, a `between` window, an iterator's
// stop) only on dates it yields, so a rule that yields nothing, such as
// `FREQ=DAILY;BYMONTH=2;BYMONTHDAY=30`, is walked period by period to the year
// 9999 (tens of seconds, blocking the event loop), and a sub-daily rule whose
// interval never lands on its BYHOUR loops forever inside rrule's `addHours`.
// See docs/upstream/rrule/rule-that-never-occurs-walks-to-9999.md.
//
// The check answers for rrule.js as it is, not for RFC 5545: it reads the
// options rrule.js parsed (defaults from DTSTART filled in) and follows how
// rrule.js steps from one period to the next. COUNT and UNTIL are ignored: they
// end a walk only on a yielded date, so they cannot stop one that yields none.
// A rule the check cannot show producing a date is treated as one that cannot
// be expanded: `seriesRule` throws, and each caller already lists such a series
// as stored.

// A default import for the values: rrule's main entry is CommonJS, and Node
// does not find its named exports from ESM; the langmail-mcp package runs under
// Node. The named imports are types only.
import rruleLib, { type RRule, type RRuleSet } from 'rrule'

type ParsedOptions = RRule['options']

const { RRule: Rule } = rruleLib
const DAY_MS = 86_400_000
const DAY_S = 86_400
// One Gregorian cycle: the calendar, weekdays included, repeats every 400
// years, which are 146 097 days (a whole number of weeks).
const CYCLE_YEARS = 400
const CYCLE_DAYS = 146_097
// rrule.js stops at the end of this year.
const MAX_YEAR = 9999
const LAST_DAY = Math.floor(Date.UTC(MAX_YEAR, 11, 31) / DAY_MS)
// The day-filter probe runs over the last full cycle before rrule's end.
const PROBE_START = new Date(Date.UTC(MAX_YEAR - CYCLE_YEARS + 1, 0, 1))
const PROBE_FIRST = Math.floor(PROBE_START.getTime() / DAY_MS)
const ALL_WEEKDAYS = [0, 1, 2, 3, 4, 5, 6]
// Work allowed when mirroring rrule's own counter (the sub-daily rules whose
// steps rrule.js takes its own way, below): far more than any rule that yields
// needs, and a few hundred milliseconds at most.
const MAX_STEPS = 3_000_000

const mod = (a: number, n: number): number => ((a % n) + n) % n
const gcd = (a: number, b: number): number => (b === 0 ? Math.abs(a) : gcd(b, a % b))
const lcm = (a: number, b: number): number => (a / gcd(a, b)) * b
const present = (list: number[] | null | undefined): list is number[] => Array.isArray(list) && list.length > 0
const dayOf = (date: Date): number => Math.floor(date.getTime() / DAY_MS)
// The first day of the week (starting on `wkst`, rrule numbers weekdays from
// Monday) that holds `day`; day 0, 1 January 1970, was a Thursday.
const weekStartOf = (day: number, wkst: number): number => day - mod(mod(day + 3, 7) - wkst, 7)

// The inverse of `a` modulo `n` (gcd 1), by the extended Euclidean algorithm.
const inverse = (a: number, n: number): bigint => {
  let [r0, r1] = [BigInt(mod(a, n)), BigInt(n)]
  let [s0, s1] = [1n, 0n]
  while (r1 !== 0n) {
    const q = r0 / r1
    ;[r0, r1] = [r1, r0 - q * r1]
    ;[s0, s1] = [s1, s0 - q * s1]
  }
  return ((s0 % BigInt(n)) + BigInt(n)) % BigInt(n)
}

// Periods per Gregorian cycle; WEEKLY is the rest.
const PERIODS_PER_CYCLE = new Map<number, number>([
  [Rule.YEARLY, CYCLE_YEARS],
  [Rule.MONTHLY, CYCLE_YEARS * 12],
])

// The rule moved forward by `years` (whole cycles keep the calendar and the
// interval's phase), without COUNT and UNTIL. rrule.js fills in the same
// defaults from the moved DTSTART, which has the same month, day and weekday.
const movedRule = (rule: RRule, years: number): RRule => {
  const start = new Date(rule.options.dtstart.getTime())
  start.setUTCFullYear(start.getUTCFullYear() + years)
  return new Rule({ ...rule.origOptions, count: null, dtstart: start, until: null }, true)
}

// YEARLY, MONTHLY, and WEEKLY with BYSETPOS: rrule.js itself decides, on the
// rule moved forward by whole combined cycles (400 years and the interval's
// phase) so that one cycle ends at 9999. That bounds its walk to one cycle:
// at most 400, 4800 or 20 871 periods. When no whole number of cycles fits
// (a large interval), it walks from DTSTART, which is fewer periods still.
const occursByProbe = (rule: RRule): boolean => {
  const o = rule.options
  const periodsPerCycle = PERIODS_PER_CYCLE.get(o.freq) ?? CYCLE_DAYS / 7
  const spanYears = (lcm(periodsPerCycle, o.interval) / periodsPerCycle) * CYCLE_YEARS
  const startYear = o.dtstart.getUTCFullYear()
  const room = MAX_YEAR + 1 - spanYears - startYear
  const years = room > 0 ? Math.floor(room / spanYears) * spanYears : 0
  const moved = movedRule(rule, years)
  return moved.after(moved.options.dtstart, true) !== null
}

// The days that pass the rule's day filters (BYMONTH, BYMONTHDAY, BYYEARDAY,
// BYWEEKNO, BYDAY), as rrule.js judges them, over the last cycle before 9999.
// A YEARLY rule takes one rrule loop turn per year, so the probe is quick. All
// seven weekdays stand in for an absent BYDAY, which keeps rrule.js from
// filling in a month and day from DTSTART; rules more frequent than MONTHLY
// have no numbered BYDAY (rrule.js drops the number).
const dayProbe = (o: ParsedOptions): RRule =>
  new Rule(
    {
      byhour: [0],
      byminute: [0],
      bymonth: present(o.bymonth) ? o.bymonth : null,
      bymonthday: [...(o.bymonthday ?? []), ...(o.bynmonthday ?? [])],
      bysecond: [0],
      byweekday: present(o.byweekday) ? o.byweekday : ALL_WEEKDAYS,
      byweekno: present(o.byweekno) ? o.byweekno : null,
      byyearday: present(o.byyearday) ? o.byyearday : null,
      dtstart: PROBE_START,
      freq: Rule.YEARLY,
      wkst: o.wkst,
    },
    true
  )

// True when the same calendar day as `day` (a day of the probe's cycle), in
// some cycle from `firstDay` to `lastDay`, has a day number whose residue
// modulo `period` is in `residues`.
const reachedInSomeCycle = (
  day: number,
  firstDay: number,
  period: number,
  residues: Set<number>,
  lastDay = LAST_DAY
): boolean => {
  const last = Math.floor((lastDay - day) / CYCLE_DAYS)
  for (let m = Math.ceil((firstDay - day) / CYCLE_DAYS); m <= last; m += 1) {
    if (residues.has(mod(day + m * CYCLE_DAYS, period))) {
      return true
    }
  }
  return false
}

// True when some day from `firstDay` to 9999 passes the day filters and has a
// day number whose residue modulo `period` is in `residues`. A passing day of
// the probe stands for the same calendar day in every cycle.
const occursOnDays = (o: ParsedOptions, firstDay: number, period: number, residues: Set<number>): boolean => {
  let found = false
  dayProbe(o).between(PROBE_START, new Date(LAST_DAY * DAY_MS), true, (date) => {
    found = reachedInSomeCycle(dayOf(date), firstDay, period, residues)
    return !found
  })
  return found
}

// The days of the probe's cycle that pass the day filters, by their offset
// from the probe's first day.
const passingDays = (o: ParsedOptions): Uint8Array => {
  const passes = new Uint8Array(CYCLE_DAYS)
  dayProbe(o).between(PROBE_START, new Date(LAST_DAY * DAY_MS), true, (date) => {
    passes[mod(dayOf(date) - PROBE_FIRST, CYCLE_DAYS)] = 1
    return true
  })
  return passes
}

// The rule's options with BYMONTH narrowed to `month`, or null when BYMONTH
// leaves it out.
const inMonth = (o: ParsedOptions, month: number): ParsedOptions | null =>
  present(o.bymonth) && !o.bymonth.includes(month) ? null : { ...o, bymonth: [month] }

// WEEKLY with BYWEEKNO. rrule.js judges a period's days by the year the period
// starts in (`wdayset` indexes them into that year's masks, which run seven
// days into January), so the January days of a week that starts in December
// take the previous year's week numbers. That year marks the whole week or none
// of it (`rebuildYear` sets its week number mask a week at a time), so such a
// January day passes BYWEEKNO when its period's December start does; the other
// filters judge it as its own year does. The day probe judges every day by its
// own year: it decides all other days, and two small probes, over January and
// over December, decide these. DTSTART's period starts on DTSTART, so when that
// is such a January day, its period's days are judged by their own year.
// rrule.js stops only once a period starts after 9999, so the last period runs
// into the year 10000.
const occursWeeklyByWeekNo = (o: ParsedOptions, period: number, residues: Set<number>): boolean => {
  const first = dayOf(o.dtstart)
  const lastDay = weekStartOf(LAST_DAY, o.wkst) + 6
  const at = (passes: Uint8Array, day: number): boolean => passes[mod(day - PROBE_FIRST, CYCLE_DAYS)] === 1
  const none = new Uint8Array(CYCLE_DAYS)
  const passIn = (options: ParsedOptions | null): Uint8Array => (options ? passingDays(options) : none)
  // The probe cycle's January days in a week that starts in December, each
  // with that week's first day.
  const weekStarts = new Map<number, number>()
  for (let year = PROBE_START.getUTCFullYear(); year <= MAX_YEAR; year += 1) {
    const january1 = Date.UTC(year, 0, 1) / DAY_MS
    const weekStart = weekStartOf(january1, o.wkst)
    for (let day = january1; weekStart < january1 && day < weekStart + 7; day += 1) {
      weekStarts.set(day, weekStart)
    }
  }
  const cycleDay = (day: number): number => PROBE_FIRST + mod(day - PROBE_FIRST, CYCLE_DAYS)
  let from = first
  if (weekStarts.has(cycleDay(first))) {
    const ownYear = passIn(inMonth(o, 1))
    from = weekStartOf(first, o.wkst) + 7
    for (let day = first; day < from; day += 1) {
      if (at(ownYear, day)) {
        return true
      }
    }
  }
  const others = passIn(inMonth({ ...o, byweekno: [] }, 1))
  const weekNumbers = passingDays({
    ...o,
    bymonth: [12],
    bymonthday: [],
    bynmonthday: [],
    byweekday: [],
    byyearday: [],
  })
  for (const [day, weekStart] of weekStarts) {
    if (at(others, day) && at(weekNumbers, weekStart) && reachedInSomeCycle(day, from, period, residues, lastDay)) {
      return true
    }
  }
  let found = false
  dayProbe(o).between(PROBE_START, new Date(LAST_DAY * DAY_MS), true, (date) => {
    const day = dayOf(date)
    found = !weekStarts.has(day) && reachedInSomeCycle(day, from, period, residues, lastDay)
    return !found
  })
  return found
}

const SECONDS = { [Rule.HOURLY]: 3600, [Rule.MINUTELY]: 60, [Rule.SECONDLY]: 1 } as Record<number, number>

// The size of the set BYSETPOS picks from on a daily or sub-daily rule: the
// times of one day (DAILY) or of one hour or minute.
const timeSetSize = (o: ParsedOptions): number => {
  const count = (list: number[] | null) => (present(list) ? list.length : 1)
  if (o.freq === Rule.DAILY) {
    return count(o.byhour) * count(o.byminute) * count(o.bysecond)
  }
  if (o.freq === Rule.HOURLY) {
    return count(o.byminute) * count(o.bysecond)
  }
  return o.freq === Rule.MINUTELY ? count(o.bysecond) : 1
}

const secondOfDay = (date: Date): number => date.getUTCHours() * 3600 + date.getUTCMinutes() * 60 + date.getUTCSeconds()

const matchesTime = (o: ParsedOptions, second: number): boolean => {
  const h = Math.floor(second / 3600)
  const m = Math.floor(second / 60) % 60
  const s = second % 60
  return !(
    (o.freq >= Rule.HOURLY && present(o.byhour) && !o.byhour.includes(h)) ||
    (o.freq >= Rule.MINUTELY && present(o.byminute) && !o.byminute.includes(m)) ||
    (o.freq >= Rule.SECONDLY && present(o.bysecond) && !o.bysecond.includes(s))
  )
}

// A sub-daily rule whose counter rrule.js moves as RFC 5545 says: DTSTART
// plus a whole number of steps. The times of day it reaches are those
// congruent to DTSTART's modulo gcd(step, day); each one falls on the days of
// one residue modulo step / gcd. No reachable time passing the BYxxx filters
// is the rule rrule.js loops on forever.
const occursSubDaily = (o: ParsedOptions): boolean => {
  const step = o.interval * (SECONDS[o.freq] ?? 1)
  const g = gcd(step, DAY_S)
  const period = step / g
  const first = dayOf(o.dtstart)
  const start = secondOfDay(o.dtstart)
  const inv = inverse(DAY_S / g, period)
  const residues = new Set<number>()
  for (let t = mod(start, g); t < DAY_S; t += g) {
    if (matchesTime(o, t)) {
      // day * DAY_S + t = first * DAY_S + start (mod step)
      const shift = (BigInt((start - t) / g) * inv) % BigInt(period)
      residues.add(mod(first + Number(shift), period))
    }
  }
  return residues.size > 0 && occursOnDays(o, first, period, residues)
}

// rrule.js moves a MINUTELY counter with BYHOUR, and a SECONDLY one with
// BYHOUR or BYMINUTE, its own way: a carry into the next hour (or minute)
// jumps to the next allowed one and keeps the minute (or second), so the
// counter leaves the RFC sequence, can skip days, and can loop forever. This
// mirrors its counter (datetime.js `add*`, iter/index.js) step by step, with the
// day filters from the probe, to the end of 9999 or MAX_STEPS.
const occursByCounter = (o: ParsedOptions): boolean => {
  const passes = passingDays(o)
  const has = (list: number[] | null, value: number) => !present(list) || list.includes(value)
  let steps = 0
  const c = {
    day: dayOf(o.dtstart),
    hour: o.dtstart.getUTCHours(),
    minute: o.dtstart.getUTCMinutes(),
    second: o.dtstart.getUTCSeconds(),
  }
  const tick = (): void => {
    steps += 1
    if (steps > MAX_STEPS) {
      throw new Error('step budget')
    }
  }
  const addHours = (hours: number, filtered: boolean): void => {
    if (filtered) {
      c.hour += Math.floor((23 - c.hour) / hours) * hours
    }
    while (true) {
      tick()
      c.hour += hours
      c.day += Math.floor(c.hour / 24)
      c.hour = mod(c.hour, 24)
      if (has(o.byhour, c.hour)) {
        return
      }
    }
  }
  const addMinutes = (minutes: number, filtered: boolean): void => {
    if (filtered) {
      c.minute += Math.floor((1439 - (c.hour * 60 + c.minute)) / minutes) * minutes
    }
    while (true) {
      tick()
      c.minute += minutes
      const carry = Math.floor(c.minute / 60)
      if (carry) {
        c.minute = mod(c.minute, 60)
        addHours(carry, false)
      }
      if (has(o.byhour, c.hour) && has(o.byminute, c.minute)) {
        return
      }
    }
  }
  const addSeconds = (seconds: number, filtered: boolean): void => {
    if (filtered) {
      c.second += Math.floor((86_399 - (c.hour * 3600 + c.minute * 60 + c.second)) / seconds) * seconds
    }
    while (true) {
      tick()
      c.second += seconds
      const carry = Math.floor(c.second / 60)
      if (carry) {
        c.second = mod(c.second, 60)
        addMinutes(carry, false)
      }
      if (has(o.byhour, c.hour) && has(o.byminute, c.minute) && has(o.bysecond, c.second)) {
        return
      }
    }
  }
  try {
    let timeMatches = matchesTime(o, c.hour * 3600 + c.minute * 60 + c.second)
    while (c.day <= LAST_DAY) {
      tick()
      const dayPasses = passes[mod(c.day - PROBE_FIRST, CYCLE_DAYS)] === 1
      if (dayPasses && timeMatches) {
        return true
      }
      if (o.freq === Rule.MINUTELY) {
        addMinutes(o.interval, !dayPasses)
      } else {
        addSeconds(o.interval, !dayPasses)
      }
      // rrule's add* return only on a time that passes the filters.
      timeMatches = true
    }
  } catch {
    // An exhausted budget is a rule the check cannot show producing a date.
  }
  return false
}

const takesOwnSteps = (o: ParsedOptions): boolean =>
  (o.freq === Rule.MINUTELY && present(o.byhour)) ||
  (o.freq === Rule.SECONDLY && (present(o.byhour) || present(o.byminute)))

// True when rrule.js yields at least one date for `rule` (COUNT and UNTIL
// aside) before the end of 9999.
export const ruleCanOccur = (rule: RRule): boolean => {
  const o = rule.options
  // rrule.js returns at once on these: nothing to walk.
  if (o.count === 0 || o.interval === 0) {
    return true
  }
  const weeklyOwnWay = o.freq === Rule.WEEKLY && present(o.bysetpos)
  if (o.freq === Rule.YEARLY || o.freq === Rule.MONTHLY || weeklyOwnWay) {
    return occursByProbe(rule)
  }
  if (present(o.bysetpos)) {
    const size = timeSetSize(o)
    // rrule.js takes a negative position past the start of the set as its
    // first entry (`slice(-6)[0]`), and finds nothing at a positive one past
    // its end.
    if (!o.bysetpos.some((p) => p < 0 || p <= size)) {
      return false
    }
  }
  const first = dayOf(o.dtstart)
  if (o.freq === Rule.DAILY) {
    return occursOnDays(o, first, o.interval, new Set([mod(first, o.interval)]))
  }
  if (o.freq === Rule.WEEKLY) {
    // The visited weeks start on WKST.
    const weekStart = weekStartOf(first, o.wkst)
    const period = 7 * o.interval
    const days = new Set(ALL_WEEKDAYS.map((d) => mod(weekStart + d, period)))
    return present(o.byweekno) ? occursWeeklyByWeekNo(o, period, days) : occursOnDays(o, first, period, days)
  }
  return takesOwnSteps(o) ? occursByCounter(o) : occursSubDaily(o)
}

// rrulestr for a series: DTSTART and RRULE lines in, the rule out, or an error
// when the rule cannot be shown to produce a date.
export const seriesRule = (text: string): RRule | RRuleSet => {
  const parsed = rruleLib.rrulestr(text)
  const rules = 'rrules' in parsed ? parsed.rrules() : [parsed]
  for (const rule of rules) {
    if (!ruleCanOccur(rule)) {
      throw new Error(`The repeat rule ${rule.toString()} never produces a date.`)
    }
  }
  return parsed
}
