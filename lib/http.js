/**
 * Proxy-aware Google fetch wrapper and Antigravity request headers.
 *
 * Every Google request the plugin makes goes through `createGoogleFetch`, so
 * an explicit proxy setting or the standard `HTTPS_PROXY`/`HTTP_PROXY`/
 * `ALL_PROXY` environment variables apply uniformly. No other core module
 * calls the global `fetch` directly.
 */

import { FALLBACK_CLIENT_VERSION } from './constants.js'
import { antigravityUserAgent } from './version.js'

/** Strict X.Y.Z client version used in headers. */
const SEMVER_RE = /^\d+\.\d+\.\d+$/

/** Header sent to mimic the Google Node.js client surface. */
const GOOG_API_CLIENT = 'gl-node/18.18.2 fire/0.8.6 grpc/1.10.x'

/**
 * Normalize and validate a proxy URL.
 *
 * Accepts only `http:`/`https:` URLs with an origin and no path (other than
 * `/`), query, or fragment. Proxy credentials are allowed because HTTP proxies
 * commonly require them, but they are never echoed in validation errors.
 * @param {unknown} raw - configured proxy value.
 * @returns {string | undefined} normalized proxy URL, or undefined when disabled.
 */
export function normalizeProxyUrl(raw) {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'string') throw new Error('Gemini proxy must be a string')
  const value = raw.trim()
  if (value === '') return undefined
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    throw new Error('Gemini proxy must be a valid http:// or https:// URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Gemini proxy must use the http:// or https:// scheme')
  }
  if (parsed.hostname === '') {
    throw new Error('Gemini proxy must be a valid http:// or https:// URL')
  }
  if ((parsed.pathname !== '' && parsed.pathname !== '/') || parsed.search !== '' || parsed.hash !== '') {
    throw new Error('Gemini proxy must not include a path, query, or fragment')
  }
  const href = parsed.href
  return href.endsWith('/') ? href.slice(0, -1) : href
}

/**
 * @param {NodeJS.ProcessEnv} env - environment map.
 * @param {string[]} names - candidate names.
 * @returns {string | undefined} first non-empty value.
 */
