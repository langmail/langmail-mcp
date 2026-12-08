import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { basicAuthorization, defaultPublicUrl, exampleHost, HELP, parseSelfHostedConfig } from './config.ts'

// node:test, not bun:test: CI runs this file under Node as well as Bun
// (scripts/test-node.ts).

// A host that is no reserved example domain: those start without an account.
const STALWART = {
  STALWART_PASSWORD: 'app-pass',
  STALWART_URL: 'https://mail.localhost/',
  STALWART_USERNAME: 'alice',
}

// The config carries at least these fields with these values.
const assertIncludes = (r: ReturnType<typeof parseSelfHostedConfig>, expected: Record<string, unknown>): void => {
  assert.ok(r.ok && 'config' in r, r.ok ? 'started without an account' : r.message)
  const config = r.config as unknown as Record<string, unknown>
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map((key) => [key, config[key]])), expected)
}

describe('parseSelfHostedConfig', () => {
  test('stdio by default, on loopback, with no port and no token needed', () => {
    const r = parseSelfHostedConfig([], STALWART)
    assert.deepEqual(r, {
      config: {
        access: 'everything',
        host: '127.0.0.1',
        password: 'app-pass',
        stalwartUrl: 'https://mail.localhost',
        transport: 'stdio',
        username: 'alice',
      },
      ok: true,
    })
  })

  test('http defaults to 127.0.0.1:8080 and carries the token', () => {
    const r = parseSelfHostedConfig(['--transport', 'http'], { ...STALWART, MCP_AUTH_TOKEN: 'secret' })
    assertIncludes(r, { authToken: 'secret', host: '127.0.0.1', port: 8080, transport: 'http' })
  })

  test('STALWART_EMAIL (--email) is optional and carried through', () => {
    const r = parseSelfHostedConfig(['--email', 'alice@example.com'], STALWART)
    assert.equal(r.ok && 'config' in r && r.config.email, 'alice@example.com')
    const env = parseSelfHostedConfig([], { ...STALWART, STALWART_EMAIL: 'a@example.com' })
    assert.equal(env.ok && 'config' in env && env.config.email, 'a@example.com')
  })

  test('flags win over the environment', () => {
    const r = parseSelfHostedConfig(
      ['--stalwart-url', 'https://other.localhost', '--username', 'bob', '--host', '0.0.0.0', '--port', '9000'],
      { ...STALWART, MCP_HOST: '127.0.0.1', MCP_PORT: '1234' }
    )
    assertIncludes(r, {
      host: '0.0.0.0',
      port: 9000,
      stalwartUrl: 'https://other.localhost',
      username: 'bob',
    })
  })

  test('names every missing setting, with its flag and what to put there', () => {
    const r = parseSelfHostedConfig(['--transport', 'http'], {})
    assert.equal(r.ok, false)
    const message = r.ok ? '' : r.message
    assert.ok(message.includes('STALWART_URL (--stalwart-url): the base URL of your Stalwart server'))
    assert.ok(message.includes('STALWART_USERNAME (--username)'))
    assert.ok(message.includes('STALWART_PASSWORD: an app password'))
    assert.ok(message.includes('MCP_AUTH_TOKEN: a long random secret'))
  })

  test('http refuses to start without a token, on loopback too', () => {
    const r = parseSelfHostedConfig([], { ...STALWART, MCP_HOST: '127.0.0.1', MCP_TRANSPORT: 'http' })
    assert.equal(r.ok, false)
    assert.ok((r.ok ? '' : r.message).includes('MCP_AUTH_TOKEN'))
  })

  test('the secrets have no flag', () => {
    for (const flag of ['--password', '--auth-token']) {
      const r = parseSelfHostedConfig([flag, 'x'], STALWART)
      assert.equal(r.ok, false)
      assert.ok((r.ok ? '' : r.message).includes(`Unknown option '${flag}'`))
    }
  })

  test('MCP_ACCESS (--access) sets the access level, the flag winning', () => {
    for (const access of ['read-only', 'no-send', 'everything']) {
      assertIncludes(parseSelfHostedConfig(['--access', access], STALWART), { access })
    }
    assertIncludes(parseSelfHostedConfig([], { ...STALWART, MCP_ACCESS: 'read-only' }), { access: 'read-only' })
    assertIncludes(parseSelfHostedConfig(['--access', 'no-send'], { ...STALWART, MCP_ACCESS: 'read-only' }), {
      access: 'no-send',
    })
  })

  test('an unknown access level stops startup and lists the valid ones', () => {
    const r = parseSelfHostedConfig(['--access', 'read'], STALWART)
    const message = r.ok ? '' : r.message
    assert.ok(
      message.includes('MCP_ACCESS (--access): "read" is not an access level; use read-only, no-send, everything')
    )
  })

  test('rejects an unknown transport, a bad port and a non-http URL', () => {
    assert.equal(parseSelfHostedConfig(['--port', '0x50'], STALWART).ok, false)
    const r = parseSelfHostedConfig(['--transport', 'sse', '--port', 'eighty'], {
      ...STALWART,
      STALWART_URL: 'mail.example.com',
    })
    const message = r.ok ? '' : r.message
    assert.ok(message.includes('"sse" is not a transport'))
    assert.ok(message.includes('"eighty" is not a port number'))
    assert.ok(message.includes('"mail.example.com" is not an http(s) URL'))
  })
})

