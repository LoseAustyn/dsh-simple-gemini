/**
 * dsh-plugin-gemini: Simple Gemini — Google Gemini subscription provider for DeepSeek Harness.
 *
 * One Host row registers:
 *  - a native `gemini` LLM adapter (text, reasoning, tools, vision input);
 *  - the `image_generate` tool when DSH's tools service is mounted;
 *  - exact authenticated `/api/gemini/*` routes for the Settings page, quota
 *    pill and image view.
 *
 * OAuth credentials and usage aggregates live under
 * `$DSH_HOME/plugins/gemini/`. See docs/ARCHITECTURE.md for the full contract.
 */

import { createRequire } from 'node:module'
import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import {
  API, CLIENT_VERSION_TTL_MS, DATA_SEGMENTS, FALLBACK_CLIENT_VERSION,
  LOGIN_TIMEOUT_MS, OAUTH, PACKAGE_NAME, POST_LOGIN_WARM_TIMEOUT_MS, PROVIDER_ID,
} from './lib/constants.js'
import { AuthStore } from './lib/auth-store.js'
import { GoogleAuthManager } from './lib/google-auth.js'
import { ClientVersionTracker } from './lib/version.js'
import { GeminiUpstream } from './lib/upstream.js'
import { createGoogleFetch, normalizeProxyUrl } from './lib/http.js'
import { UsageStore } from './lib/usage.js'
import { PreferencesStore, effectivePreferences, proxyHasCredentials } from './lib/preferences.js'
import { GeminiAdapter } from './lib/adapter.js'
import { createImageGenerateTool } from './lib/image-tool.js'
import { createGeminiRoutes } from './lib/routes.js'
import { selectImageModel } from './lib/state.js'

const require = createRequire(import.meta.url)
const VERSION = require('./package.json').version

export const name = PACKAGE_NAME
export const inject = ['llm']

/** Plugin config schema; validated by the Loader and shown by Settings. */
export const Config = z.object({
  /** Optional outbound proxy URL; UI preference overrides this, then env proxies. */
  proxy: z.string().default(''),
  /** Optional image model id; empty follows the catalog default. */
  imageModel: z.string().default(''),
  /** Register the image_generate tool (default true). */
  imageGenerate: z.boolean().default(true),
  /** Optional Antigravity client-version override; empty tracks the live manifest. */
  clientVersion: z.string().default(''),
})

/**
 * @param {unknown} raw - source config after schema defaults.
 * @returns {{ proxy: string, imageModel: string, imageGenerate: boolean, clientVersion: string }} normalized config.
 */
function resolveConfig(raw) {
  const value = typeof raw === 'object' && raw !== null ? raw : {}
  return {
    proxy: typeof value.proxy === 'string' ? value.proxy.trim() : '',
    imageModel: typeof value.imageModel === 'string' ? value.imageModel.trim() : '',
    imageGenerate: value.imageGenerate !== false,
    clientVersion: typeof value.clientVersion === 'string' ? value.clientVersion.trim() : '',
  }
}

/**
 * @param {{ proxySource: string, proxy: string, envProxy: string }} effective - effective layers.
 * @returns {string} stable key for detecting proxy changes.
 */
function proxyKey(effective) {
  return `${effective.proxySource}:${effective.proxy}|env:${effective.envProxy}`
}

/**
 * @param {object} ctx - host context.
 * @param {unknown} rawConfig - plugin configuration.
 * @returns {Promise<void>} resolves once services and registrations are ready.
 */
