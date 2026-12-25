/**
 * UI-managed preferences (`$DSH_HOME/plugins/gemini/preferences.json`).
 *
 * Only optional overrides live here. Plugin YAML config and environment
 * variables remain the fallback layers; see `effectivePreferences()`.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { normalizeProxyUrl } from './http.js'

/** @typedef {{ proxy?: string, imageModel?: string }} Preferences */

/**
 * Whether a proxy URL embeds a username or password. User-facing proxy
 * configuration rejects these so credentials never enter state payloads or
 * the DOM; an authenticated proxy can be supplied through the environment,
 * whose URL is never echoed to the browser.
 * @param {unknown} raw - proxy URL candidate.
 * @returns {boolean} true when userinfo is present.
 */
export function proxyHasCredentials(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return false
  try {
    const url = new URL(raw.trim())
    return url.username !== '' || url.password !== ''
  } catch {
    return false
  }
}

/**
 * @param {unknown} value - candidate persisted preferences.
 * @returns {Preferences} validated preferences with unknown keys dropped.
 */
function parsePreferences(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {}
  const out = {}
  if (typeof value.proxy === 'string' && value.proxy.trim() !== '' && !proxyHasCredentials(value.proxy)) {
    try {
      const normalized = normalizeProxyUrl(value.proxy)
      if (normalized !== undefined) out.proxy = normalized
    } catch {
      // A corrupt stored proxy is ignored rather than failing activation.
    }
  }
  if (typeof value.imageModel === 'string' && value.imageModel.trim() !== '') out.imageModel = value.imageModel.trim()
  return out
}

export class PreferencesStore {
  /** @param {{ filePath: string }} options - store configuration. */
  constructor({ filePath }) {
    this.filePath = filePath
    /** @type {Preferences} */
    this.value = {}
    this.loaded = false
  }

  /** Load the persisted overrides; missing or malformed files stay empty. */
  async load() {
    try {
      const raw = await readFile(this.filePath, 'utf8')
      this.value = parsePreferences(JSON.parse(raw))
    } catch {
      this.value = {}
    }
    this.loaded = true
    return this.get()
  }

  /** @returns {Preferences} detached current overrides. */
  get() {
    return { ...this.value }
  }

  /**
   * Replace the overrides. An empty string clears that key.
   * @param {Preferences} next - complete override set.
   * @returns {Promise<Preferences>} saved overrides.
   */
  async set(next) {
    this.value = parsePreferences(next)
    await mkdir(dirname(this.filePath), { recursive: true })
    const temp = `${this.filePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
    await writeFile(temp, JSON.stringify(this.value, null, 2), { encoding: 'utf8', mode: 0o600 })
    await rename(temp, this.filePath)
    return this.get()
  }
}

/**
 * Effective values for display and routing. Precedence: UI preference, plugin
 * config, environment proxy, fallback.
 * @param {{ stored?: Preferences, config?: { proxy?: string, imageModel?: string }, env?: NodeJS.ProcessEnv }} input - layers.
 * @returns {{ proxy: string, proxySource: 'settings'|'config'|'env'|'none', envProxy: string, imageModel: string, imageModelSource: 'settings'|'config'|'catalog'|'fallback' }} resolved layers.
 */
export function effectivePreferences({ stored = {}, config = {}, env = process.env } = {}) {
  const envProxy = firstProxyEnv(env)
  let proxy = ''
  let proxySource = 'none'
  if (typeof stored.proxy === 'string' && stored.proxy.trim() !== '' && !proxyHasCredentials(stored.proxy)) {
    proxy = stored.proxy.trim()
    proxySource = 'settings'
  } else if (typeof config.proxy === 'string' && config.proxy.trim() !== '' && !proxyHasCredentials(config.proxy)) {
    proxy = config.proxy.trim()
    proxySource = 'config'
  } else if (envProxy !== '') {
    proxy = envProxy
    proxySource = 'env'
  }
  let imageModel = ''
  let imageModelSource = 'fallback'
  if (typeof stored.imageModel === 'string' && stored.imageModel.trim() !== '') {
    imageModel = stored.imageModel.trim()
    imageModelSource = 'settings'
  } else if (typeof config.imageModel === 'string' && config.imageModel.trim() !== '') {
    imageModel = config.imageModel.trim()
    imageModelSource = 'config'
  }
  return { proxy, proxySource, envProxy, imageModel, imageModelSource }
}

/**
 * First non-empty standard proxy environment variable.
 * @param {NodeJS.ProcessEnv} env - environment map.
 * @returns {string} proxy URL, or empty string.
 */
export function firstProxyEnv(env = process.env) {
  for (const name of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
    const value = env[name]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return ''
}