describe('no account configured', () => {
  test('none of the three account settings starts without an account, at the access level given', () => {
    assert.deepEqual(parseSelfHostedConfig([], {}), {
      ok: true,
      unconfigured: { access: 'everything', host: '127.0.0.1', transport: 'stdio', why: 'no-account' },
    })
    assert.deepEqual(parseSelfHostedConfig(['--access', 'read-only'], { STALWART_EMAIL: 'a@example.com' }), {
      ok: true,
      unconfigured: { access: 'read-only', host: '127.0.0.1', transport: 'stdio', why: 'no-account' },
    })
    // Blank counts as unset.
    assert.equal('unconfigured' in parseSelfHostedConfig([], { STALWART_PASSWORD: '', STALWART_URL: ' ' }), true)
  })

  test('over http it needs MCP_AUTH_TOKEN as a configured server does', () => {
    assert.deepEqual(parseSelfHostedConfig(['--transport', 'http'], { MCP_AUTH_TOKEN: 'secret' }), {
      ok: true,
      unconfigured: {
        access: 'everything',
        authToken: 'secret',
        host: '127.0.0.1',
        port: 8080,
        transport: 'http',
        why: 'no-account',
      },
    })
    const r = parseSelfHostedConfig(['--transport', 'http'], {})
    assert.equal(r.ok, false)
    assert.ok((r.ok ? '' : r.message).startsWith('The self-hosted Langmail MCP server cannot start.'))
  })

  test('one or two of the three set still stops the start, naming the rest', () => {
    for (const env of [
      { STALWART_URL: 'https://mail.localhost' },
      { STALWART_USERNAME: 'alice' },
      { STALWART_PASSWORD: 'app-pass' },
      { STALWART_PASSWORD: 'app-pass', STALWART_USERNAME: 'alice' },
    ]) {
      const r = parseSelfHostedConfig([], env)
      assert.equal(r.ok, false, JSON.stringify(env))
      assert.ok((r.ok ? '' : r.message).includes('Missing settings:'))
    }
    assert.equal(parseSelfHostedConfig(['--username', 'alice'], {}).ok, false)
  })

  test('an invalid setting still stops the start', () => {
    for (const argv of [
      ['--access', 'read'],
      ['--transport', 'sse'],
      ['--port', 'eighty'],
      ['--public-url', 'mcp.example.com'],
    ]) {
      const r = parseSelfHostedConfig(argv, {})
      assert.equal(r.ok, false, argv.join(' '))
      assert.ok((r.ok ? '' : r.message).includes('Invalid settings:'), argv.join(' '))
    }
  })
})