export async function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  if (config.proxy !== '') {
    try {
      normalizeProxyUrl(config.proxy)
    } catch {
      throw new Error('dsh-plugin-gemini: config.proxy must be an http:// or https:// URL without a path, query, or fragment')
    }
    if (proxyHasCredentials(config.proxy)) {
      throw new Error('dsh-plugin-gemini: config.proxy must not include a username or password; use HTTPS_PROXY/HTTP_PROXY for an authenticated proxy')
    }
  }

  const dataDir = dshHomePath(...DATA_SEGMENTS)
  const preferencesStore = new PreferencesStore({ filePath: join(dataDir, 'preferences.json') })
  await preferencesStore.load()

  const env = process.env
  const effective = () => effectivePreferences({ stored: preferencesStore.get(), config, env })
  const proxyForFetch = (value) => value.proxySource === 'settings' || value.proxySource === 'config' ? value.proxy : undefined

  let currentProxyKey = proxyKey(effective())
  let googleFetch = createGoogleFetch({ proxy: proxyForFetch(effective()), fetchImpl: globalThis.fetch })
  const fetchFn = (input, init) => googleFetch.fetch(input, init)

  const version = new ClientVersionTracker({
    fetch: fetchFn,
    url: API.versionManifestUrl,
    fallback: FALLBACK_CLIENT_VERSION,
    ttlMs: CLIENT_VERSION_TTL_MS,
    configured: config.clientVersion === '' ? undefined : config.clientVersion,
  })

  const auth = new GoogleAuthManager({
    store: new AuthStore(join(dataDir, 'auth.json')),
    fetch: fetchFn,
    version,
    env,
    callbackPort: OAUTH.callbackPort,
    redirectUri: OAUTH.redirectUri,
    callbackPath: OAUTH.callbackPath,
    loginTimeoutMs: LOGIN_TIMEOUT_MS,
  })
  await auth.init()

  const upstream = new GeminiUpstream({
    auth,
    fetch: fetchFn,
    version,
    cachePath: join(dataDir, 'cache.json'),
  })
  await upstream.init()

  const usage = new UsageStore({
    filePath: join(dataDir, 'usage.json'),
    onWarn: (message) => console.warn(`[dsh-plugin-gemini] ${message}`),
  })
  await usage.init()

  const imagesDir = join(dataDir, 'images')
  const adapter = new GeminiAdapter({
    upstream,
    auth,
    usage,
    resolveAttachments: () => ctx.get('attachments'),
  })

  let adapterHandle
  ctx.effect(() => {
    adapterHandle = ctx.llm.registerAdapter([PROVIDER_ID], adapter)
    return () => {
      const handle = adapterHandle
      adapterHandle = undefined
      handle?.()
    }
  }, 'dsh-plugin-gemini: gemini adapter')

  const announceModels = () => {
    try {
      adapterHandle?.replace([PROVIDER_ID])
    } catch {
      // The route was disposed with the plugin; nothing to announce.
    }
    try {
      ctx.emit?.('llm/models-updated', PROVIDER_ID)
    } catch {
      // Older hosts may not expose the registry event; the replace above still announces.
    }
  }

  let warmAfterLoginPromise = null
  const warmAfterLogin = () => {
    if (warmAfterLoginPromise !== null) return warmAfterLoginPromise
    warmAfterLoginPromise = (async () => {
      try {
        await upstream.refreshAfterLogin({ signal: AbortSignal.timeout(POST_LOGIN_WARM_TIMEOUT_MS) })
      } catch (error) {
        console.warn('[dsh-plugin-gemini] post-login catalog/quota refresh failed:', error instanceof Error ? error.name : 'error')
      }
      announceModels()
    })().finally(() => {
      warmAfterLoginPromise = null
    })
    return warmAfterLoginPromise
  }

  const offAuth = auth.onChange((event) => {
    if (event?.reason === 'login') {
      void warmAfterLogin()
      return
    }
    // A signed-out or revoked session must not leave another account's cached
    // catalog or quota visible to the next account's state reads.
    if (event?.reason === 'logout' || event?.reason === 'reauth') upstream.clearCache()
    announceModels()
  })
  ctx.effect(() => offAuth, 'dsh-plugin-gemini: auth change listener')

  const applyPreferences = async () => {
    const nextEffective = effective()
    const nextKey = proxyKey(nextEffective)
    if (nextKey === currentProxyKey) return
    let nextFetch
    try {
      nextFetch = createGoogleFetch({ proxy: proxyForFetch(nextEffective), fetchImpl: globalThis.fetch })
    } catch (error) {
      throw new Error(`dsh-plugin-gemini: could not apply proxy setting: ${error instanceof Error ? error.message : 'invalid proxy'}`)
    }
    const previous = googleFetch
    googleFetch = nextFetch
    currentProxyKey = nextKey
    try {
      await previous.dispose?.()
    } catch {
      // The old dispatcher may have no open connections.
    }
  }

  const getImageModel = async () => {
    const catalog = await upstream.getCatalog({})
    return selectImageModel(catalog, effective()).id
  }

  ctx.inject(['tools'], (toolsCtx) => {
    if (!config.imageGenerate) return
    const tool = createImageGenerateTool({
      auth,
      upstream,
      usage,
      imagesDir,
      getImageModel,
      resolveAttachments: () => ctx.get('attachments'),
    })
    toolsCtx.effect(() => toolsCtx.tools.register(tool), 'dsh-plugin-gemini: image_generate tool')
  })

  ctx.inject(['connection'], (connectionCtx) => {
    const routes = createGeminiRoutes({
      auth,
      upstream,
      usage,
      preferencesStore,
      config,
      env,
      version: VERSION,
      warmAfterLogin,
      onModelsChanged: announceModels,
      applyPreferences,
    })
    for (const route of routes) {
      connectionCtx.effect(
        () => connectionCtx.connection.fetch.register(route),
        `dsh-plugin-gemini: ${route.path}`,
      )
    }
  })

  ctx.effect(() => () => {
    auth.dispose()
    version.dispose?.()
    upstream.dispose?.()
    const current = googleFetch
    void Promise.resolve(current.dispose?.()).catch(() => {})
    void usage.dispose()
  }, 'dsh-plugin-gemini: resources')
}
