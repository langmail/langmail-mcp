// The user's file storage on Stalwart, over WebDAV (ADR 0024 in
// langmail/platform). The file root is `/dav/file/<account>/`; which account
// comes from the `current-user-principal` Stalwart reports for the
// credential, asked once per credential. Every request carries the caller's
// Authorization: the hosted bearer or the self-hosted app password.
//
// Only reads live here: PROPFIND at Depth 0 or 1 (never infinity, which would
// walk the whole tree in one answer) and GET.

import { XMLParser } from 'fast-xml-parser'

import { displayPath, segmentsOfHref, urlOf } from './paths.ts'

export interface FileEntry {
  contentType?: string
  folder: boolean
  /** ISO 8601, from getlastmodified. */
  modified?: string
  /** The last segment; "" for the root. */
  name: string
  /** From the root: [] is the root itself. */
  segments: string[]
  /** Bytes, from getcontentlength; folders have none. */
  size?: number
}

/**
 * A failed request, with a message written for the agent. `notSetUp`: the
 * account has no file storage (Stalwart refused or does not know its root).
 */
export class FilesError extends Error {
  override name = 'FilesError'
  readonly notSetUp: boolean
  readonly status: number | undefined
  constructor(message: string, status?: number, notSetUp = false) {
    super(message)
    this.status = status
    this.notSetUp = notSetUp
  }
}

export const notSetUpError = (status?: number): FilesError => new FilesError(NOT_SET_UP, status, true)

export const NOT_SET_UP =
  'File storage is not set up for this account: the mail server has no files for it. Nothing was read.'

export interface FileRoot {
  /** The root's path on the server, such as /dav/file/ada%40example.com/. */
  path: string
  /** Absolute, ending in a slash. */
  url: string
}

export interface FilesClient {
  /** The entry at `segments` (Depth 0). */
  entry: (authorization: string, segments: readonly string[]) => Promise<FileEntry>
  /** The folder at `segments` and what is directly in it (Depth 1). */
  list: (authorization: string, segments: readonly string[]) => Promise<{ children: FileEntry[]; folder: FileEntry }>
  /** The file's bytes up to `limit`, and whether it holds more. */
  read: (
    authorization: string,
    segments: readonly string[],
    limit: number
  ) => Promise<{ bytes: Uint8Array; contentType?: string; more: boolean }>
  /** The user's file root. */
  root: (authorization: string) => Promise<FileRoot>
}

export interface FilesConfig {
  /** Stalwart's base URL, such as https://mail.langmail.me. */
  serverUrl: string
}

const REQUEST_TIMEOUT_MS = 30_000
// Roots are cached per credential; past this many the oldest is dropped.
const MAX_CACHED_ROOTS = 1000
const TRAILING_SLASHES_RE = /\/+$/u
const OK_STATUS_RE = / 2\d\d(?: |$)/u

const parser = new XMLParser({
  htmlEntities: true,
  ignoreAttributes: true,
  isArray: (name) => name === 'response' || name === 'propstat',
  parseTagValue: false,
  removeNSPrefix: true,
})

type Xml = Record<string, unknown>

const text = (value: unknown): string | undefined => {
  if (typeof value === 'string') {
    return value.trim() || undefined
  }
  if (typeof value === 'number') {
    return String(value)
  }
  if (value && typeof value === 'object' && '#text' in value) {
    return text((value as Xml)['#text'])
  }
}

/** The props of the response's 2xx propstats, merged. */
const okProps = (response: Xml): Xml => {
  const props: Xml = {}
  for (const propstat of (response.propstat as Xml[] | undefined) ?? []) {
    if (OK_STATUS_RE.test(text(propstat.status) ?? '') && typeof propstat.prop === 'object' && propstat.prop) {
      Object.assign(props, propstat.prop)
    }
  }
  return props
}

const responsesOf = (xml: string): Xml[] => {
  const doc = parser.parse(xml) as Xml
  return ((doc.multistatus as Xml | undefined)?.response as Xml[] | undefined) ?? []
}

const toEntry = (segments: string[], props: Xml): FileEntry => {
  const length = text(props.getcontentlength)
  const size = length === undefined ? Number.NaN : Number(length)
  const modified = text(props.getlastmodified)
  const date = modified ? new Date(modified) : undefined
  const { resourcetype } = props
  const entry: FileEntry = {
    folder: typeof resourcetype === 'object' && resourcetype !== null && 'collection' in resourcetype,
    name: segments.at(-1) ?? '',
    segments,
  }
  const contentType = text(props.getcontenttype)
  if (contentType) {
    entry.contentType = contentType
  }
  if (date && !Number.isNaN(date.getTime())) {
    entry.modified = date.toISOString()
  }
  if (Number.isFinite(size)) {
    entry.size = size
  }
  return entry
}

/** The entries of a multistatus body under the root, duplicates left out. */
export const parseMultistatus = (rootPath: string, xml: string): FileEntry[] => {
  const seen = new Set<string>()
  const entries: FileEntry[] = []
  for (const response of responsesOf(xml)) {
    const href = text(response.href)
    const segments = href === undefined ? undefined : segmentsOfHref(rootPath, href)
    if (!segments) {
      continue
    }
    const key = segments.join('/')
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    entries.push(toEntry(segments, okProps(response)))
  }
  return entries
}

