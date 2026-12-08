// Settings of the self-hosted MCP server, from flags and environment.
//
// Every setting has an environment variable; all but the two secrets also have
// a flag, which wins over the variable. The secrets (STALWART_PASSWORD,
// MCP_AUTH_TOKEN) have no flag because a flag shows in the process list.
// Parsing is pure: the entrypoint prints the message and exits.

import { parseArgs } from 'node:util'

import { ACCESS_LEVELS, type AccessLevel, isAccessLevel } from '../access/levels.ts'

export type Transport = 'http' | 'stdio'

export interface SelfHostedConfig {
  // What the agent may do through this server (src/access/levels.ts).
  access: AccessLevel
  // Bearer every /mcp request must carry; http only.
  authToken?: string
  // The address mail is sent as, when the login is not an email address and
  // the account has several sending identities (tools/draft-common.ts).
  email?: string
  host: string
  password: string
  // Set by the operator, or derived from host and port once the listener is
  // bound (main.ts).
  port?: number
  publicUrl?: string
  stalwartUrl: string
  transport: Transport
  username: string
}

// A start with no account: the server answers initialize and tools/list at
// this access level, and every tool call with notConfiguredText
// (unconfigured.ts). Directories start servers this way to list their tools,
// with no settings (no-account) or with a setup form's example values
// (example-url: STALWART_URL on a reserved example domain).
// Why it started without one; exampleHost is the reserved host and unset the
// other account settings left unset, for the tool error and the stderr notice.
export type UnconfiguredWhy =
  | { exampleHost: string; unset: AccountCredential[]; why: 'example-url' }
  | { why: 'no-account' }

export type AccountCredential = 'STALWART_PASSWORD' | 'STALWART_USERNAME'

export type UnconfiguredConfig = UnconfiguredWhy & {
  access: AccessLevel
  authToken?: string
  host: string
  port?: number
  transport: Transport
}

// help: --help (-h) was given; message is the help text, for stdout.
export type ParseResult =
  | { config: SelfHostedConfig; ok: true }
  | { ok: true; unconfigured: UnconfiguredConfig }
  | { help?: true; message: string; ok: false }

const DEFAULT_ACCESS: AccessLevel = 'everything'
const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_HTTP_PORT = 8080
const TRAILING_SLASHES_RE = /\/+$/u

interface Setting {
  env: string
  flag?: string
  // Needed to reach the mailbox, whatever the transport. With none of the
  // account settings set, the server still starts, but only lists its tools.
  required?: true
  // A credential: kept out of logs and setup forms.
  secret?: true
  what: string
}

const STALWART_URL: Setting = {
  env: 'STALWART_URL',
  flag: '--stalwart-url',
  required: true,
  what: 'the base URL of your Stalwart server, e.g. https://mail.example.com',
}
const STALWART_USERNAME: Setting = {
  env: 'STALWART_USERNAME',
  flag: '--username',
  required: true,
  what: 'the account name you sign in to Stalwart with',
}
const STALWART_PASSWORD: Setting = {
  env: 'STALWART_PASSWORD',
  required: true,
  secret: true,
  what: 'an app password for that account (environment only, so it stays out of the process list)',
}
const MCP_AUTH_TOKEN: Setting = {
  env: 'MCP_AUTH_TOKEN',
  secret: true,
  what: 'a long random secret every MCP client must send as "Authorization: Bearer <token>"; required with --transport http, on loopback too (environment only)',
}

const describe = (s: Setting): string => `  ${s.env}${s.flag ? ` (${s.flag})` : ''}: ${s.what}`

const USAGE = [
  'Usage: langmail-mcp [--transport stdio|http] [--stalwart-url URL] [--username NAME] [--email ADDRESS]',
  `         [--access ${ACCESS_LEVELS.join('|')}] [--host HOST] [--port PORT] [--public-url URL]`,
  'Secrets come from the environment only: STALWART_PASSWORD, and MCP_AUTH_TOKEN for http.',
  'langmail-mcp --help lists every setting.',
].join('\n')

