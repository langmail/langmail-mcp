// The user's file storage on Stalwart, over WebDAV (ADR 0024 in
// langmail/platform). The file root is `/dav/file/<account>/`; which account
// comes from the `current-user-principal` Stalwart reports for the
// credential, asked once per credential. Every request carries the caller's
// Authorization: the hosted bearer or the self-hosted app password.
//
// Reads are PROPFIND at Depth 0 or 1 (never infinity, which would walk the
// whole tree in one answer) and GET. Writes are a conditional PUT, which never
// overwrites by accident (`If-None-Match: *` to create, `If-Match` with the
// ETag read to replace), and MKCOL, one folder at a time. MOVE and COPY send
// `Overwrite: F`, so they never replace either; DELETE removes a folder with
// everything in it, and Stalwart keeps no trash.

import { XMLParser } from 'fast-xml-parser'

import { displayPath, segmentsOfHref, urlOf } from './paths.ts'

export interface FileEntry {
  contentType?: string
  /** From getetag, quotes included: what a replace sends as If-Match. */
  etag?: string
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

/** The most a single file can be: Stalwart's WebDAV refuses a larger PUT with 413. */
export const MAX_FILE_BYTES = 25 * 1024 * 1024
export const MAX_FILE_MB = MAX_FILE_BYTES / (1024 * 1024)

/** What a write is allowed to find: nothing at the path, or the file at the ETag it read. */
export type WriteCondition = { create: true } | { ifMatch: string }

interface FileRoot {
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
  /**
   * Makes the folder at `segments`, whose parent exists. False when a folder
   * or file is already there (405), so nothing changed.
   */
  mkcol: (authorization: string, segments: readonly string[]) => Promise<boolean>
  /** The bytes the user may still store, or undefined when the server reports no quota. */
  quotaAvailable: (authorization: string) => Promise<number | undefined>
  /** The file's bytes up to `limit`, and whether it holds more. */
  read: (
    authorization: string,
    segments: readonly string[],
    limit: number
  ) => Promise<{ bytes: Uint8Array; contentType?: string; more: boolean }>
  /**
   * Deletes the file or folder at `segments`, a folder with everything in it,
   * for good. A file is deleted only while it still has the ETag `ifMatch`.
   * 'partial' when the server deleted only part of a folder (207).
   */
  remove: (
    authorization: string,
    segments: readonly string[],
    opts: { folder: boolean; ifMatch?: string | undefined }
  ) => Promise<'done' | 'partial'>
  /** The user's file root. */
  root: (authorization: string) => Promise<FileRoot>
  /**
   * Moves or copies the file or folder at `from` to `to`, never replacing
   * what is there (`Overwrite: F`). A refusal throws a FilesError with the
   * status: 412 for a taken name, 409 for a missing folder, 403 for a folder
   * into itself, 507 for full storage. 'partial' when the server moved or
   * copied only part of a folder (207).
   */
  transfer: (
    authorization: string,
    method: 'COPY' | 'MOVE',
    from: readonly string[],
    to: readonly string[],
    opts: { folder: boolean }
  ) => Promise<'done' | 'partial'>
  /**
   * Writes `bytes` to the file at `segments`, only under `condition`. A
   * refusal throws a FilesError with the status: 412 for an existing file
   * (create) or a changed one (ifMatch), 409 for a missing folder, 413 for a
   * file too large, 507 for full storage. A refused write leaves nothing:
   * Stalwart stores the body whole or not at all (files-stalwart.test.ts).
   */
  write: (
    authorization: string,
    segments: readonly string[],
    bytes: Uint8Array,
    opts: { condition: WriteCondition; contentType: string }
  ) => Promise<void>
}

interface FilesConfig {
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
  const etag = text(props.getetag)
  if (etag) {
    entry.etag = etag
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

const PROPS =
  '<d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getcontenttype/><d:getetag/></d:prop>'
const PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:">${PROPS}</d:propfind>`
const QUOTA_BODY =
  '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:quota-available-bytes/></d:prop></d:propfind>'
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

/** What did not happen when a write under `condition` failed. */
const notDone = (condition: WriteCondition): string =>
  'create' in condition ? 'Nothing was saved.' : 'Nothing was replaced; the file is as it was.'

/** The headers that make a PUT under `condition` refuse rather than overwrite. */
export const conditionHeaders = (condition: WriteCondition): Record<string, string> =>
  'create' in condition ? { 'if-none-match': '*' } : { 'if-match': condition.ifMatch }

/** What the agent can do after a refused write of `path`. */
export const writeStatusMessage = (status: number, path: string, condition: WriteCondition): string => {
  const create = 'create' in condition
  switch (status) {
    case 401:
      return `The mail server refused the credentials for file storage (401). ${notDone(condition)}`
    case 403:
      return `The mail server does not allow writing ${path} (403). ${notDone(condition)}`
    case 404:
    case 409:
      return create
        ? `The folder for ${path} does not exist (${status}). Nothing was saved. Make it with create_folder, or list the folders with list_files.`
        : `${path} is gone: it or its folder was moved or deleted (${status}). Nothing was replaced. Find it with list_files.`
    case 412:
      return create
        ? `${path} already exists. Nothing was saved. Save under another name, or ask the user whether to replace it, then use replace_file.`
        : `${path} changed or was removed since it was read. Nothing was replaced. Tell the user; replace it only if they still want to, after reading the current version with read_file.`
    case 413:
      return `The file is over the ${MAX_FILE_MB} MB a file in the user's files can be (413). ${notDone(condition)}`
    case 507:
      return `The user's file storage is full (507). ${notDone(condition)} Tell the user: they need to make room in their files first.`
    default:
      return `The mail server answered writing ${path} with HTTP ${status}. ${notDone(condition)} Try again.`
  }
}

/** What the agent can do after a refused MOVE or COPY of `path` to `to`. */
export const transferStatusMessage = (status: number, method: 'COPY' | 'MOVE', path: string, to: string): string => {
  const verb = method === 'MOVE' ? 'moved' : 'copied'
  switch (status) {
    case 401:
      return `The mail server refused the credentials for file storage (401). Nothing was ${verb}.`
    case 403:
      return `The mail server does not allow putting ${path} at ${to} (403). Nothing was ${verb}.`
    case 404:
      return `${path} is gone: it was moved or deleted (404). Nothing was ${verb}. Find it with list_files.`
    case 409:
      return `The folder for ${to} does not exist (409). Nothing was ${verb}. List the folders with list_files.`
    case 412:
      return `${to} already exists. Nothing was ${verb}; nothing is ever replaced.`
    case 507:
      return `The user's file storage is full (507). Nothing was ${verb}. Tell the user: they need to make room in their files first.`
    default:
      return `The mail server answered putting ${path} at ${to} with HTTP ${status}. Nothing was ${verb}; try again.`
  }
}

/** What the agent can do after a refused DELETE of `path`. */
export const deleteStatusMessage = (status: number, path: string): string => {
  switch (status) {
    case 401:
      return 'The mail server refused the credentials for file storage (401). Nothing was deleted.'
    case 403:
      return `The mail server does not allow deleting ${path} (403). Nothing was deleted.`
    case 404:
      return `${path} is already gone (404).`
    case 412:
      return `${path} changed since the preview (412). It was not deleted.`
    default:
      return `The mail server answered deleting ${path} with HTTP ${status}. It may not have been deleted; check with list_files.`
  }
}

/** A write that got no answer may have landed: what the agent should do. */
export const unansweredWrite = (path: string, reason: string): string =>
  `The mail server did not answer writing ${path} (${reason}), so it may or may not have been written. Check with list_files before trying again.`

export const createFilesClient = (cfg: FilesConfig, fetchImpl: typeof fetch = fetch): FilesClient => {
  const base = cfg.serverUrl.replace(TRAILING_SLASHES_RE, '')
  const roots = new Map<string, Promise<FileRoot>>()

  const send = async (
    url: string,
    path: string,
    init: RequestInit,
    message: (status: number) => string = (status) => statusMessage(status, path),
    unreachable: (reason: string) => string = (reason) =>
      `Could not reach the mail server's file storage: ${reason}. Nothing was read; try again.`
  ): Promise<Response> => {
    let res: Response
    try {
      // Never followed: the credential goes nowhere else.
      res = await fetchImpl(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
    } catch (error) {
      throw new FilesError(unreachable((error as Error).message))
    }
    if (!res.ok) {
      await res.body?.cancel()
      throw new FilesError(message(res.status), res.status)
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
    mkcol: async (authorization, segments) => {
      const r = await root(authorization)
      const path = displayPath(segments)
      try {
        await send(urlOf(r.url, segments, true), path, { headers: { authorization }, method: 'MKCOL' }, (status) =>
          writeStatusMessage(status, path, { create: true })
        )
        return true
      } catch (error) {
        if (error instanceof FilesError && error.status === 405) {
          return false
        }
        throw error
      }
    },
    remove: async (authorization, segments, { folder, ifMatch }) => {
      const r = await root(authorization)
      const path = displayPath(segments)
      const res = await send(
        urlOf(r.url, segments, folder),
        path,
        { headers: { authorization, ...(ifMatch && { 'if-match': ifMatch }) }, method: 'DELETE' },
        (status) => deleteStatusMessage(status, path),
        (reason) =>
          `The mail server did not answer deleting ${path} (${reason}), so it may or may not be gone. Check with list_files before trying again.`
      )
      await res.body?.cancel()
      return res.status === 207 ? 'partial' : 'done'
    },
    quotaAvailable: async (authorization) => {
      const r = await root(authorization)
      const res = await propfind(authorization, r.url, '/', 0, QUOTA_BODY)
      const [response] = responsesOf(await res.text())
      const available = response ? text(okProps(response)['quota-available-bytes']) : undefined
      const bytes = available === undefined ? Number.NaN : Number(available)
      return Number.isFinite(bytes) ? bytes : undefined
    },
    root,
    transfer: async (authorization, method, from, to, { folder }) => {
      const r = await root(authorization)
      const path = displayPath(from)
      const target = displayPath(to)
      const res = await send(
        urlOf(r.url, from, folder),
        path,
        {
          headers: { authorization, destination: urlOf(r.url, to, folder), overwrite: 'F' },
          method,
        },
        (status) => transferStatusMessage(status, method, path, target),
        (reason) =>
          `The mail server did not answer putting ${path} at ${target} (${reason}), so it may or may not be there. Check with list_files before trying again.`
      )
      await res.body?.cancel()
      return res.status === 207 ? 'partial' : 'done'
    },
    write: async (authorization, segments, bytes, { condition, contentType }) => {
      const r = await root(authorization)
      const path = displayPath(segments)
      const res = await send(
        urlOf(r.url, segments, false),
        path,
        {
          body: bytes,
          headers: { authorization, 'content-type': contentType, ...conditionHeaders(condition) },
          method: 'PUT',
        },
        (status) => writeStatusMessage(status, path, condition),
        (reason) => unansweredWrite(path, reason)
      )
      await res.body?.cancel()
    },
  }
}
