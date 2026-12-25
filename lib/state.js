/**
 * Composes the browser-safe state document returned by `/api/gemini/state`.
 *
 * This is the only place account, quota, catalog, usage and preference facts
 * meet. It never reads tokens or client secrets; every number is a display
 * projection produced by the core modules.
 */

import { effectivePreferences } from './preferences.js'
import { DEFAULT_IMAGE_MODEL, FALLBACK_IMAGE_MODEL_IDS } from './constants.js'

/** @returns {object} empty public usage bucket. */
function emptyUsageBucket() {
  return {
    requests: 0,
    textRequests: 0,
    imageRequests: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    images: 0,
  }
}

/**
 * Normalize a quota payload into the flat client shape.
 * @param {object | null | undefined} quota - upstream quota view.
 * @returns {object | null} browser-safe quota view.
 */
export function quotaView(quota) {
  if (quota === null || quota === undefined) return null
  const groups = Array.isArray(quota.groups) ? quota.groups : []
  return {
    available: groups.length > 0,
    fetchedAt: typeof quota.fetchedAt === 'number' ? quota.fetchedAt : null,
    stale: quota.stale === true,
    error: typeof quota.error?.message === 'string' ? quota.error.message : null,
    groups: groups.map((group) => ({
      name: typeof group.name === 'string' ? group.name : '',
      description: typeof group.description === 'string' ? group.description : '',
      buckets: (Array.isArray(group.buckets) ? group.buckets : []).map((bucket) => {
        const remaining = typeof bucket.remaining === 'number' && Number.isFinite(bucket.remaining)
          ? Math.min(1, Math.max(0, bucket.remaining))
          : null
        const usedPercent = typeof bucket.usedPercent === 'number' && Number.isFinite(bucket.usedPercent)
          ? Math.min(100, Math.max(0, bucket.usedPercent))
          : remaining === null ? null : Math.round((1 - remaining) * 10_000) / 100
        return {
          id: typeof bucket.id === 'string' ? bucket.id : '',
          name: typeof bucket.name === 'string' ? bucket.name : '',
          description: typeof bucket.description === 'string' ? bucket.description : '',
          window: typeof bucket.window === 'string' ? bucket.window : '',
          remaining,
          usedPercent,
          resetAt: typeof bucket.resetAt === 'number' && Number.isFinite(bucket.resetAt) ? bucket.resetAt : null,
          disabled: bucket.disabled === true,
        }
      }),
    })),
  }
}

/**
 * Pick the effective image model from preferences, config, and the catalog.
 * @param {object} catalog - upstream catalog view.
 * @param {{ imageModel?: string, imageModelSource?: string }} effective - effective preference layers.
 * @returns {{ id: string, source: 'settings'|'config'|'catalog'|'fallback' }} selected model and its origin.
 */
export function selectImageModel(catalog, effective) {
  const offered = Array.isArray(catalog.image) ? catalog.image : []
  const offeredIds = new Set(offered.map(model => model.id))
  if (typeof effective.imageModel === 'string' && effective.imageModel !== '' && offeredIds.has(effective.imageModel)) {
    return {
      id: effective.imageModel,
      source: effective.imageModelSource === 'settings' || effective.imageModelSource === 'config'
        ? effective.imageModelSource
        : 'catalog',
    }
  }
  const preferred = offered.find(model => model.id === DEFAULT_IMAGE_MODEL) ?? offered[0]
  if (preferred !== undefined) return { id: preferred.id, source: 'catalog' }
  return {
    id: effective.imageModel || FALLBACK_IMAGE_MODEL_IDS[0] || DEFAULT_IMAGE_MODEL,
    source: effective.imageModel ? (effective.imageModelSource === 'settings' || effective.imageModelSource === 'config' ? effective.imageModelSource : 'fallback') : 'fallback',
  }
}

/**
 * @param {object} catalog - upstream catalog view.
 * @returns {object} browser-safe model view.
 */