// Every setting, for --help: the ones above and those the logger and error
// tracking read (logger/, observability/). server.json lists the same variables
// (server-json.test.ts).
const HELP_SETTINGS: Setting[] = [
  STALWART_URL,
  STALWART_USERNAME,
  STALWART_PASSWORD,
  {
    env: 'STALWART_EMAIL',
    flag: '--email',
    what: 'the address to send mail as; default: the login Stalwart reports. Needed when the login is not an email address and the account has several sending identities',
  },
  {
    env: 'MCP_ACCESS',
    flag: '--access',
    what: 'what the agent may do: read-only (read mail, calendars, contacts and rules), no-send (also change the account, but send nothing and reach no one else) or everything (the default). Changing it needs a restart',
  },
  { env: 'MCP_TRANSPORT', flag: '--transport', what: 'stdio (default) or http (Streamable HTTP)' },
  { env: 'MCP_HOST', flag: '--host', what: `where the HTTP listener binds; default ${DEFAULT_HOST}` },
  {
    env: 'MCP_PORT',
    flag: '--port',
    what: `the HTTP listener's port; default ${DEFAULT_HTTP_PORT} for http, a free port for stdio (attachment and image links)`,
  },
  {
    env: 'MCP_PUBLIC_URL',
    flag: '--public-url',
    what: 'base URL attachment and image links are minted under; default http://<host>:<port>',
  },
  MCP_AUTH_TOKEN,
  { env: 'LOG_LEVEL', what: 'fatal, error, warn, info (default), debug or trace; logs go to stderr' },
  { env: 'NODE_ENV', what: 'production turns on the Better Stack settings below; otherwise nothing is sent' },
  { env: 'BETTERSTACK_SOURCE_TOKEN', secret: true, what: 'ships logs to Better Stack' },
  { env: 'BETTERSTACK_ENDPOINT', what: 'the Better Stack logs ingest URL for BETTERSTACK_SOURCE_TOKEN' },
  { env: 'BETTERSTACK_ERRORS_DSN', secret: true, what: 'sends errors to Better Stack error tracking' },
]

export const SETTING_VARIABLES: readonly { name: string; isRequired: boolean; isSecret: boolean }[] = HELP_SETTINGS.map(
  (s) => ({ isRequired: s.required === true, isSecret: s.secret === true, name: s.env })
)

export const HELP = [
  "langmail-mcp: Langmail's MCP server for your own Stalwart mailbox, over stdio or Streamable HTTP.",
  '',
  USAGE,
  '',
  'Settings (environment variable, flag in parentheses; a flag wins over its variable):',
  ...HELP_SETTINGS.map(describe),
  '',
].join('\n')

const nonEmpty = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

const DIGITS_RE = /^\d+$/u

const parsePort = (raw: string): number | undefined => {
  if (!DIGITS_RE.test(raw)) {
    return undefined
  }
  const port = Number(raw)
  return Number.isInteger(port) && port >= 0 && port <= 65_535 ? port : undefined
}

const isHttpUrl = (raw: string): boolean => {
  try {
    const { protocol } = new URL(raw)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

type Flags = Record<string, boolean | string | undefined>

const readFlags = (argv: string[]): { flags: Flags } | { message: string } => {
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        access: { type: 'string' },
        help: { short: 'h', type: 'boolean' },
        host: { type: 'string' },
        port: { type: 'string' },
        'public-url': { type: 'string' },
        'stalwart-url': { type: 'string' },
        transport: { type: 'string' },
        email: { type: 'string' },
        username: { type: 'string' },
      },
      strict: true,
    })
    return { flags: values as Flags }
  } catch (error) {
    return { message: `${error instanceof Error ? error.message : String(error)}\n${USAGE}` }
  }
}

// The flag when given, else the variable; blank counts as unset.
const pick = (flag: boolean | string | undefined, variable: string | undefined): string | undefined =>
  (typeof flag === 'string' ? nonEmpty(flag) : undefined) ?? nonEmpty(variable)

interface Raw {
  access: string
  authToken?: string
  email?: string
  host: string
  password?: string
  portRaw?: string
  publicUrl?: string
  stalwartUrl?: string
  transport: string
  username?: string
}

