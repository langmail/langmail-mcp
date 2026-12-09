import { describe, expect, test } from 'bun:test'

import { addEmailAddresses } from './add-email-addresses.ts'
import { checkDomain } from './check-domain.ts'
import { defaultSenderFor } from './custom-domain-common.ts'
import { fakeDomainStore, LANGMAIL_ADDRESS } from './custom-domain-test-fixtures.ts'
import { removeEmailAddresses } from './remove-email-addresses.ts'
import { setDefaultFrom } from './set-default-from.ts'

const userId = 'user-1'
const text = (result: { content: { text: string }[] }): string => result.content.map((c) => c.text).join('\n')

const add = (store: ReturnType<typeof fakeDomainStore>, addresses: string[]) =>
  addEmailAddresses(store, { args: { addresses }, userId })

describe('add_email_addresses', () => {
  test('on a new domain adds the domain, reports the records, and says the addresses wait for ownership', async () => {
    const store = fakeDomainStore({ foreignMxHosts: ['aspmx.l.google.com'] })
    const result = await add(store, ['hello@example.com', 'Billing@Example.com'])
    const out = text(result)
    expect(result.isError).toBeUndefined()
    expect(store.state.domain).toBe('example.com')
    // Each address is tried; Auth refuses them until ownership is proven.
    expect(store.calls.filter((c) => c.startsWith('add-address'))).toEqual([
      'add-address hello@example.com',
      'add-address billing@example.com',
    ])
    expect(store.state.local).toEqual([])
    expect(out).toContain('Added the domain example.com to the account.')
    expect(out).toContain('Not added yet: hello@example.com, billing@example.com.')
    expect(out).toContain('run add_email_addresses again')
    expect(out).toContain('ownership not proven yet')
    expect(out).toContain('- [MISSING] ownership: TXT _langmail.example.com value: langmail-verification=abc123')
    expect(out).toContain('value: v=spf1 include:_spf.google.com include:langmail.me ~all')
    expect(out).toContain('Mail for example.com goes to aspmx.l.google.com today.')
    expect(out).toContain('Ask the user before telling them to change MX')
  })

  test('once ownership is proven adds each new address and is a no-op for the ones already there', async () => {
    const store = fakeDomainStore({ domain: 'example.com', local: ['hello'], ownershipProven: true })
    const out = text(await add(store, ['hello@example.com', 'billing@example.com']))
    expect(store.state.local).toEqual(['hello', 'billing'])
    expect(out).toContain('Added: billing@example.com.')
    expect(out).toContain('Already on the account: hello@example.com.')
    expect(store.calls).not.toContain('add example.com')
    expect(store.calls).not.toContain('add-address hello@example.com')
  })

  test('reports an address another account holds, and keeps the ones added', async () => {
    const store = fakeDomainStore({ domain: 'example.com', ownershipProven: true, taken: ['sales@example.com'] })
    const out = text(await add(store, ['hello@example.com', 'sales@example.com']))
    expect(out).toContain('Added: hello@example.com.')
    expect(out).toContain('Not added: sales@example.com (another account holds this address.).')
  })

  test.each([
    [['*@example.com'], 'is a catch-all'],
    [['@example.com'], 'is a catch-all'],
    [['hello@example.com', 'hello@example.org'], 'on 2 domains'],
    [['not-an-address'], 'Not an email address'],
  ])('refuses %p before any call, and says nothing was added', async (addresses, why) => {
    const store = fakeDomainStore()
    const result = await add(store, addresses)
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(why)
    expect(text(result)).toContain('Nothing was added.')
    expect(store.calls).toEqual([])
  })

  test('refuses a different domain than the account’s', async () => {
    const store = fakeDomainStore({ domain: 'example.com', ownershipProven: true })
    const result = await add(store, ['hello@example.org'])
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('This account’s domain is example.com')
    expect(text(result)).toContain('Nothing was added.')
  })

  test('refuses more than ten in total without adding any', async () => {
    const local = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i']
    const store = fakeDomainStore({ domain: 'example.com', local, ownershipProven: true })
    const result = await add(store, ['j@example.com', 'k@example.com'])
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('at most 10')
    expect(store.state.local).toEqual(local)
  })

  test('refuses Langmail’s own domain', async () => {
    const result = await add(fakeDomainStore(), ['me@langmail.me'])
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('Langmail’s own domain')
  })
})