/** The href of the first current-user-principal in a multistatus body. */
export const parsePrincipal = (xml: string): string | undefined => {
  for (const response of responsesOf(xml)) {
    const principal = okProps(response)['current-user-principal']
    const href = principal && typeof principal === 'object' ? text((principal as Xml).href) : undefined
    if (href) {
      return href
    }
  }
}

const PROPS = '<d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getcontenttype/></d:prop>'
const PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:">${PROPS}</d:propfind>`
const PRINCIPAL_BODY =
  '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>'

/** What the agent can do after `status` on `path`. */
const statusMessage = (status: number, path: string): string => {
  switch (status) {
    case 401:
      return 'The mail server refused the credentials for file storage (401). Nothing was read.'
    case 403:
      return `The mail server does not allow reading ${path} (403). Nothing was read.`
    case 404:
      return `${path} does not exist in the user's files (404). List the folder above it with list_files to see what is there.`
    default:
      return `The mail server answered a file storage request for ${path} with HTTP ${status}. Nothing was read; try again.`
  }
}

export const createFilesClient = (cfg: FilesConfig, fetchImpl: typeof fetch = fetch): FilesClient => {
  const base = cfg.serverUrl.replace(TRAILING_SLASHES_RE, '')
  const roots = new Map<string, Promise<FileRoot>>()

  const send = async (url: string, path: string, init: RequestInit): Promise<Response> => {
    let res: Response
    try {
      // Never followed: the credential goes nowhere else.
      res = await fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    } catch (error) {
      throw new FilesError(
        `Could not reach the mail server's file storage: ${(error as Error).message}. Nothing was read; try again.`
      )
    }
    if (!res.ok) {
      await res.body?.cancel()
      throw new FilesError(statusMessage(res.status, path), res.status)
    }
    return res
  }

  const propfind = (authorization: string, url: string, path: string, depth: 0 | 1, body = PROPFIND_BODY) =>
    send(url, path, {
      body,
      headers: { authorization, 'content-type': 'application/xml; charset=utf-8', depth: String(depth) },
      method: 'PROPFIND',
    })

  const findRoot = async (authorization: string): Promise<FileRoot> => {
    let principal: string | undefined
    try {
      const res = await propfind(authorization, `${base}/dav/file/`, '/', 0, PRINCIPAL_BODY)
      principal = parsePrincipal(await res.text())
    } catch (error) {
      if (error instanceof FilesError && (error.status === 403 || error.status === 404)) {
        throw notSetUpError(error.status)
      }
      throw error
    }
    // /dav/pal/<account>/ → /dav/file/<account>/, keeping the server's encoding.
    const account = principal
      ?.split('/')
      .filter((s) => s !== '')
      .at(-1)
    if (!account) {
      throw notSetUpError()
    }
    const path = `/dav/file/${account}/`
    return { path, url: `${base}${path}` }
  }

  const root: FilesClient['root'] = (authorization) => {
    let cached = roots.get(authorization)
    if (!cached) {
      cached = findRoot(authorization)
      // A failure is not kept, so the next call asks again.
      cached.catch(() => roots.delete(authorization))
      if (roots.size >= MAX_CACHED_ROOTS) {
        const oldest = roots.keys().next().value
        if (oldest !== undefined) {
          roots.delete(oldest)
        }
      }
      roots.set(authorization, cached)
    }
    return cached
  }

  const entries = async (authorization: string, segments: readonly string[], depth: 0 | 1): Promise<FileEntry[]> => {
    const r = await root(authorization)
    const path = displayPath(segments)
    let res: Response
    try {
      // A folder URL ends in a slash; Stalwart answers either form.
      res = await propfind(authorization, urlOf(r.url, segments, false), path, depth)
    } catch (error) {
      if (segments.length === 0 && error instanceof FilesError && (error.status === 403 || error.status === 404)) {
        throw notSetUpError(error.status)
      }
      throw error
    }
    return parseMultistatus(r.path, await res.text())
  }

  const self = (found: FileEntry[], segments: readonly string[]): FileEntry => {
    const key = segments.join('/')
    const entry = found.find((e) => e.segments.join('/') === key)
    if (!entry) {
      throw new FilesError(statusMessage(404, displayPath(segments)), 404)
    }
    return entry
  }

  return {
    entry: async (authorization, segments) => self(await entries(authorization, segments, 0), segments),
    list: async (authorization, segments) => {
      const found = await entries(authorization, segments, 1)
      const folder = self(found, segments)
      const key = segments.join('/')
      return { children: found.filter((e) => e.segments.join('/') !== key), folder }
    },
    read: async (authorization, segments, limit) => {
      const r = await root(authorization)
      const res = await send(urlOf(r.url, segments, false), displayPath(segments), {
        headers: { authorization },
        method: 'GET',
      })
      const contentType = res.headers.get('content-type') ?? undefined
      const reader = res.body?.getReader()
      if (!reader) {
        return { bytes: new Uint8Array(), more: false, ...(contentType && { contentType }) }
      }
      const chunks: Uint8Array[] = []
      let total = 0
      while (total <= limit) {
        const { done, value } = await reader.read()
        if (done) {
          break
        }
        chunks.push(value)
        total += value.length
      }
      // Stops a body that goes on past the limit.
      await reader.cancel()
      return {
        bytes: Buffer.concat(chunks).subarray(0, limit),
        more: total > limit,
        ...(contentType && { contentType }),
      }
    },
    root,
  }
}
