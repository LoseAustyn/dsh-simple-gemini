/**
 * Durable OAuth session storage (`$DSH_HOME/plugins/gemini/auth.json`).
 *
 * Writes are atomic (temp file in the same directory + rename) and mode 0600.
 * A missing or corrupted file loads as `null` instead of breaking plugin
 * startup; secrets never leave this module's caller.
 */

import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/** Session fields that must be finite epoch milliseconds when present. */
const NUMERIC_FIELDS = ['expiresAt', 'signedInAt']
/** Session fields that must be strings when present. */
const STRING_FIELDS = ['email', 'name', 'project', 'tier']

/**
 * Validate a persisted OAuth session object.
 *
 * A refresh token is required (the plugin can always mint a fresh access
 * token, but cannot sign in again without the refresh token). Optional
 * identity fields must be well-typed when present.
 * @param {unknown} value - candidate session.
 * @returns {boolean} whether the session is usable.
 */
export function isValidSession(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const session = /** @type {Record<string, unknown>} */ (value)
  if (typeof session.refreshToken !== 'string' || session.refreshToken.trim() === '') return false
  if (session.accessToken !== undefined && (typeof session.accessToken !== 'string' || session.accessToken.trim() === '')) return false
  for (const field of NUMERIC_FIELDS) {
    if (session[field] !== undefined && session[field] !== null && (typeof session[field] !== 'number' || !Number.isFinite(session[field]))) return false
  }
  for (const field of STRING_FIELDS) {
    if (session[field] !== undefined && session[field] !== null && typeof session[field] !== 'string') return false
  }
  return true
}

/**
 * File-backed OAuth session store with atomic mode-0600 writes.
 */
export class AuthStore {
  /** @param {string} filePath - absolute path to `auth.json`. */
  constructor(filePath) {
    if (typeof filePath !== 'string' || filePath === '') throw new Error('AuthStore requires a file path')
    this.filePath = filePath
    /** @type {Promise<unknown>} serializes writes so temp files never race. */
    this.queue = Promise.resolve()
  }

  /**
   * Load the saved session.
   * @returns {Promise<object | null>} session, or null when missing/corrupted.
   */
  async load() {
    try {
      const raw = await readFile(this.filePath, 'utf8')
      const parsed = JSON.parse(raw)
      return isValidSession(parsed) ? parsed : null
    } catch {
      return null
    }
  }

  /**
   * Atomically persist a validated session with mode 0600.
   * @param {object} session - session to save.
   * @returns {Promise<void>} resolves once the rename completed.
   */
  save(session) {
    if (!isValidSession(session)) return Promise.reject(new Error('Refusing to save an invalid Gemini OAuth session'))
    const run = async () => {
      await mkdir(dirname(this.filePath), { recursive: true })
      const temp = `${this.filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
      try {
        await writeFile(temp, `${JSON.stringify(session, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
        await rename(temp, this.filePath)
      } catch (error) {
        try {
          await unlink(temp)
        } catch {
          // The temp file may not exist if mkdir/write failed first.
        }
        throw error
      }
    }
    const next = this.queue.then(run, run)
    this.queue = next.catch(() => {})
    return next
  }

  /**
   * Remove the saved session; a missing file is not an error.
   * @returns {Promise<void>} resolves once removed.
   */
  clear() {
    const run = async () => {
      try {
        await unlink(this.filePath)
      } catch (error) {
        if (error && typeof error === 'object' && error.code === 'ENOENT') return
        throw error
      }
    }
    const next = this.queue.then(run, run)
    this.queue = next.catch(() => {})
    return next
  }
}