function firstEnvValue(env, names) {
  if (!env || typeof env !== 'object') return undefined
  for (const name of names) {
    const value = env[name]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

/**
 * @param {unknown} raw - proxy value from the environment.
 * @returns {string | undefined} valid proxy URL; invalid environment values are ignored.
 */
function safeProxy(raw) {
  try {
    return normalizeProxyUrl(raw)
  } catch {
    return undefined
  }
}

/**
 * Resolve effective proxy URLs from environment variables.
 * @param {NodeJS.ProcessEnv} env - environment map.
 * @returns {{ httpProxy?: string, httpsProxy?: string, noProxy?: string, any: boolean }} options for `EnvHttpProxyAgent`.
 */
function envProxyOptions(env) {
  const httpsRaw = firstEnvValue(env, ['HTTPS_PROXY', 'https_proxy'])
  const httpRaw = firstEnvValue(env, ['HTTP_PROXY', 'http_proxy'])
  const allRaw = firstEnvValue(env, ['ALL_PROXY', 'all_proxy'])
  const https = safeProxy(httpsRaw) ?? safeProxy(allRaw) ?? safeProxy(httpRaw)
  const http = safeProxy(httpRaw) ?? safeProxy(allRaw) ?? safeProxy(https)
  const noProxy = firstEnvValue(env, ['NO_PROXY', 'no_proxy'])
  return {
    ...(http !== undefined ? { httpProxy: http } : { httpProxy: '' }),
    ...(https !== undefined ? { httpsProxy: https } : { httpsProxy: '' }),
    ...(noProxy !== undefined ? { noProxy } : {}),
    any: https !== undefined || http !== undefined,
  }
}

/**
 * Default lazy dispatcher factories; dynamic imports keep pure helpers usable
 * without constructing undici agents.
 * @param {string} proxyUrl - validated proxy URL.
 * @returns {Promise<object>} undici `ProxyAgent`.
 */
async function defaultCreateDispatcher(proxyUrl) {
  const { ProxyAgent } = await import('undici')
  return new ProxyAgent(proxyUrl)
}

/**
 * @param {{ httpProxy?: string, httpsProxy?: string, noProxy?: string }} options - env proxy options.
 * @returns {Promise<object>} undici `EnvHttpProxyAgent`.
 */
async function defaultCreateEnvDispatcher(options) {
  const { EnvHttpProxyAgent } = await import('undici')
  return new EnvHttpProxyAgent(options)
}

/**
 * Create the plugin's proxy-aware fetch wrapper.
 *
 * Precedence: explicit `proxy`, then `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`
 * via undici's `EnvHttpProxyAgent`, then the supplied/global fetch untouched.
 * @param {{
 *   proxy?: string, fetchImpl?: typeof fetch,
 *   createDispatcher?: (proxyUrl: string) => object | Promise<object>,
 *   createEnvDispatcher?: (options: object) => object | Promise<object>,
 *   env?: NodeJS.ProcessEnv,
 * }} [options] - proxy and transport seams.
 * @returns {{ fetch: typeof fetch, dispose: () => Promise<void>, proxySource: 'config' | 'env' | 'none' }} wrapper.
 */
export function createGoogleFetch({ proxy, fetchImpl, createDispatcher, createEnvDispatcher, env = process.env } = {}) {
  const baseFetch = fetchImpl ?? globalThis.fetch
  const configProxy = normalizeProxyUrl(proxy)
  const envOptions = configProxy === undefined ? envProxyOptions(env) : { any: false }
  const proxySource = configProxy !== undefined ? 'config' : envOptions.any ? 'env' : 'none'

  if (proxySource === 'none') {
    return {
      fetch: (input, init) => baseFetch(input, init),
      dispose: async () => {},
      proxySource: 'none',
    }
  }

  if (typeof baseFetch !== 'function') {
    throw new Error('Gemini fetch is unavailable')
  }

  let dispatcherPromise
  const getDispatcher = async () => {
    if (dispatcherPromise === undefined) {
      dispatcherPromise = Promise.resolve()
        .then(() => (proxySource === 'config'
          ? (createDispatcher ?? defaultCreateDispatcher)(configProxy)
          : (createEnvDispatcher ?? defaultCreateEnvDispatcher)({
              ...(envOptions.httpProxy !== undefined ? { httpProxy: envOptions.httpProxy } : {}),
              ...(envOptions.httpsProxy !== undefined ? { httpsProxy: envOptions.httpsProxy } : {}),
              ...(envOptions.noProxy !== undefined ? { noProxy: envOptions.noProxy } : {}),
            })))
        .catch(() => {
          dispatcherPromise = undefined
          throw new Error('Gemini proxy could not be initialized. Check the proxy URL in Settings → Gemini.')
        })
    }
    return dispatcherPromise
  }

  const googleFetch = async (input, init) => {
    if (init && init.dispatcher !== undefined) return baseFetch(input, init)
    const dispatcher = await getDispatcher()
    return baseFetch(input, { ...init, dispatcher })
  }

  return {
    fetch: googleFetch,
    proxySource,
    async dispose() {
      const pending = dispatcherPromise
      dispatcherPromise = undefined
      if (pending === undefined) return
      try {
        const dispatcher = await pending
        if (dispatcher && typeof dispatcher.close === 'function') await dispatcher.close()
        else if (dispatcher && typeof dispatcher.destroy === 'function') await dispatcher.destroy()
      } catch {
        // A dispatcher that failed to initialize owns no connections to close.
      }
    },
  }
}

/**
 * Build the Antigravity request headers for auth and generation endpoints.
 *
 * The Antigravity surface requires its own User-Agent (`antigravity/hub/...`)
 * so DSH attribution cannot share that header; this matches DSH's Claude CLI
 * precedent. `long` appends the node client suffix used on `onboardUser`.
 * @param {unknown} version - validated client version string.
 * @param {{ token?: string, accept?: string, sessionId?: string, long?: boolean }} [options] - optional headers.
 * @returns {Record<string, string>} request headers.
 */
export function antigravityHeaders(version, { token, accept, sessionId, long = false } = {}) {
  const raw = typeof version === 'string' ? version.trim() : ''
  const resolved = SEMVER_RE.test(raw) ? raw : FALLBACK_CLIENT_VERSION
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': long ? `${antigravityUserAgent(resolved)} google-api-nodejs-client/10.3.0` : antigravityUserAgent(resolved),
    'X-Client-Name': 'antigravity',
    'X-Client-Version': resolved,
    'x-goog-api-client': GOOG_API_CLIENT,
  }
  if (typeof token === 'string' && token !== '') headers.Authorization = `Bearer ${token}`
  if (typeof accept === 'string' && accept !== '') headers.Accept = accept
  if (typeof sessionId === 'string' && sessionId !== '') headers['X-Machine-Session-Id'] = sessionId
  return headers
}
