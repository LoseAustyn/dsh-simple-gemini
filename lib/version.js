/**
 * Antigravity client-version tracking.
 *
 * Cloud Code gates newer models on the Antigravity client identity, so the
 * plugin follows the live updater manifest and falls back to a conservative
 * floor when it cannot be read. No network I/O happens outside the injected
 * `fetch`.
 */

import { API, CLIENT_VERSION_TTL_MS, FALLBACK_CLIENT_VERSION } from './constants.js'

/** Strict X.Y.Z semver used for manifest and configured values. */
const SEMVER_RE = /^\d+\.\d+\.\d+$/

/**
 * Validate and normalize one version string.
 * @param {unknown} value - candidate version.
 * @returns {string | undefined} trimmed X.Y.Z version.
 */
function normalizeVersion(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return SEMVER_RE.test(trimmed) ? trimmed : undefined
}

/**
 * Compare two X.Y.Z versions numerically.
 * @param {string} left - first version.
 * @param {string} right - second version.
 * @returns {number} negative, zero, or positive like a comparator.
 */
function compareVersions(left, right) {
  const a = left.split('.').map(Number)
  const b = right.split('.').map(Number)
  for (let index = 0; index < 3; index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

/**
 * Parse the Antigravity updater manifest (`version: X.Y.Z`), also accepting a
 * JSON manifest for robustness.
 * @param {unknown} text - manifest body.
 * @returns {string | undefined} validated version.
 */
export function parseVersionManifest(text) {
  if (typeof text !== 'string') return undefined
  const match = /^version:\s*["']?(\d+\.\d+\.\d+)["']?\s*$/m.exec(text)
  if (match) return match[1]
  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object') {
      const version = normalizeVersion(parsed.version)
      if (version !== undefined) return version
    }
  } catch {
    // Not JSON; the YAML subset above is the only expected form.
  }
  return undefined
}

/**
 * Build the Antigravity User-Agent string for one version.
 * @param {unknown} version - version string.
 * @param {string} [platform] - default `process.platform`.
 * @param {string} [arch] - default `process.arch`.
 * @returns {string} `antigravity/hub/<version> <os>/<arch>`.
 */
export function antigravityUserAgent(version, platform = process.platform, arch = process.arch) {
  const resolved = normalizeVersion(version) ?? FALLBACK_CLIENT_VERSION
  return `antigravity/hub/${resolved} ${platform}/${arch}`
}

/**
 * Tracks the current Antigravity client version from the updater manifest.
 */
export class ClientVersionTracker {
  /**
   * @param {{
   *   fetch?: typeof fetch, now?: () => number, url?: string, fallback?: string,
   *   ttlMs?: number, configured?: string, timeoutMs?: number,
   * }} [options] - tracker seams and defaults.
   */
  constructor({ fetch, now = Date.now, url = API.versionManifestUrl, fallback = FALLBACK_CLIENT_VERSION, ttlMs = CLIENT_VERSION_TTL_MS, configured, timeoutMs = 5_000 } = {}) {
    this.fetch = fetch ?? globalThis.fetch
    this.now = typeof now === 'function' ? now : Date.now
    this.url = typeof url === 'string' && url !== '' ? url : API.versionManifestUrl
    this.fallback = normalizeVersion(fallback) ?? FALLBACK_CLIENT_VERSION
    this.ttlMs = Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : CLIENT_VERSION_TTL_MS
    this.configured = normalizeVersion(configured)
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 5_000
    /** @type {{ version: string, fetchedAt: number } | undefined} */
    this.cached = undefined
    /** @type {Promise<string> | undefined} */
    this.pending = undefined
    /** @type {AbortController | undefined} */
    this.controller = undefined
    this.disposed = false
  }

  /**
   * Current client version, refreshing from the manifest when stale.
   * @param {{ force?: boolean }} [options] - force bypasses the TTL cache.
   * @returns {Promise<string>} validated version.
   */
  async get({ force = false } = {}) {
    if (this.configured !== undefined) return this.configured
    if (this.disposed) return this.cached?.version ?? this.fallback
    const now = this.now()
    if (!force && this.cached !== undefined && now - this.cached.fetchedAt < this.ttlMs) {
      return this.cached.version
    }
    if (this.pending !== undefined) return this.pending
    this.pending = this.refresh().finally(() => {
      this.pending = undefined
    })
    return this.pending
  }

  /**
   * Fetch and validate the manifest, keeping the fallback floor on failure.
   * @returns {Promise<string>} version.
   */
  async refresh() {
    const controller = new AbortController()
    this.controller = controller
    let timer
    if (this.timeoutMs > 0) {
      timer = setTimeout(() => controller.abort(), this.timeoutMs)
      timer.unref?.()
    }
    try {
      if (typeof this.fetch !== 'function') throw new Error('fetch unavailable')
      const response = await this.fetch(this.url, {
        method: 'GET',
        headers: { 'User-Agent': 'electron-builder', 'Cache-Control': 'no-cache' },
        signal: controller.signal,
      })
      if (!response || !response.ok) throw new Error(`manifest returned ${response?.status ?? 'no response'}`)
      const text = await response.text()
      const parsed = parseVersionManifest(text)
      if (parsed === undefined) throw new Error('manifest had no valid version')
      const version = compareVersions(parsed, this.fallback) >= 0 ? parsed : this.fallback
      this.cached = { version, fetchedAt: this.now() }
      return version
    } catch {
      if (this.disposed) return this.cached?.version ?? this.fallback
      // Prefer a previously validated version; otherwise the fallback floor.
      return this.cached?.version ?? this.fallback
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (this.controller === controller) this.controller = undefined
    }
  }

  /**
   * Antigravity User-Agent for one version (or the current cached/fallback one).
   * @param {unknown} [version] - version override.
   * @returns {string} user agent.
   */
  userAgent(version) {
    const resolved = normalizeVersion(version) ?? this.cached?.version ?? this.configured ?? this.fallback
    return antigravityUserAgent(resolved)
  }

  /** Abort an in-flight manifest fetch and stop future refreshes. */
  dispose() {
    this.disposed = true
    try {
      this.controller?.abort()
    } catch {
      // Aborting an already-settled controller is harmless.
    }
    this.controller = undefined
  }
}
