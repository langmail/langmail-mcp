import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { SETTING_VARIABLES } from './config.ts'

// server.json is the MCP Registry entry; it must describe the package as it
// ships: the settings this server reads, and package.json's name, version and
// one-liner.

const ROOT = path.resolve(import.meta.dirname, '../..')
const readJson = <T>(file: string): T => JSON.parse(readFileSync(path.join(ROOT, file), 'utf8')) as T

interface Variable {
  isRequired?: boolean
  isSecret?: boolean
  name: string
}
interface Package {
  environmentVariables: Variable[]
  identifier: string
  registryType: string
  version: string
}

const server = readJson<{ description: string; name: string; packages: Package[]; version: string }>('server.json')
const pkg = readJson<Record<'description' | 'mcpName' | 'name' | 'version', string>>('package.json')
const [npm] = server.packages.filter((p) => p.registryType === 'npm')

describe('server.json', () => {
  test('names, describes and versions the server as package.json does', () => {
    expect(server.name).toBe(pkg.mcpName)
    expect(server.description).toBe(pkg.description)
    expect(server.version).toBe(pkg.version)
    expect(npm?.identifier).toBe(pkg.name)
    expect(npm?.version).toBe(pkg.version)
  })

  test('lists exactly the settings the self-hosted server reads, required and secret where they are', () => {
    const byName = (a: { name: string }, b: { name: string }): number => a.name.localeCompare(b.name)
    const listed = (npm?.environmentVariables ?? []).map(({ isRequired, isSecret, name }) => ({
      isRequired,
      isSecret,
      name,
    }))
    expect(listed.sort(byName)).toEqual([...SETTING_VARIABLES].sort(byName))
  })
})
