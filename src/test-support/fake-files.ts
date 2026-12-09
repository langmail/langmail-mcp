// An in-memory FilesClient for the file tools' unit tests: a tree of folders
// and files keyed by their path from the root, answering as the WebDAV client
// does (a FilesError with status 404 for a missing path). Writes change the
// tree and refuse as Stalwart does: 412 on a failed condition, 409 for a
// missing folder, 507 past `quota` (bytes the user may still store). MOVE and
// COPY take a folder with everything in it and refuse a taken name (412), a
// missing folder (409) and a folder into itself (403); DELETE removes a
// folder with everything in it and checks a file's If-Match (412).

import {
  deleteStatusMessage,
  type FileEntry,
  type FilesClient,
  FilesError,
  transferStatusMessage,
  writeStatusMessage,
} from '../files/webdav.ts'

interface FakeFile {
  bytes?: Uint8Array | string
  contentType?: string
  /** Bumped on every write. */
  version?: number
}

export const ROOT_URL = 'https://mail.example.com/dav/file/ada%40example.com/'

const MODIFIED = '2026-10-01T08:00:00.000Z'

/** `tree` maps paths ("Home/Lease.pdf") to a file, or to null for a folder. */
export const fakeFiles = (
  tree: Record<string, FakeFile | null>,
  overrides: Partial<FilesClient> = {},
  quota?: number
): FilesClient & { calls: string[]; contents: (path: string) => string | undefined } => {
  const calls: string[] = []
  let available = quota
  const nodes = new Map<string, FakeFile | null>([['', null]])
  for (const [path, node] of Object.entries(tree)) {
    const segments = path.split('/')
    for (let i = 1; i < segments.length; i += 1) {
      nodes.set(segments.slice(0, i).join('/'), null)
    }
    nodes.set(path, node)
  }
  const bytesOf = (node: FakeFile): Uint8Array =>
    typeof node.bytes === 'string' ? new TextEncoder().encode(node.bytes) : (node.bytes ?? new Uint8Array())
  const entryOf = (key: string): FileEntry => {
    const node = nodes.get(key)
    const segments = key === '' ? [] : key.split('/')
    const entry: FileEntry = { folder: node === null, modified: MODIFIED, name: segments.at(-1) ?? '', segments }
    if (node) {
      entry.etag = `"${key}#${node.version ?? 0}"`
      entry.size = bytesOf(node).length
      if (node.contentType) {
        entry.contentType = node.contentType
      }
    }
    return entry
  }
  const find = (segments: readonly string[]): string => {
    const key = segments.join('/')
    if (!nodes.has(key)) {
      throw new FilesError(`/${key} does not exist in the user's files (404).`, 404)
    }
    return key
  }
  const parentOf = (key: string): string => key.split('/').slice(0, -1).join('/')
  /** `key` and every path below it. */
  const subtree = (key: string): string[] => [...nodes.keys()].filter((k) => k === key || k.startsWith(`${key}/`))
  return {
    calls,
    contents: (path) => {
      const node = nodes.get(path)
      return node ? new TextDecoder().decode(bytesOf(node)) : undefined
    },
    entry: (_authorization, segments) => {
      calls.push(`entry /${segments.join('/')}`)
      return Promise.resolve(entryOf(find(segments)))
    },
    list: (_authorization, segments) => {
      calls.push(`list /${segments.join('/')}`)
      const key = find(segments)
      const prefix = key === '' ? '' : `${key}/`
      const children = [...nodes.keys()]
        .filter((k) => k !== '' && k.startsWith(prefix) && !k.slice(prefix.length).includes('/'))
        .filter((k) => k !== key)
        .map(entryOf)
      return Promise.resolve({ children, folder: entryOf(key) })
    },
    read: (_authorization, segments, limit) => {
      calls.push(`read /${segments.join('/')}`)
      const node = nodes.get(find(segments))
      const bytes = node ? bytesOf(node) : new Uint8Array()
      return Promise.resolve({ bytes: bytes.subarray(0, limit), more: bytes.length > limit })
    },
    mkcol: (_authorization, segments) => {
      const key = segments.join('/')
      calls.push(`mkcol /${key}`)
      if (nodes.has(key)) {
        return Promise.resolve(false)
      }
      if (nodes.get(parentOf(key)) !== null) {
        return Promise.reject(new FilesError(writeStatusMessage(409, `/${key}`, { create: true }), 409))
      }
      nodes.set(key, null)
      return Promise.resolve(true)
    },
    remove: (_authorization, segments, { ifMatch }) => {
      const key = segments.join('/')
      calls.push(`delete /${key}${ifMatch ? ` if-match ${ifMatch}` : ''}`)
      if (!nodes.has(key)) {
        return Promise.reject(new FilesError(deleteStatusMessage(404, `/${key}`), 404))
      }
      if (ifMatch && entryOf(key).etag !== ifMatch) {
        return Promise.reject(new FilesError(deleteStatusMessage(412, `/${key}`), 412))
      }
      for (const k of subtree(key)) {
        nodes.delete(k)
      }
      return Promise.resolve('done' as const)
    },
    quotaAvailable: () => {
      calls.push('quota')
      return Promise.resolve(available)
    },
    root: () => Promise.resolve({ path: new URL(ROOT_URL).pathname, url: ROOT_URL }),
    transfer: (_authorization, method, from, to) => {
      const source = from.join('/')
      const target = to.join('/')
      calls.push(`${method.toLowerCase()} /${source} → /${target}`)
      const refuse = (status: number) =>
        Promise.reject(new FilesError(transferStatusMessage(status, method, `/${source}`, `/${target}`), status))
      if (!nodes.has(source)) {
        return refuse(404)
      }
      if (target === source || target.startsWith(`${source}/`)) {
        return refuse(403)
      }
      if (nodes.get(parentOf(target)) !== null) {
        return refuse(409)
      }
      if (nodes.has(target)) {
        return refuse(412)
      }
      for (const k of subtree(source)) {
        const node = nodes.get(k)
        nodes.set(`${target}${k.slice(source.length)}`, node ? { ...node } : null)
        if (method === 'MOVE') {
          nodes.delete(k)
        }
      }
      return Promise.resolve('done' as const)
    },
    write: (_authorization, segments, bytes, { condition, contentType }) => {
      const key = segments.join('/')
      calls.push(`write /${key} ${'create' in condition ? 'create' : `if-match ${condition.ifMatch}`}`)
      const refuse = (status: number) =>
        Promise.reject(new FilesError(writeStatusMessage(status, `/${key}`, condition), status))
      if (nodes.get(parentOf(key)) !== null) {
        return refuse(409)
      }
      const existing = nodes.get(key)
      if ('create' in condition ? nodes.has(key) : !existing || entryOf(key).etag !== condition.ifMatch) {
        return refuse(412)
      }
      const growth = bytes.length - (existing ? bytesOf(existing).length : 0)
      if (available !== undefined) {
        if (growth > available) {
          return refuse(507)
        }
        available -= growth
      }
      nodes.set(key, { bytes, contentType, version: (existing?.version ?? 0) + 1 })
      return Promise.resolve()
    },
    ...overrides,
  }
}
