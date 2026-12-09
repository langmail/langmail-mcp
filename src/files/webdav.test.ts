import { describe, expect, test } from 'bun:test'

import { PathError, segmentsOf, segmentsOfHref, urlOf } from './paths.ts'
import { createFilesClient, FilesError, parseMultistatus, parsePrincipal } from './webdav.ts'

const BASE = 'https://mail.example.com'
const ROOT = '/dav/file/ada%40example.com/'
const AUTH = 'Bearer tok'

const response = (href: string, props: string, status = 'HTTP/1.1 200 OK') =>
  `<D:response><D:href>${href}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>${status}</D:status></D:propstat></D:response>`

const multistatus = (...responses: string[]) =>
  `<?xml version="1.0" encoding="UTF-8"?><D:multistatus xmlns:D="DAV:">${responses.join('')}</D:multistatus>`

const PRINCIPAL = multistatus(
  response(
    '/dav/file/',
    '<D:current-user-principal><D:href>/dav/pal/ada%40example.com/</D:href></D:current-user-principal>'
  )
)

const FOLDER = multistatus(
  response(
    `${ROOT}Home/`,
    '<D:resourcetype><D:collection/></D:resourcetype><D:getlastmodified>Thu, 01 Oct 2026 08:00:00 GMT</D:getlastmodified>'
  ),
  response(
    `${ROOT}Home/Lease%202024.pdf`,
    '<D:resourcetype/><D:getcontentlength>1234</D:getcontentlength><D:getcontenttype>application/pdf</D:getcontenttype><D:getlastmodified>Thu, 01 Oct 2026 09:30:00 GMT</D:getlastmodified>'
  ),
  response(`${ROOT}Home/Taxes/`, '<D:resourcetype><D:collection/></D:resourcetype>'),
  // Outside the root: left out.
  response('/dav/file/other%40example.com/x.txt', '<D:resourcetype/>')
)

interface Call {
  depth: string | null
  method: string
  url: string
}

const fakeFetch = (answer: (call: Call) => Response) => {
  const calls: Call[] = []
  const impl = ((url: string, init: RequestInit) => {
    const call = { depth: new Headers(init.headers).get('depth'), method: init.method ?? 'GET', url }
    calls.push(call)
    return Promise.resolve(answer(call))
  }) as unknown as typeof fetch
  return { calls, impl }
}

describe('paths', () => {
  test('segments drop empty parts, dots and the leading slash', () => {
    expect(segmentsOf('/Home//Taxes/./2025.pdf')).toEqual(['Home', 'Taxes', '2025.pdf'])
    expect(segmentsOf('')).toEqual([])
    expect(segmentsOf('\\Home\\a.txt')).toEqual(['Home', 'a.txt'])
  })

  test('.. is refused', () => {
    expect(() => segmentsOf('/Home/../../etc')).toThrow(PathError)
  })

  test('urls encode each segment', () => {
    expect(urlOf(`${BASE}${ROOT}`, ['Home', 'Lease 2024.pdf'], false)).toBe(`${BASE}${ROOT}Home/Lease%202024.pdf`)
    expect(urlOf(`${BASE}${ROOT}`, ['a/b?'], true)).toBe(`${BASE}${ROOT}a%2Fb%3F/`)
    expect(urlOf(`${BASE}${ROOT}`, [], true)).toBe(`${BASE}${ROOT}`)
  })

  test('hrefs map back to segments under the root only', () => {
    expect(segmentsOfHref(ROOT, `${ROOT}Home/Lease%202024.pdf`)).toEqual(['Home', 'Lease 2024.pdf'])
    expect(segmentsOfHref(ROOT, `${BASE}${ROOT}a%2Fb`)).toEqual(['a/b'])
    expect(segmentsOfHref(ROOT, ROOT)).toEqual([])
    expect(segmentsOfHref(ROOT, '/dav/file/other/x')).toBeUndefined()
  })
})

describe('multistatus', () => {
  test('entries carry kind, size, type and last change', () => {
    const entries = parseMultistatus(ROOT, FOLDER)
    expect(entries).toEqual([
      { folder: true, modified: '2026-10-01T08:00:00.000Z', name: 'Home', segments: ['Home'] },
      {
        contentType: 'application/pdf',
        folder: false,
        modified: '2026-10-01T09:30:00.000Z',
        name: 'Lease 2024.pdf',
        segments: ['Home', 'Lease 2024.pdf'],
        size: 1234,
      },
      { folder: true, name: 'Taxes', segments: ['Home', 'Taxes'] },
    ])
  })

  test('the principal href is read from current-user-principal', () => {
    expect(parsePrincipal(PRINCIPAL)).toBe('/dav/pal/ada%40example.com/')
  })
})