describe('check_domain', () => {
  test('says when the account has no domain', async () => {
    expect(text(await checkDomain(fakeDomainStore(), { userId }))).toContain('has no own domain')
  })

  test('names the wrong record with what DNS holds, the addresses and the default', async () => {
    const store = fakeDomainStore({
      domain: 'example.com',
      local: ['hello'],
      ownershipProven: true,
    })
    const get = store.get
    store.get = async (id) => {
      const view = await get(id)
      return (
        view && {
          ...view,
          records: view.records.map((r) =>
            r.purpose === 'dkim' ? { ...r, found: ['v=DKIM1; p=old'], status: 'wrong' as const } : r
          ),
        }
      )
    }
    const out = text(await checkDomain(store, { userId }))
    expect(out).toContain('[WRONG] dkim: TXT langmail._domainkey.example.com value: v=DKIM1; k=rsa; p=MIIBIjAN')
    expect(out).toContain('(DNS has now: v=DKIM1; p=old)')
    expect(out).toContain('- hello@example.com: can send no')
    expect(out).toContain(`Default sending address (used when no sender is named): ${LANGMAIL_ADDRESS}.`)
  })

  test('with ownership proven and no addresses, points at add_email_addresses', async () => {
    const store = fakeDomainStore({ domain: 'example.com', ownershipProven: true })
    expect(text(await checkDomain(store, { userId }))).toContain(
      'No addresses on example.com yet: add the ones the user wants with add_email_addresses.'
    )
  })
})