function modelsView(catalog) {
  return {
    chat: (Array.isArray(catalog.chat) ? catalog.chat : []).map((model) => ({
      id: model.id,
      name: model.name,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      ...(Array.isArray(model.efforts) && model.efforts.length > 0
        ? { efforts: [...model.efforts], defaultEffort: model.defaultEffort }
        : {}),
      ...(typeof model.description === 'string' && model.description !== '' ? { description: model.description } : {}),
    })),
    image: (Array.isArray(catalog.image) ? catalog.image : []).map(model => ({ id: model.id, name: model.name })),
    fetchedAt: typeof catalog.fetchedAt === 'number' ? catalog.fetchedAt : null,
    source: catalog.source,
  }
}

/**
 * @param {object} usage - `UsageStore.snapshot()` value.
 * @returns {object} normalized usage view with every field present.
 */
function usageView(usage) {
  const bucket = value => ({ ...emptyUsageBucket(), ...(value ?? {}) })
  return {
    today: bucket(usage?.today),
    last7Days: bucket(usage?.last7Days),
    last30Days: bucket(usage?.last30Days),
    total: bucket(usage?.total),
    series: Array.isArray(usage?.series) ? usage.series : [],
  }
}

/**
 * Build the complete state document.
 * @param {{
 *   auth: object, upstream: object, usage: object, preferencesStore: object,
 *   config: { proxy?: string, imageModel?: string }, env?: NodeJS.ProcessEnv,
 *   version: string, forceQuota?: boolean, forceCatalog?: boolean, signal?: AbortSignal,
 * }} input - plugin services and options.
 * @returns {Promise<object>} browser-safe state.
 */
export async function buildState({
  auth, upstream, usage, preferencesStore, config = {}, env = process.env,
  version, forceQuota = false, forceCatalog = false, signal,
}) {
  const authState = auth.safeState()
  const warnings = []
  let catalog
  try {
    catalog = await upstream.getCatalog({ force: forceCatalog, signal })
  } catch (error) {
    if (signal?.aborted) throw error
    catalog = {
      chat: [], image: [], fetchedAt: undefined, source: 'fallback', stale: true,
      error: { code: 'catalog_failed', message: error instanceof Error ? error.message : String(error) },
    }
  }
  if (catalog.error?.message) warnings.push(`Model catalog: ${catalog.error.message}`)

  const effective = effectivePreferences({ stored: preferencesStore.get(), config, env })
  const selectedImage = selectImageModel(catalog, effective)
  const models = {
    ...modelsView(catalog),
    imageModel: selectedImage.id,
    imageModelSource: selectedImage.source,
  }

  let quota = null
  if (authState.loggedIn === true) {
    try {
      const result = await upstream.getQuota({ force: forceQuota, signal })
      quota = quotaView(result)
    } catch (error) {
      if (signal?.aborted) throw error
      quota = {
        available: false,
        fetchedAt: null,
        stale: true,
        error: error instanceof Error ? error.message : 'Gemini quota lookup failed',
        groups: [],
      }
    }
  }

  let usageSnapshot
  try {
    usageSnapshot = usage?.snapshot?.()
  } catch {
    usageSnapshot = undefined
  }

  return {
    version,
    loggedIn: authState.loggedIn === true,
    account: authState.account ?? null,
    login: {
      pending: authState.login?.pending === true,
      authorizeUrl: authState.login?.authorizeUrl ?? null,
      manualOnly: authState.login?.manualOnly === true,
      callbackPort: typeof authState.login?.callbackPort === 'number' ? authState.login.callbackPort : 51121,
      startedAt: typeof authState.login?.startedAt === 'number' ? authState.login.startedAt : null,
      expiresAt: typeof authState.login?.expiresAt === 'number' ? authState.login.expiresAt : null,
      error: authState.login?.error ?? null,
    },
    quota,
    usage: usageView(usageSnapshot),
    models,
    preferences: {
      proxy: effective.proxySource === 'env' ? '' : effective.proxy,
      proxySource: effective.proxySource,
      envProxySet: effective.envProxy !== '',
      imageModel: selectedImage.id,
      imageModelSource: selectedImage.source,
    },
    warnings,
  }
}
