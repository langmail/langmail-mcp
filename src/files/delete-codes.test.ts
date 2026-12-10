import { describe, expect, test } from 'bun:test'

import { createDeleteCodeStore, DELETE_CODE_TTL_MINUTES, MAX_PENDING_PER_PRINCIPAL } from './delete-codes.ts'

const CODE_RE = /^[A-Z2-9]{4}-[A-Z2-9]{4}$/u

describe('delete codes', () => {
  test('a code gives back its binding once, to its principal only', () => {
    const store = createDeleteCodeStore<string>()
    const code = store.mint('ada@example.com', 'b1')
    expect(code).toMatch(CODE_RE)
    expect(store.take(code, 'eve@example.com')).toBeUndefined()
    expect(store.take(code.toLowerCase().replace('-', ''), 'ada@example.com')).toBe('b1')
    expect(store.take(code, 'ada@example.com')).toBeUndefined()
  })

  test('a code expires', () => {
    let t = 0
    const store = createDeleteCodeStore<string>(() => t)
    const code = store.mint('ada@example.com', 'b1')
    t = DELETE_CODE_TTL_MINUTES * 60 * 1000
    expect(store.take(code, 'ada@example.com')).toBeUndefined()
  })

  test("another principal's previews do not push out a pending code", () => {
    const store = createDeleteCodeStore<string>()
    const code = store.mint('ada@example.com', 'a1')
    for (let i = 0; i < MAX_PENDING_PER_PRINCIPAL * 50; i += 1) {
      store.mint('eve@example.com', `e${i}`)
    }
    expect(store.take(code, 'ada@example.com')).toBe('a1')
    expect(store.take(code, 'ada@example.com')).toBeUndefined()
  })

  test('past the cap, a principal loses its own oldest code first', () => {
    const store = createDeleteCodeStore<number>()
    const codes = Array.from({ length: MAX_PENDING_PER_PRINCIPAL + 1 }, (_, i) => store.mint('ada@example.com', i))
    expect(store.take(codes[0] ?? '', 'ada@example.com')).toBeUndefined()
    for (let i = 1; i < codes.length; i += 1) {
      expect(store.take(codes[i] ?? '', 'ada@example.com')).toBe(i)
    }
  })
})
