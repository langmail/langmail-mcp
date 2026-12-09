import { afterEach, describe, expect, test } from 'bun:test'

import { type InternalAuthStub, startInternalAuthStub } from '../test-support/internal-auth-stub.ts'
import { DOMAIN_STORE_FAILED, makeCustomDomainStore } from './store.ts'

const ADDRESSES = {
  addresses: [],
  defaultSender: 'ana@langmail.me',
  domain: 'example.com',
  langmailAddress: 'ana@langmail.me',
}

describe('custom domain store over Auth', () => {
  let stub: InternalAuthStub | undefined
  afterEach(() => stub?.stop())

  test("sends each operation with the caller's user id", async () => {
    stub = startInternalAuthStub((path) => {
      if (path.endsWith('/get')) {
        return Response.json({ domain: null })
      }
      if (path.endsWith('/remove')) {
        return new Response(null, { status: 204 })
      }
      return Response.json({ addresses: ADDRESSES })
    })
    const store = makeCustomDomainStore(stub.auth)
    expect(await store.get('user-1')).toBeNull()
    expect(await store.addAddress('user-1', 'hello@example.com')).toEqual(ADDRESSES)
    expect(await store.remove('user-1')).toBe(true)
    expect(stub.requests.map(({ body, path }) => ({ body, path }))).toEqual([
      { body: { userId: 'user-1' }, path: '/internal/custom-domain/get' },
      { body: { address: 'hello@example.com', userId: 'user-1' }, path: '/internal/custom-domain/add-address' },
      { body: { userId: 'user-1' }, path: '/internal/custom-domain/remove' },
    ])
    expect(stub.requests.every((r) => r.authorization === 'Bearer internal-token')).toBe(true)
  })

  test('a refusal Auth explains comes back as its reason', async () => {
    stub = startInternalAuthStub((path) =>
      Response.json({ error: path.endsWith('/add') ? 'domain_taken' : 'ownership_unproven' }, { status: 409 })
    )
    const store = makeCustomDomainStore(stub.auth)
    expect(await store.add('user-1', 'example.com')).toEqual({ refused: 'domain_taken' })
    expect(await store.addAddress('user-1', 'hello@example.com')).toEqual({ refused: 'ownership_unproven' })
  })

  test('a 404 for no domain on remove reads as false', async () => {
    stub = startInternalAuthStub(() => Response.json({ error: 'no_domain' }, { status: 404 }))
    expect(await makeCustomDomainStore(stub.auth).remove('user-1')).toBe(false)
  })

  test('any other failure reads the same to the tools', async () => {
    for (const answer of [
      () => Response.json({ error: 'unauthorized' }, { status: 401 }),
      () => Response.json({ error: 'not_found' }, { status: 404 }),
      () => Response.json({ error: 'unavailable' }, { status: 503 }),
    ]) {
      stub?.stop()
      stub = startInternalAuthStub(answer)
      await expect(makeCustomDomainStore(stub.auth).addresses('user-1')).rejects.toThrow(DOMAIN_STORE_FAILED)
    }
    await expect(
      makeCustomDomainStore({ baseUrl: 'http://127.0.0.1:1', internalToken: 'x' }).get('user-1')
    ).rejects.toThrow(DOMAIN_STORE_FAILED)
  })
})
