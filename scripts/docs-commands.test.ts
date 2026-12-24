// Keeps the shell commands the docs give for this repository's compose files
// runnable: a compose file that requires a variable (`${VAR:?…}`) aborts
// without it, so every `docker compose -f <file> up` in a doc sets it.

import { expect, test } from 'bun:test'

const ROOT = new URL('..', import.meta.url).pathname
const DOCS_GLOB = new Bun.Glob('**/*.{md,mdx}')
const COMPOSE_UP_RE = /docker compose -f (\S+?\.ya?ml)\s+up\b/gu
const REQUIRED_VAR_RE = /\$\{([A-Z_][A-Z0-9_]*):\?/gu

// The command around a match: its line and the lines it continues with `\`.
const commandAt = (text: string, index: number): string => {
  const lines = text.slice(0, index).split('\n')
  let start = lines.length - 1
  while (start > 0 && lines[start - 1]?.trimEnd().endsWith('\\')) {
    start -= 1
  }
  const end = text.indexOf('\n', index)
  return [...lines.slice(start), text.slice(index, end === -1 ? undefined : end)].join('\n')
}

test('every docker compose up in a doc sets the variables its compose file requires', async () => {
  const missing: string[] = []
  for await (const path of DOCS_GLOB.scan({ cwd: ROOT, dot: true })) {
    if (path.includes('node_modules/') || path.startsWith('.git/')) {
      continue
    }
    const text = await Bun.file(`${ROOT}${path}`).text()
    for (const match of text.matchAll(COMPOSE_UP_RE)) {
      const composePath = match[1] ?? ''
      const compose = await Bun.file(`${ROOT}${composePath}`).text()
      const command = commandAt(text, match.index)
      for (const [, name] of compose.matchAll(REQUIRED_VAR_RE)) {
        if (!command.includes(`${name}=`)) {
          missing.push(`${path}: ${composePath} needs ${name}`)
        }
      }
    }
  }
  expect(missing).toEqual([])
})
