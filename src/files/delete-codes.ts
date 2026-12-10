// In-memory store of delete_files confirmation codes. A preview mints a code
// bound to the user (principal) and to what the preview showed; only a call
// with that code deletes, once, within a few minutes. Single-process state, as
// with the download tickets (src/attachments/tickets.ts): a restart between
// preview and confirmation means a new preview.

import { randomInt } from 'node:crypto'

export const DELETE_CODE_TTL_MINUTES = 5
const DELETE_CODE_TTL_MS = DELETE_CODE_TTL_MINUTES * 60 * 1000
// Past this many pending codes of one principal, that principal's oldest is
// dropped. The cap is per principal, so one user's previews never push out
// another's codes (#144); memory stays bounded by users times this cap.
export const MAX_PENDING_PER_PRINCIPAL = 20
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
  // Each principal's pending codes, oldest first (a Set keeps insertion order).
  const byPrincipal = new Map<string, Set<string>>()
  const drop = (code: string): void => {
    const entry = pending.get(code)
    if (!entry) {
      return
    }
    pending.delete(code)
    const codes = byPrincipal.get(entry.principal)
    codes?.delete(code)
    if (codes?.size === 0) {
      byPrincipal.delete(entry.principal)
    }
  }
  const sweep = (): void => {
    const t = now()
    for (const [code, entry] of pending) {
      if (entry.expiresAt <= t) {
        drop(code)
      }
    }
  }
  return {
    mint: (principal, binding) => {
      sweep()
      const own = byPrincipal.get(principal)
      if (own && own.size >= MAX_PENDING_PER_PRINCIPAL) {
        const oldest = own.values().next().value
        if (oldest !== undefined) {
          drop(oldest)
        }
      }
      let code = newCode()
      while (pending.has(code)) {
        code = newCode()
      }
      pending.set(code, { binding, expiresAt: now() + DELETE_CODE_TTL_MS, principal })
      const codes = byPrincipal.get(principal) ?? new Set<string>()
      codes.add(code)
      byPrincipal.set(principal, codes)
      return code
    },
    take: (code, principal) => {
      sweep()
      const key = normalized(code)
      const entry = pending.get(key)
      if (!entry || entry.principal !== principal) {
        return
      }
      drop(key)
      return entry.binding
    },
  }
}
