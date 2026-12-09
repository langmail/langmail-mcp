// Paths in the user's file storage, as the agent sees them: "/" is the
// user's file root, "/Home/Lease 2024.pdf" a file under it. The agent may
// leave the leading slash out. `..` is refused, so a path never leaves the
// root, and `.` and empty segments are dropped.

export class PathError extends Error {
  override name = 'PathError'
}

const SEPARATORS_RE = /[/\\]+/u

/** The path's segments, or a PathError for `..`. */
export const segmentsOf = (path: string): string[] => {
  const segments = path
    .trim()
    .split(SEPARATORS_RE)
    .filter((s) => s !== '' && s !== '.')
  if (segments.includes('..')) {
    throw new PathError(`"${path}" goes up with "..". Paths start at the top of the user's files, such as "/Home".`)
  }
  return segments
}

/** The display form of a path: "/" for the root, "/Home/Lease.pdf" otherwise. */
export const displayPath = (segments: readonly string[]): string => `/${segments.join('/')}`

/** The URL of `segments` under `rootUrl` (which ends in a slash). */
export const urlOf = (rootUrl: string, segments: readonly string[], folder: boolean): string => {
  const encoded = segments.map((s) => encodeURIComponent(s)).join('/')
  if (encoded === '') {
    return rootUrl
  }
  return `${rootUrl}${encoded}${folder ? '/' : ''}`
}

/**
 * The segments of an href a PROPFIND returned, relative to the root's path,
 * or undefined when the href is not under the root. Split before decoding, so
 * a name with an encoded slash stays one segment.
 */
export const segmentsOfHref = (rootPath: string, href: string): string[] | undefined => {
  let pathname: string
  try {
    pathname = new URL(href, 'http://x').pathname
  } catch {
    return
  }
  const root = decodedSegments(rootPath)
  const segments = decodedSegments(pathname)
  if (!(root && segments) || segments.length < root.length || root.some((s, i) => segments[i] !== s)) {
    return
  }
  return segments.slice(root.length)
}

const decodedSegments = (pathname: string): string[] | undefined => {
  try {
    return pathname
      .split('/')
      .filter((s) => s !== '')
      .map((s) => decodeURIComponent(s))
  } catch {
    return
  }
}