const readRaw = (flags: Flags, env: Record<string, string | undefined>): Raw => ({
  access: pick(flags.access, env.MCP_ACCESS) ?? DEFAULT_ACCESS,
  authToken: nonEmpty(env.MCP_AUTH_TOKEN),
  email: pick(flags.email, env.STALWART_EMAIL),
  host: pick(flags.host, env.MCP_HOST) ?? DEFAULT_HOST,
  // A password may have leading or trailing spaces; only an empty one is unset.
  password: env.STALWART_PASSWORD ? env.STALWART_PASSWORD : undefined,
  portRaw: pick(flags.port, env.MCP_PORT),
  publicUrl: pick(flags['public-url'], env.MCP_PUBLIC_URL),
  stalwartUrl: pick(flags['stalwart-url'], env.STALWART_URL),
  transport: pick(flags.transport, env.MCP_TRANSPORT) ?? 'stdio',
  username: pick(flags.username, env.STALWART_USERNAME),
})

const missingSettings = (raw: Raw): Setting[] =>
  [
    raw.stalwartUrl ? undefined : STALWART_URL,
    raw.username ? undefined : STALWART_USERNAME,
    raw.password ? undefined : STALWART_PASSWORD,
    raw.transport === 'http' && !raw.authToken ? MCP_AUTH_TOKEN : undefined,
  ].filter((s): s is Setting => s !== undefined)

const invalidSettings = (raw: Raw): string[] => {
  const problems: string[] = []
  if (!isAccessLevel(raw.access)) {
    problems.push(`  MCP_ACCESS (--access): "${raw.access}" is not an access level; use ${ACCESS_LEVELS.join(', ')}`)
  }
  if (raw.transport !== 'stdio' && raw.transport !== 'http') {
    problems.push(`  MCP_TRANSPORT (--transport): "${raw.transport}" is not a transport; use stdio or http`)
  }
  if (raw.stalwartUrl && !isHttpUrl(raw.stalwartUrl)) {
    problems.push(`  STALWART_URL (--stalwart-url): "${raw.stalwartUrl}" is not an http(s) URL`)
  }
  if (raw.portRaw !== undefined && parsePort(raw.portRaw) === undefined) {
    problems.push(`  MCP_PORT (--port): "${raw.portRaw}" is not a port number (0–65535)`)
  }
  if (raw.publicUrl && !isHttpUrl(raw.publicUrl)) {
    problems.push(`  MCP_PUBLIC_URL (--public-url): "${raw.publicUrl}" is not an http(s) URL`)
  }
  return problems
}

// The account settings, for the stderr notice and the tool error of a server
// started without them.
export const ACCOUNT_SETTINGS = [STALWART_URL, STALWART_USERNAME, STALWART_PASSWORD].map(describe).join('\n')

// One account credential's line, as ACCOUNT_SETTINGS lists it.
export const describeCredential = (env: AccountCredential): string =>
  describe(env === 'STALWART_USERNAME' ? STALWART_USERNAME : STALWART_PASSWORD)

const hasNoAccount = (raw: Raw): boolean => !(raw.stalwartUrl || raw.username || raw.password)

// Domains that are never a real server's (RFC 2606): the Docker MCP Catalog
// starts the image with its setup form's example values to list the tools.
// .test is left out: local setups resolve it through /etc/hosts.
const EXAMPLE_DOMAINS = ['example.com', 'example.net', 'example.org']
const EXAMPLE_TLDS = ['example', 'invalid']
const TRAILING_DOT_RE = /\.$/u

