import { describe, expect, test } from 'bun:test'

import { createDeleteCodeStore, DELETE_CODE_TTL_MINUTES } from './delete-codes.ts'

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
})