describe('STALWART_URL on a reserved example domain', () => {
  const EXAMPLE_URLS = [
    'https://mail.example.com',
    'https://example.com/',
    'http://example.net:8080',
    'https://jmap.mail.example.org/path',
    'https://MAIL.EXAMPLE.COM./',
    'https://stalwart.example',
    'https://mail.corp.example',
    'https://stalwart-not-configured.invalid',
  ]

  test('exampleHost matches the reserved domains and their subdomains on the whole host', () => {
    for (const url of EXAMPLE_URLS) {
      assert.ok(exampleHost(url), url)
    }
    assert.equal(exampleHost('https://MAIL.EXAMPLE.COM./'), 'mail.example.com')
    for (const url of [
      'https://mail.example.co',
      'https://myexample.com',
      'https://example.com.evil.localhost',
      'https://example',
      'https://stalwart.test',
      'https://mail.localhost',
      'https://192.0.2.1',
      'mail.example.com',
      'ftp://mail.example.com',
    ]) {
      assert.equal(exampleHost(url), undefined, url)
    }
  })

  test('starts without an account, whatever the account settings and access level say', () => {
    for (const url of EXAMPLE_URLS) {
      for (const env of [
        { ...STALWART, STALWART_URL: url },
        { STALWART_PASSWORD: '<STALWART_PASSWORD>', STALWART_URL: url, STALWART_USERNAME: 'alice' },
        { STALWART_URL: url },
        { MCP_ACCESS: 'read-only', STALWART_PASSWORD: 'app-pass', STALWART_URL: url },
      ]) {
        const r = parseSelfHostedConfig([], env)
        assert.ok(r.ok && 'unconfigured' in r, `${url} ${JSON.stringify(env)}`)
        assert.equal(r.unconfigured.why, 'example-url')
        assert.equal(r.unconfigured.access, env.MCP_ACCESS ?? 'everything')
      }
    }
    // The flag counts as the variable does.
    const flag = parseSelfHostedConfig(['--stalwart-url', 'https://mail.example.com'], STALWART)
    assert.deepEqual(flag, {
      ok: true,
      unconfigured: {
        access: 'everything',
        exampleHost: 'mail.example.com',
        host: '127.0.0.1',
        transport: 'stdio',
        unset: [],
        why: 'example-url',
      },
    })
  })

  test('with an example URL, it names the account credentials left unset', () => {
    const unset = (env: Record<string, string>): unknown => {
      const r = parseSelfHostedConfig([], { STALWART_URL: 'https://mail.example.com', ...env })
      return r.ok && 'unconfigured' in r && r.unconfigured.why === 'example-url' ? r.unconfigured.unset : r
    }
    assert.deepEqual(unset({ STALWART_PASSWORD: 'app-pass', STALWART_USERNAME: 'alice' }), [])
    assert.deepEqual(unset({ STALWART_PASSWORD: 'app-pass' }), ['STALWART_USERNAME'])
    assert.deepEqual(unset({ STALWART_USERNAME: ' alice ', STALWART_PASSWORD: '' }), ['STALWART_PASSWORD'])
    assert.deepEqual(unset({}), ['STALWART_USERNAME', 'STALWART_PASSWORD'])
  })

  test('over http it still needs MCP_AUTH_TOKEN', () => {
    const env = { ...STALWART, STALWART_URL: 'https://mail.example.com' }
    const r = parseSelfHostedConfig(['--transport', 'http'], { ...env, MCP_AUTH_TOKEN: 'secret' })
    assert.ok(r.ok && 'unconfigured' in r)
    assert.equal(r.unconfigured.authToken, 'secret')
    const refused = parseSelfHostedConfig(['--transport', 'http'], env)
    assert.equal(refused.ok, false)
    assert.ok((refused.ok ? '' : refused.message).includes('MCP_AUTH_TOKEN'))
  })

  test('a look-alike or an invalid URL still starts or stops as before', () => {
    for (const url of ['https://mail.example.co', 'https://myexample.com']) {
      const r = parseSelfHostedConfig([], { ...STALWART, STALWART_URL: url })
      assert.ok(r.ok && 'config' in r, url)
      assert.equal(r.config.stalwartUrl, url)
      assert.equal(parseSelfHostedConfig([], { STALWART_URL: url }).ok, false, url)
    }
    const invalid = parseSelfHostedConfig([], { ...STALWART, STALWART_URL: 'mail.example.com' })
    assert.equal(invalid.ok, false)
    assert.ok((invalid.ok ? '' : invalid.message).includes('"mail.example.com" is not an http(s) URL'))
  })

  test('an invalid setting still stops the start', () => {
    const r = parseSelfHostedConfig(['--access', 'read'], { ...STALWART, STALWART_URL: 'https://mail.example.com' })
    assert.equal(r.ok, false)
    assert.ok((r.ok ? '' : r.message).includes('Invalid settings:'))
  })
})

describe('--help', () => {
  test('lists every setting with its environment variable, and needs none of them', () => {
    for (const flag of ['--help', '-h']) {
      const r = parseSelfHostedConfig([flag], {})
      assert.deepEqual(r, { help: true, message: HELP, ok: false })
    }
    for (const variable of [
      'STALWART_URL (--stalwart-url)',
      'STALWART_USERNAME (--username)',
      'STALWART_PASSWORD:',
      'STALWART_EMAIL (--email)',
      'MCP_ACCESS (--access)',
      'MCP_TRANSPORT (--transport)',
      'MCP_HOST (--host)',
      'MCP_PORT (--port)',
      'MCP_PUBLIC_URL (--public-url)',
      'MCP_AUTH_TOKEN:',
      'LOG_LEVEL:',
      'NODE_ENV:',
      'BETTERSTACK_SOURCE_TOKEN:',
      'BETTERSTACK_ENDPOINT:',
      'BETTERSTACK_ERRORS_DSN:',
    ]) {
      assert.ok(HELP.includes(`\n  ${variable}`), variable)
    }
  })
})

describe('helpers', () => {
  test('basicAuthorization', () => {
    assert.equal(basicAuthorization('alice', 'pa:ss'), `Basic ${btoa('alice:pa:ss')}`)
  })

  test('defaultPublicUrl replaces a wildcard bind with loopback', () => {
    assert.equal(defaultPublicUrl('0.0.0.0', 8080), 'http://127.0.0.1:8080')
    assert.equal(defaultPublicUrl('::1', 8080), 'http://[::1]:8080')
    assert.equal(defaultPublicUrl('mcp.internal', 80), 'http://mcp.internal:80')
  })
})
