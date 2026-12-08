// Edits a stored task object as text, so a write changes only the properties it
// names: every other line, `X-` properties and alarms included, is copied
// through as stored (only line endings become CRLF). complete_tasks writes
// through here; buildTodo (vtodo.ts) writes new tasks.
//
// A calendar splits into its header lines and its top-level components; a
// component into entries, each one property with its folded continuation lines,
// or one nested sub-component (a VALARM) kept whole.

import { foldLine } from './ical.ts'

const CRLF = '\r\n'
const LINE_RE = /\r\n|\r|\n/u
const BEGIN_RE = /^BEGIN:/iu
const END_RE = /^END:/iu
const BEGIN_VCALENDAR_RE = /^BEGIN:VCALENDAR\s*$/iu
const END_VCALENDAR_RE = /^END:VCALENDAR\s*$/iu
const CONTINUATION_RE = /^[ \t]/u
const NAME_RE = /^([^;:]+)/u
const VALUE_RE = /^(?:[^:"]|"[^"]*")*:/u

export interface Entry {
  // The property name, uppercased, or `BEGIN:<NAME>` for a sub-component.
  key: string
  lines: string[]
}

export interface Component {
  // The entries between BEGIN and END.
  entries: Entry[]
  name: string
}

export interface StoredCalendar {
  components: Component[]
  // Calendar-level lines, BEGIN:VCALENDAR and END:VCALENDAR included.
  header: string[]
}

const propertyKey = (line: string): string => NAME_RE.exec(line)?.[1]?.trim().toUpperCase() ?? ''

// A component's inner lines as entries: a property with its continuation lines,
// or a sub-component from its BEGIN to the matching END.
const toEntries = (inner: string[]): Entry[] => {
  const entries: Entry[] = []
  let depth = 0
  for (const line of inner) {
    const current = entries.at(-1)
    if (depth > 0) {
      current?.lines.push(line)
      if (BEGIN_RE.test(line)) {
        depth += 1
      } else if (END_RE.test(line)) {
        depth -= 1
      }
    } else if (CONTINUATION_RE.test(line) && current) {
      current.lines.push(line)
    } else if (BEGIN_RE.test(line)) {
      entries.push({ key: `BEGIN:${line.slice(6).trim().toUpperCase()}`, lines: [line] })
      depth = 1
    } else {
      entries.push({ key: propertyKey(line), lines: [line] })
    }
  }
  return entries
}

export const parseCalendar = (ical: string): StoredCalendar => {
  const header: string[] = []
  const components: Component[] = []
  let current: { lines: string[]; name: string } | null = null
  let depth = 0
  for (const line of ical.split(LINE_RE)) {
    if (line === '' || (!current && line.trim() === '')) {
      continue
    }
    if (current) {
      current.lines.push(line)
      if (BEGIN_RE.test(line)) {
        depth += 1
      } else if (END_RE.test(line)) {
        depth -= 1
        if (depth === 0) {
          components.push({ entries: toEntries(current.lines.slice(1, -1)), name: current.name })
          current = null
        }
      }
      continue
    }
    if (BEGIN_RE.test(line) && !BEGIN_VCALENDAR_RE.test(line)) {
      current = { lines: [line], name: line.slice(6).trim().toUpperCase() }
      depth = 1
      continue
    }
    header.push(line)
  }
  return { components, header }
}

const componentLines = (c: Component): string[] => [
  `BEGIN:${c.name}`,
  ...c.entries.flatMap((e) => e.lines),
  `END:${c.name}`,
]

export const serializeCalendar = (cal: StoredCalendar): string => {
  // The components go before END:VCALENDAR; anything a producer wrote after
  // it (stray whitespace lines) is dropped.
  const endAt = cal.header.findIndex((l) => END_VCALENDAR_RE.test(l))
  const head = endAt === -1 ? cal.header : cal.header.slice(0, endAt)
  const lines = [...head, ...cal.components.flatMap(componentLines), 'END:VCALENDAR']
  return `${lines.join(CRLF)}${CRLF}`
}

// A property's unfolded line, or undefined when the component has none.
export const propertyLine = (c: Component, name: string): string | undefined => {
  const entry = c.entries.find((e) => e.key === name)
  return entry ? entry.lines.map((l, i) => (i === 0 ? l : l.slice(1))).join('') : undefined
}

// The value of an unfolded property line: what follows the first colon outside
// a quoted parameter value.
export const lineValue = (line: string): string => {
  const match = VALUE_RE.exec(line)
  return match ? line.slice(match[0].length) : ''
}

// The name and parameters of an unfolded line, without the value.
export const lineHead = (line: string): string => {
  const match = VALUE_RE.exec(line)
  return match ? match[0].slice(0, -1) : line
}

export const hasProperty = (c: Component, name: string): boolean => c.entries.some((e) => e.key === name)

// The component with the named properties set: a string is the new unfolded
// line, written where the property was (or before the first sub-component, or
// at the end, when it had none); null removes it. Any further lines of the
// same property go. Every other entry stays as stored.
export const withProperties = (c: Component, changes: Record<string, string | null>): Component => {
  const done = new Set<string>()
  const entries: Entry[] = []
  for (const entry of c.entries) {
    if (!Object.hasOwn(changes, entry.key)) {
      entries.push(entry)
      continue
    }
    const line = changes[entry.key]
    if (line && !done.has(entry.key)) {
      entries.push({ key: entry.key, lines: foldLine(line).split(CRLF) })
    }
    done.add(entry.key)
  }
  const added = Object.entries(changes)
    .filter(([key, line]) => line && !done.has(key))
    .map(([key, line]) => ({ key, lines: foldLine(line as string).split(CRLF) }))
  const firstSub = entries.findIndex((e) => e.key.startsWith('BEGIN:'))
  const at = firstSub === -1 ? entries.length : firstSub
  return { ...c, entries: [...entries.slice(0, at), ...added, ...entries.slice(at)] }
}

// The component without nested sub-components (its alarms).
export const withoutSubcomponents = (c: Component): Component => ({
  ...c,
  entries: c.entries.filter((e) => !e.key.startsWith('BEGIN:')),
})

// The component without the named properties.
export const withoutProperties = (c: Component, names: string[]): Component => ({
  ...c,
  entries: c.entries.filter((e) => !names.includes(e.key)),
})