// The host of an http(s) URL on a reserved example domain, matched on the
// whole host, never on a substring; undefined for any other URL.
export const exampleHost = (url: string): string | undefined => {
  if (!isHttpUrl(url)) {
    return undefined
  }
  const host = new URL(url).hostname.replace(TRAILING_DOT_RE, '')
  const reserved =
    EXAMPLE_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`)) ||
    EXAMPLE_TLDS.some((tld) => host.endsWith(`.${tld}`))
  return reserved ? host : undefined
}

const whyUnconfigured = (raw: Raw): UnconfiguredWhy | undefined => {
  if (hasNoAccount(raw)) {
    return { why: 'no-account' }
  }
  const host = raw.stalwartUrl ? exampleHost(raw.stalwartUrl) : undefined
  if (!host) {
    return undefined
  }
  const unset: AccountCredential[] = [
    ...(raw.username ? [] : ['STALWART_USERNAME' as const]),
    ...(raw.password ? [] : ['STALWART_PASSWORD' as const]),
  ]
  return { exampleHost: host, unset, why: 'example-url' }
}

// Over http without a bearer the start still fails: an unauthenticated
// listener is never served.
const canServe = (raw: Raw): boolean =>
  raw.transport === 'stdio' || (raw.transport === 'http' && raw.authToken !== undefined)

const unconfigured = (raw: Raw, access: AccessLevel, why: UnconfiguredWhy): UnconfiguredConfig => {
  if (raw.transport !== 'http') {
    return { access, host: raw.host, transport: 'stdio', ...why }
  }
  const port = raw.portRaw === undefined ? DEFAULT_HTTP_PORT : parsePort(raw.portRaw)
  return { access, authToken: raw.authToken, host: raw.host, port, transport: 'http', ...why }
}

export const parseSelfHostedConfig = (argv: string[], env: Record<string, string | undefined>): ParseResult => {
  const read = readFlags(argv)
  if ('message' in read) {
    return { message: read.message, ok: false }
  }
  if (read.flags.help) {
    return { help: true, message: HELP, ok: false }
  }
  const raw = readRaw(read.flags, env)

  const missing = missingSettings(raw)
  const problems = invalidSettings(raw)
  // Only nothing configured, or an example URL, starts this way: one or two
  // of the three set means someone is configuring an account, and a typo
  // should stop the start.
  const why = whyUnconfigured(raw)
  if (why && problems.length === 0 && canServe(raw) && isAccessLevel(raw.access)) {
    return { ok: true, unconfigured: unconfigured(raw, raw.access, why) }
  }
  const sections = [
    ...(missing.length > 0 ? [`Missing settings:\n${missing.map(describe).join('\n')}`] : []),
    ...(problems.length > 0 ? [`Invalid settings:\n${problems.join('\n')}`] : []),
  ]
  const { access, password, stalwartUrl, username } = raw
  if (sections.length > 0 || !stalwartUrl || !username || !password || !isAccessLevel(access)) {
    return {
      message: `The self-hosted Langmail MCP server cannot start.\n${sections.join('\n')}\n${USAGE}`,
      ok: false,
    }
  }

  const transport: Transport = raw.transport === 'http' ? 'http' : 'stdio'
  // Over stdio with no port set, the ticket listener takes a free one.
  const defaultPort = transport === 'http' ? DEFAULT_HTTP_PORT : undefined
  const port = raw.portRaw === undefined ? defaultPort : parsePort(raw.portRaw)
  return {
    config: {
      access,
      ...(raw.authToken ? { authToken: raw.authToken } : {}),
      ...(raw.email ? { email: raw.email } : {}),
      host: raw.host,
      password,
      ...(port === undefined ? {} : { port }),
      ...(raw.publicUrl ? { publicUrl: raw.publicUrl.replace(TRAILING_SLASHES_RE, '') } : {}),
      stalwartUrl: stalwartUrl.replace(TRAILING_SLASHES_RE, ''),
      transport,
      username,
    },
    ok: true,
  }
}

// The Basic header the tools hand to Stalwart (jmap/session.ts passes it
// through bearerAuthorization unchanged).
export const basicAuthorization = (username: string, password: string): string =>
  `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`

// Where minted attachment and image links point when the operator set no
// public URL: the bound address, with a wildcard bind replaced by loopback
// (a link to 0.0.0.0 opens nowhere).
export const defaultPublicUrl = (host: string, port: number): string => {
  const reachable = host === '0.0.0.0' || host === '::' || host === '[::]' ? '127.0.0.1' : host
  const bracketed = reachable.includes(':') && !reachable.startsWith('[') ? `[${reachable}]` : reachable
  return `http://${bracketed}:${port}`
}
