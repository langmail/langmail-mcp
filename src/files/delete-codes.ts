// In-memory store of delete_files confirmation codes. A preview mints a code
// bound to the user (principal) and to what the preview showed; only a call
// with that code deletes, once, within a few minutes. Single-process state, as
// with the download tickets (src/attachments/tickets.ts): a restart between
// preview and confirmation means a new preview.

import { randomInt } from 'node:crypto'

export const DELETE_CODE_TTL_MINUTES = 5
const DELETE_CODE_TTL_MS = DELETE_CODE_TTL_MINUTES * 60 * 1000
// Past this many pending codes, the oldest is dropped.
const MAX_PENDING = 10_000
// No 0/O, 1/I/L: the agent copies the code back, and the user may read it.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const CODE_LENGTH = 8

interface Pending<T> {
  binding: T
  expiresAt: number
  principal: string
}

export interface DeleteCodeStore<T> {
  /** A new code for `principal`, bound to `binding`. */
  mint: (principal: string, binding: T) => string
  /**
   * What `code` was bound to, used up by this call; undefined when it is
   * unknown, expired or another principal's, which leaves another's code as it is.
   */
  take: (code: string, principal: string) => T | undefined
}

const newCode = (): string => {
  let code = ''
  for (let i = 0; i < CODE_LENGTH; i += 1) {
    code += ALPHABET[randomInt(ALPHABET.length)]
  }
  return `${code.slice(0, 4)}-${code.slice(4)}`
}

/** The code as the store keeps it: upper case, with the dash. */
const normalized = (code: string): string => {
  const plain = code.trim().toUpperCase().replaceAll('-', '')
  return plain.length === CODE_LENGTH ? `${plain.slice(0, 4)}-${plain.slice(4)}` : plain
}

export const createDeleteCodeStore = <T>(now: () => number = Date.now): DeleteCodeStore<T> => {
  const pending = new Map<string, Pending<T>>()
  const sweep = (): void => {
    const t = now()
    for (const [code, entry] of pending) {
      if (entry.expiresAt <= t) {
        pending.delete(code)
      }
    }
  }
  return {
    mint: (principal, binding) => {
      sweep()
      if (pending.size >= MAX_PENDING) {
        const oldest = pending.keys().next().value
        if (oldest !== undefined) {
          pending.delete(oldest)
        }
      }
      let code = newCode()
      while (pending.has(code)) {
        code = newCode()
      }
      pending.set(code, { binding, expiresAt: now() + DELETE_CODE_TTL_MS, principal })
      return code
    },
    take: (code, principal) => {
      sweep()
      const key = normalized(code)
      const entry = pending.get(key)
      if (!entry || entry.principal !== principal) {
        return
      }
      pending.delete(key)
      return entry.binding
    },
  }
}