describe('set_default_from', () => {
  const ready = () =>
    fakeDomainStore({ canSend: true, domain: 'example.com', local: ['hello', 'billing'], ownershipProven: true })

  test('sets an address that can send', async () => {
    const store = ready()
    const out = text(
      await setDefaultFrom(store, { args: { address: 'Hello@example.com' }, principal: LANGMAIL_ADDRESS, userId })
    )
    expect(out).toContain('Default sending address: hello@example.com.')
    expect(store.state.defaultSender).toBe('hello@example.com')
  })

  test('refuses an address that cannot send yet, naming the ones that can', async () => {
    const store = fakeDomainStore({ domain: 'example.com', local: ['hello'], ownershipProven: true })
    const result = await setDefaultFrom(store, {
      args: { address: 'hello@example.com' },
      principal: LANGMAIL_ADDRESS,
      userId,
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('cannot send yet')
    expect(text(result)).toContain(`Addresses that can send now: ${LANGMAIL_ADDRESS}.`)
    expect(store.calls).not.toContain('set-default-sender hello@example.com')
  })

  test('on the Free plan says sending is off, not that DNS is wrong', async () => {
    const s = ready()
    const addresses = s.addresses
    s.addresses = async (id) => {
      const current = await addresses(id)
      return 'refused' in current
        ? current
        : {
            ...current,
            addresses: current.addresses.map((a) => ({ ...a, canSend: false })),
            sendingOff: 'free_plan' as const,
          }
    }
    const result = await setDefaultFrom(s, {
      args: { address: 'hello@example.com' },
      principal: LANGMAIL_ADDRESS,
      userId,
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('the account is on the Free plan')
    expect(text(result)).not.toContain('SPF')
  })

  test('takes the Langmail address on an account without a domain', async () => {
    const result = await setDefaultFrom(fakeDomainStore(), {
      args: { address: LANGMAIL_ADDRESS },
      principal: LANGMAIL_ADDRESS,
      userId,
    })
    expect(result.isError).toBeUndefined()
    expect(text(result)).toContain(`Default sending address: ${LANGMAIL_ADDRESS}.`)
  })
})

describe('remove_email_addresses', () => {
  const store = () =>
    fakeDomainStore({
      canSend: true,
      defaultSender: 'billing@example.com',
      domain: 'example.com',
      local: ['hello', 'billing'],
      ownershipProven: true,
    })

  test('removes an address, says mail to it bounces, and the default falls back', async () => {
    const s = store()
    const out = text(await removeEmailAddresses(s, { args: { addresses: ['billing@example.com'] }, userId }))
    expect(out).toContain('Removed: billing@example.com. Mail to it bounces from now on.')
    expect(out).toContain('Addresses left on example.com: hello@example.com.')
    expect(out).toContain(`Default sending address: ${LANGMAIL_ADDRESS}.`)
  })

  test('refuses an address the account does not have, and removes nothing', async () => {
    const s = store()
    const result = await removeEmailAddresses(s, {
      args: { addresses: ['hello@example.com', 'sales@example.com'] },
      userId,
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('Not addresses on this account: sales@example.com. Nothing was removed.')
    expect(s.state.local).toEqual(['hello', 'billing'])
  })

  test('when Auth fails part way, says which were removed so a retry names only the rest', async () => {
    const s = store()
    const remove = s.removeAddress
    s.removeAddress = (id, address) =>
      address === 'hello@example.com' ? Promise.reject(new Error('down')) : remove(id, address)
    const out = text(
      await removeEmailAddresses(s, { args: { addresses: ['billing@example.com', 'hello@example.com'] }, userId })
    )
    expect(out).toContain('Removed: billing@example.com.')
    expect(out).toContain('Not removed: hello@example.com (could not be removed right now')
  })

  test('removes the whole domain', async () => {
    const s = store()
    const out = text(await removeEmailAddresses(s, { args: { domain: 'Example.com' }, userId }))
    expect(out).toContain('Removed example.com and every address on it')
    expect(s.state.domain).toBeNull()
  })

  test('on an account without an own domain says there is nothing to remove, not to add one', async () => {
    const s = fakeDomainStore()
    const result = await removeEmailAddresses(s, { args: { addresses: ['billing@example.com'] }, userId })
    expect(result.isError).toBe(true)
    expect(text(result)).toBe('This account has no own domain. Nothing was removed.')
    expect(s.calls.filter((c) => c.startsWith('remove'))).toEqual([])
  })

  test('when the domain goes away part way, the address refused says the account has no own domain', async () => {
    const s = store()
    s.removeAddress = () => Promise.resolve({ refused: 'no_domain' as const })
    const result = await removeEmailAddresses(s, { args: { addresses: ['billing@example.com'] }, userId })
    expect(result.isError).toBe(true)
    expect(text(result)).toBe(
      'Not removed: billing@example.com (This account has no own domain.). Nothing was removed.'
    )
  })

  test('refuses both or neither of addresses and domain', async () => {
    for (const args of [{}, { addresses: ['hello@example.com'], domain: 'example.com' }]) {
      const result = await removeEmailAddresses(store(), { args, userId })
      expect(result.isError).toBe(true)
      expect(text(result)).toContain('Nothing was removed.')
    }
  })
})

describe('the default sending address for composition', () => {
  test('is the stored address when it can send', async () => {
    const s = fakeDomainStore({
      canSend: true,
      defaultSender: 'hello@example.com',
      domain: 'example.com',
      local: ['hello'],
      ownershipProven: true,
    })
    expect(await defaultSenderFor(s, userId)).toBe('hello@example.com')
  })

  test('is the login address when the stored one cannot send or there is none', async () => {
    const cannotSend = fakeDomainStore({
      defaultSender: 'hello@example.com',
      domain: 'example.com',
      local: ['hello'],
      ownershipProven: true,
    })
    expect(await defaultSenderFor(cannotSend, userId)).toBeNull()
    expect(await defaultSenderFor(fakeDomainStore(), userId)).toBeNull()
  })

  test('throws when Auth fails, so nothing goes out from the wrong address', async () => {
    const failing = fakeDomainStore()
    failing.addresses = () => Promise.reject(new Error('down'))
    await expect(defaultSenderFor(failing, userId)).rejects.toThrow('down')
  })
})

describe('addresses with a trailing dot', () => {
  test('read as the domain without it, as Auth reads them', async () => {
    const store = fakeDomainStore({ domain: 'example.com', ownershipProven: true })
    const out = text(await add(store, ['hello@example.com.']))
    expect(out).toContain('Added: hello@example.com.')
  })
})
