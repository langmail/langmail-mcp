import { expect, test } from 'bun:test'

import { withVersion } from './server-json-version.ts'

test('a release writes its version into the entry and every package, and leaves the rest alone', () => {
  const server = {
    name: 'io.github.example/server',
    packages: [{ identifier: 'server', registryType: 'npm', version: '1.0.0' }],
    remotes: [{ type: 'streamable-http', url: 'https://mcp.example.com/mcp' }],
    version: '1.0.0',
  }

  expect(withVersion(server, '1.1.0')).toEqual({
    name: 'io.github.example/server',
    packages: [{ identifier: 'server', registryType: 'npm', version: '1.1.0' }],
    remotes: [{ type: 'streamable-http', url: 'https://mcp.example.com/mcp' }],
    version: '1.1.0',
  })
})
