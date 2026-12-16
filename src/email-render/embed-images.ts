// The images of a preview without links (self-hosted MCP_LINKS off): nothing
// serves /attachments or /image-proxy, so the email's inline (cid) parts and
// its remote images are fetched here, in process, and put into the sanitized
// HTML as data:image/… sources. Remote images go through the image proxy's
// checks (fetchCheckedImage), so the sender's servers still never see the
// user's client.
//
// The sanitizer's resolvers are synchronous, so the HTML is sanitized twice:
// the first pass collects the sources, the fetches run, and the second pass
// substitutes what arrived. An image that does not arrive is dropped and
// counted, so the agent can tell the user.

import { readBounded } from '../jmap/blob.ts'
import { logger } from '../logger/index.ts'
import { fetchCheckedImage, type ImageFetchOptions, isRasterImageType } from './image-proxy.ts'
import { sanitizeEmailHtml } from './sanitize.ts'

// Caps that keep a newsletter's preview under about 5 MB (issue #196's brief).
export const EMBED_LIMITS = {
  // At most this many fetches at once.
  concurrency: 6,
  // Per image.
  maxImageBytes: 1024 * 1024,
  // All images together; once reached, no further fetch starts.
  maxTotalBytes: 4 * 1024 * 1024,
  // For all fetches together.
  timeoutMs: 10_000,
}

export type EmbedLimits = typeof EMBED_LIMITS

export interface FetchedImage {
  bytes: Uint8Array
  type: string
}

export interface EmbedSources {
  // The inline part's bytes for a Content-ID, at most `limit` of them, or
  // null when the message has no such part, it is not a raster image, or it
  // is larger than `limit`.
  cid: (cid: string, limit: number, signal: AbortSignal) => Promise<FetchedImage | null>
  // A remote image's bytes, or null when it is refused, unreachable, not a
  // raster image, or larger than `limit`.
  remote: (url: string, limit: number, signal: AbortSignal) => Promise<FetchedImage | null>
}

export interface EmbeddedHtml {
  html: string
  // Images the email references that the preview does not show, counted once
  // per distinct source.
  imagesLeftOut: number
}

interface Source {
  kind: 'cid' | 'remote'
  ref: string
}

const keyOf = (s: Source): string => `${s.kind}:${s.ref}`

const dataUri = (image: FetchedImage): string => {
  const bare = (image.type.split(';')[0] ?? '').trim().toLowerCase()
  return `data:${bare};base64,${Buffer.from(image.bytes).toString('base64')}`
}

// Resolves with the promise's value, or null once the signal aborts: a fetch
// that ignores the signal must not hold the preview past the deadline.
const orNullOnAbort = <T>(promise: Promise<T | null>, signal: AbortSignal): Promise<T | null> =>
  new Promise((resolve) => {
    const onAbort = (): void => resolve(null)
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(resolve, () => resolve(null)).finally(() => signal.removeEventListener('abort', onAbort))
  })

export const embedEmailImages = async (
  rawHtml: string,
  sources: EmbedSources,
  limits: EmbedLimits = EMBED_LIMITS
): Promise<EmbeddedHtml> => {
  // Pass 1: the distinct sources, in document order.
  const wanted = new Map<string, Source>()
  sanitizeEmailHtml(rawHtml, {
    resolveCid: (ref) => {
      wanted.set(keyOf({ kind: 'cid', ref }), { kind: 'cid', ref })
      return null
    },
    resolveRemote: (ref) => {
      wanted.set(keyOf({ kind: 'remote', ref }), { kind: 'remote', ref })
      return null
    },
  })

  // A ref'd timer, not AbortSignal.timeout: Node does not keep the event loop
  // alive for the latter, so a fetch that never settles would leave the
  // preview pending instead of ending it at the deadline.
  const deadline = new AbortController()
  const timer = setTimeout(
    () => deadline.abort(new DOMException('preview images timed out', 'TimeoutError')),
    limits.timeoutMs
  )
  const { signal } = deadline
  const embedded = new Map<string, string>()
  const queue = [...wanted.entries()]
  let total = 0
  const worker = async (): Promise<void> => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      if (signal.aborted || total >= limits.maxTotalBytes) {
        return
      }
      const [key, source] = next
      const fetchOne = source.kind === 'cid' ? sources.cid : sources.remote
      const image = await orNullOnAbort(fetchOne(source.ref, limits.maxImageBytes, signal), signal)
      if (
        image &&
        image.bytes.byteLength <= limits.maxImageBytes &&
        isRasterImageType(image.type) &&
        total + image.bytes.byteLength <= limits.maxTotalBytes
      ) {
        total += image.bytes.byteLength
        embedded.set(key, dataUri(image))
      }
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.max(1, limits.concurrency) }, worker))
  } finally {
    clearTimeout(timer)
  }

  // Pass 2: substitute what arrived; the rest is dropped.
  const html = sanitizeEmailHtml(rawHtml, {
    resolveCid: (ref) => embedded.get(keyOf({ kind: 'cid', ref })) ?? null,
    resolveRemote: (ref) => embedded.get(keyOf({ kind: 'remote', ref })) ?? null,
  })
  const imagesLeftOut = wanted.size - embedded.size
  if (imagesLeftOut > 0) {
    // Counts only: the sources are sender infrastructure.
    logger.info({ embedded: embedded.size, leftOut: imagesLeftOut }, 'preview left images out')
  }
  return { html, imagesLeftOut }
}

// The remote side of EmbedSources: the image proxy's resolve-and-pin fetch
// and checks, with the body read here under the cap.
export const createRemoteImageSource =
  (options: ImageFetchOptions = {}): EmbedSources['remote'] =>
  async (url, limit, signal) => {
    const image = await fetchCheckedImage(url, limit, signal, options)
    if (!image.ok) {
      return null
    }
    try {
      const { bytes, more } = await readBounded(new Response(image.body), limit)
      return more ? null : { bytes, type: image.type }
    } catch {
      logger.warn(signal.aborted ? 'image proxy upstream timed out' : 'image proxy upstream body failed')
      return null
    }
  }
