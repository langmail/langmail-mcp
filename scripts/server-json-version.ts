// Writes a release's version into server.json, the MCP Registry entry.
// semantic-release runs it in its prepare step and commits server.json along
// with package.json (.releaserc.json), so both carry the version npm publishes;
// src/self-hosted/server-json.test.ts fails when they differ.

import path from 'node:path'

const SERVER_JSON_PATH = path.resolve(import.meta.dirname, '../server.json')

interface ServerJson {
  packages?: Record<string, unknown>[]
  version: string
  [key: string]: unknown
}

// The entry's own version and each package's, the ones the registry checks.
export const withVersion = (server: ServerJson, version: string): ServerJson => ({
  ...server,
  packages: server.packages?.map((p) => ({ ...p, version })),
  version,
})

if (import.meta.main) {
  const [version] = process.argv.slice(2)
  if (!version) {
    console.error('usage: bun run scripts/server-json-version.ts <version>')
    process.exit(1)
  }
  const server = (await Bun.file(SERVER_JSON_PATH).json()) as ServerJson
  await Bun.write(SERVER_JSON_PATH, JSON.stringify(withVersion(server, version), null, 2))
  // In Biome's layout, or `bun run check` fails on the release commit.
  const format = Bun.spawnSync(['bun', 'x', 'biome', 'format', '--write', SERVER_JSON_PATH], { stdout: 'ignore' })
  process.exit(format.exitCode)
}
