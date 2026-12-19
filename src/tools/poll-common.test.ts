import { afterEach, describe, expect, test } from 'bun:test'

import { type JmapLive } from '../jmap/index.ts'
import { makePollAvailability } from './poll-common.ts'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

const live: JmapLive = {
  getSession: () =>
    Promise.resolve({
      apiUrl: 'https://mail.example.com/jmap/',
      downloadUrl: 'https://mail.example.com/d',
      primaryAccounts: { 'urn:ietf:params:jmap:mail': 'a', 'urn:stalwart:jmap': 's' },
      uploadUrl: 'https://mail.example.com/u',
    }),
  resolveAccountId: () => Promise.resolve('a'),
}

// The cache and its failure handling are availability.ts', tested through
// makeBookingAvailability (booking-common.test.ts); this pins the probe.
describe('makePollAvailability', () => {
  test('asks x:Poll/query on the Stalwart account: yes when answered, no on unknownMethod', async () => {
    const bodies: unknown[] = []
    let reply = (): unknown => ({ methodResponses: [['x:Poll/query', { ids: [] }, '0']] })
    globalThis.fetch = ((_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)))
      return Promise.resolve(Response.json(reply()))
    }) as unknown as typeof fetch
    expect(await makePollAvailability(live)('t1')).toBe(true)
    expect(bodies[0]).toMatchObject({ methodCalls: [['x:Poll/query', { accountId: 's', limit: 1 }, '0']] })
    reply = () => ({ methodResponses: [['error', { type: 'unknownMethod' }, '0']] })
    expect(await makePollAvailability(live)('t2')).toBe(false)
  })
})