describe('files client', () => {
  test('finds the root once per credential and lists a folder at depth 1', async () => {
    const { calls, impl } = fakeFetch(
      ({ url }) => new Response(url.endsWith('/dav/file/') ? PRINCIPAL : FOLDER, { status: 207 })
    )
    const files = createFilesClient({ serverUrl: `${BASE}/` }, impl)
    const { folder, children } = await files.list(AUTH, ['Home'])
    await files.list(AUTH, ['Home'])
    expect(folder.name).toBe('Home')
    expect(children.map((c) => c.name)).toEqual(['Lease 2024.pdf', 'Taxes'])
    expect(calls.filter((c) => c.url.endsWith('/dav/file/'))).toHaveLength(1)
    expect(calls[1]).toEqual({ depth: '1', method: 'PROPFIND', url: `${BASE}${ROOT}Home` })
  })

  test.each([403, 404])('a %i on /dav/file/ means file storage is not set up', async (status) => {
    const { impl } = fakeFetch(() => new Response('', { status }))
    const files = createFilesClient({ serverUrl: BASE }, impl)
    await expect(files.list(AUTH, [])).rejects.toMatchObject({ notSetUp: true })
  })

  test.each([403, 404])('a %i on the root means file storage is not set up', async (status) => {
    const { impl } = fakeFetch(({ url }) =>
      url.endsWith('/dav/file/') ? new Response(PRINCIPAL, { status: 207 }) : new Response('', { status })
    )
    const files = createFilesClient({ serverUrl: BASE }, impl)
    await expect(files.list(AUTH, [])).rejects.toMatchObject({ notSetUp: true })
  })

  test('a 404 below the root is a missing path, not missing storage', async () => {
    const { impl } = fakeFetch(({ url }) =>
      url.endsWith('/dav/file/') ? new Response(PRINCIPAL, { status: 207 }) : new Response('', { status: 404 })
    )
    const files = createFilesClient({ serverUrl: BASE }, impl)
    const error = await files.entry(AUTH, ['Nope']).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(FilesError)
    expect((error as FilesError).notSetUp).toBe(false)
    expect((error as FilesError).status).toBe(404)
  })

  test('a failed root lookup is not cached', async () => {
    let fail = true
    const { impl } = fakeFetch(({ url }) => {
      if (url.endsWith('/dav/file/')) {
        return fail ? new Response('', { status: 503 }) : new Response(PRINCIPAL, { status: 207 })
      }
      return new Response(FOLDER, { status: 207 })
    })
    const files = createFilesClient({ serverUrl: BASE }, impl)
    await expect(files.root(AUTH)).rejects.toBeInstanceOf(FilesError)
    fail = false
    expect((await files.root(AUTH)).url).toBe(`${BASE}${ROOT}`)
  })

  test('read stops at the limit and says more remains', async () => {
    const { impl } = fakeFetch(({ url }) =>
      url.endsWith('/dav/file/')
        ? new Response(PRINCIPAL, { status: 207 })
        : new Response('abcdefghij', { status: 200 })
    )
    const files = createFilesClient({ serverUrl: BASE }, impl)
    const { bytes, more } = await files.read(AUTH, ['a.txt'], 4)
    expect(new TextDecoder().decode(bytes)).toBe('abcd')
    expect(more).toBe(true)
    expect((await files.read(AUTH, ['a.txt'], 100)).more).toBe(false)
  })

  const recording = (answer: (method: string) => Response) => {
    const calls: { headers: Headers; method: string; url: string }[] = []
    const impl = ((url: string, init: RequestInit) => {
      if (url.endsWith('/dav/file/')) {
        return Promise.resolve(new Response(PRINCIPAL, { status: 207 }))
      }
      const method = init.method ?? 'GET'
      calls.push({ headers: new Headers(init.headers), method, url })
      return Promise.resolve(answer(method))
    }) as unknown as typeof fetch
    return { calls, impl }
  }

  test('a create is a PUT with If-None-Match: *, a replace one with If-Match', async () => {
    const { calls, impl } = recording(() => new Response(null, { status: 201 }))
    const files = createFilesClient({ serverUrl: BASE }, impl)
    const bytes = new TextEncoder().encode('hi')
    await files.write(AUTH, ['Home', 'a b.md'], bytes, { condition: { create: true }, contentType: 'text/markdown' })
    await files.write(AUTH, ['Home', 'a b.md'], bytes, { condition: { ifMatch: '"7"' }, contentType: 'text/markdown' })
    expect(calls.map((c) => [c.method, c.url, c.headers.get('if-none-match'), c.headers.get('if-match')])).toEqual([
      ['PUT', `${BASE}${ROOT}Home/a%20b.md`, '*', null],
      ['PUT', `${BASE}${ROOT}Home/a%20b.md`, null, '"7"'],
    ])
    expect(calls[0]?.headers.get('content-type')).toBe('text/markdown')
    expect(calls[0]?.headers.get('authorization')).toBe(AUTH)
  })

  test.each([
    [412, { create: true } as const, 'already exists. Nothing was saved.'],
    [412, { ifMatch: '"7"' }, 'changed or was removed since it was read. Nothing was replaced.'],
    [409, { create: true } as const, 'create_folder'],
    [507, { create: true } as const, 'file storage is full'],
  ])('a %i on a write says what happened', async (status, condition, message) => {
    const { impl } = recording(() => new Response(null, { status }))
    const files = createFilesClient({ serverUrl: BASE }, impl)
    const error = await files
      .write(AUTH, ['a.md'], new Uint8Array(), { condition, contentType: 'text/plain' })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(FilesError)
    expect((error as FilesError).status).toBe(status)
    expect((error as FilesError).message).toContain(message)
  })

  test('mkcol makes a folder URL, and a 405 means it was already there', async () => {
    let status = 201
    const { calls, impl } = recording(() => new Response(null, { status }))
    const files = createFilesClient({ serverUrl: BASE }, impl)
    expect(await files.mkcol(AUTH, ['Projects'])).toBe(true)
    status = 405
    expect(await files.mkcol(AUTH, ['Projects'])).toBe(false)
    expect(calls[0]).toMatchObject({ method: 'MKCOL', url: `${BASE}${ROOT}Projects/` })
  })

  test('quotaAvailable reads quota-available-bytes, and undefined without a quota', async () => {
    let props = response(ROOT, '<D:quota-available-bytes>5000</D:quota-available-bytes>')
    const { impl } = recording(() => new Response(multistatus(props), { status: 207 }))
    const files = createFilesClient({ serverUrl: BASE }, impl)
    expect(await files.quotaAvailable(AUTH)).toBe(5000)
    props = response(ROOT, '<D:quota-available-bytes/>', 'HTTP/1.1 404 Not Found')
    expect(await files.quotaAvailable(AUTH)).toBeUndefined()
  })

  test('a move or copy sends the destination URL and Overwrite: F, a folder as a folder URL', async () => {
    let status = 201
    const { calls, impl } = recording(() => new Response(null, { status }))
    const files = createFilesClient({ serverUrl: BASE }, impl)
    expect(await files.transfer(AUTH, 'MOVE', ['Scans', 'a b.pdf'], ['Taxes', 'a b.pdf'], { folder: false })).toBe(
      'done'
    )
    status = 207
    expect(await files.transfer(AUTH, 'COPY', ['Old'], ['Archive', 'Old'], { folder: true })).toBe('partial')
    expect(calls.map((c) => [c.method, c.url, c.headers.get('destination'), c.headers.get('overwrite')])).toEqual([
      ['MOVE', `${BASE}${ROOT}Scans/a%20b.pdf`, `${BASE}${ROOT}Taxes/a%20b.pdf`, 'F'],
      ['COPY', `${BASE}${ROOT}Old/`, `${BASE}${ROOT}Archive/Old/`, 'F'],
    ])
  })

  test.each([
    [412, '/Taxes/a.pdf already exists. Nothing was moved'],
    [409, 'The folder for /Taxes/a.pdf does not exist'],
    [507, 'file storage is full'],
  ])('a %i on a move says what happened', async (status, message) => {
    const { impl } = recording(() => new Response(null, { status }))
    const files = createFilesClient({ serverUrl: BASE }, impl)
    const error = await files
      .transfer(AUTH, 'MOVE', ['a.pdf'], ['Taxes', 'a.pdf'], { folder: false })
      .catch((e: unknown) => e)
    expect((error as FilesError).status).toBe(status)
    expect((error as FilesError).message).toContain(message)
  })

  test('a delete sends If-Match for a file and a folder URL for a folder; 207 is partial, 412 refused', async () => {
    let status = 204
    const { calls, impl } = recording(() => new Response(null, { status }))
    const files = createFilesClient({ serverUrl: BASE }, impl)
    expect(await files.remove(AUTH, ['a.md'], { folder: false, ifMatch: '"7"' })).toBe('done')
    status = 207
    expect(await files.remove(AUTH, ['Old'], { folder: true })).toBe('partial')
    expect(calls.map((c) => [c.method, c.url, c.headers.get('if-match')])).toEqual([
      ['DELETE', `${BASE}${ROOT}a.md`, '"7"'],
      ['DELETE', `${BASE}${ROOT}Old/`, null],
    ])
    status = 412
    const error = await files.remove(AUTH, ['a.md'], { folder: false, ifMatch: '"7"' }).catch((e: unknown) => e)
    expect((error as FilesError).message).toContain('changed since the preview')
  })

  test('entries carry their ETag', () => {
    const [entry] = parseMultistatus(
      ROOT,
      multistatus(response(`${ROOT}a.md`, '<D:getetag>&quot;42&quot;</D:getetag>'))
    )
    expect(entry?.etag).toBe('"42"')
  })
})
