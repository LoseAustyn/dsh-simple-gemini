/**
 * Authenticated browser routes for the Gemini plugin.
 *
 * Every route is an exact `/api/gemini/*` Fetch route registered through
 * `ctx.connection.fetch.register`. DSH performs Host/Origin, cookie and
 * owner-Peer admission before these handlers run; handlers never see tokens
 * and never return them. All bodies are JSON and `cache-control: no-store`.
 */

import { AuthError, UpstreamError, toLlmFailure } from './errors.js'
import { normalizeProxyUrl } from './http.js'
import { proxyHasCredentials } from './preferences.js'
import { buildState } from './state.js'

/** Exact routes consumed by client.js. */
export const ROUTES = Object.freeze({
  state: '/api/gemini/state',
  loginStart: '/api/gemini/login/start',
  loginComplete: '/api/gemini/login/complete',
  loginCancel: '/api/gemini/login/cancel',
  logout: '/api/gemini/logout',
  quotaRefresh: '/api/gemini/quota/refresh',
  modelsRefresh: '/api/gemini/models/refresh',
  preferences: '/api/gemini/preferences',
})

class RouteError extends Error {
  /**
   * @param {number} status - HTTP status.
   * @param {string} code - stable error code.
   * @param {string} message - user-facing message.
   */
  constructor(status, code, message) {
    super(message)
    this.name = 'RouteError'
    this.status = status
    this.code = code
  }
}

/**
 * @param {unknown} value - candidate JSON object.
 * @returns {Record<string, unknown>} plain record.
 */
function record(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RouteError(400, 'invalid_body', 'Request body must be a JSON object')
  }
  return /** @type {Record<string, unknown>} */ (value)
}

/**
 * Read an optional JSON body; an empty body is `{}`.
 * @param {Request} request - incoming request.
 * @returns {Promise<Record<string, unknown>>} parsed object.
 */
async function readBody(request) {
  let text
  try {
    text = await request.text()
  } catch {
    throw new RouteError(400, 'invalid_body', 'Request body could not be read')
  }
  if (text.trim() === '') return {}
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new RouteError(400, 'invalid_json', 'Request body is not valid JSON')
  }
  return record(parsed)
}

/**
 * @param {unknown} status - proposed status.
 * @returns {number} safe HTTP status.
 */
function httpStatus(status) {
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500
}

/**
 * Convert an error into the client's failure envelope.
 * @param {unknown} error - thrown failure.
 * @returns {Response} JSON response.
 */
function failureResponse(error) {
  let status = 502
  let code = 'internal'
  let message = 'Gemini request failed'
  let headers = {}
  if (error instanceof RouteError) {
    status = error.status
    code = error.code
    message = error.message
  } else if (error instanceof AuthError) {
    code = error.code
    switch (error.code) {
      case 'not_logged_in':
      case 'reauth_required':
        status = 401
        break
      case 'refresh_failed':
        status = 502
        break
      case 'port_busy':
        status = 409
        break
      case 'disposed':
        status = 503
        break
      default:
        status = 400
    }
    message = error.message
  } else if (error instanceof UpstreamError) {
    let mapped
    try {
      mapped = toLlmFailure(error)
    } catch {
      mapped = undefined
    }
    code = mapped?.code || error.code || error.kind || 'upstream'
    message = mapped?.message || error.message
    if (error.kind === 'auth' || error.kind === 'reauth') status = 401
    else if (error.kind === 'rate' || error.kind === 'quota') status = httpStatus(error.status === 429 ? 429 : 502)
    else if (error.kind === 'validation') status = 403
    else if (error.kind === 'model') status = 404
    else if (error.kind === 'invalid') status = httpStatus(error.status ?? 400)
    else if (error.kind === 'aborted') status = 499
    else status = httpStatus(error.status && error.status >= 500 ? error.status : 502)
    if (typeof error.retryAfterMs === 'number' && error.retryAfterMs > 0) {
      headers = { 'retry-after': String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))) }
    }
  } else if (error && typeof error === 'object' && error.name === 'AbortError') {
    status = 499
    code = 'aborted'
    message = 'Request cancelled'
  } else {
    console.warn('[dsh-plugin-gemini] route failed:', error instanceof Error ? error.name : typeof error)
  }
  return Response.json({ ok: false, error: { code, message } }, {
    status,
    headers: { 'cache-control': 'no-store', ...headers },
  })
}

/**
 * @param {object} value - success envelope.
 * @returns {Response} JSON response.
 */
function success(value) {
  return Response.json(value, { headers: { 'cache-control': 'no-store' } })
}

/**
 * Validate one proxy input.
 * @param {unknown} value - configured value.
 * @returns {string} normalized proxy URL, or empty string.
 */
function checkProxy(value) {
  if (typeof value !== 'string') {
    throw new RouteError(400, 'invalid_proxy', 'Proxy must be a string')
  }
  const trimmed = value.trim()
  if (trimmed === '') return ''
  let normalized
  try {
    normalized = normalizeProxyUrl(trimmed)
  } catch {
    throw new RouteError(400, 'invalid_proxy', 'Proxy must be an http:// or https:// URL without a path, query, or fragment')
  }
  if (proxyHasCredentials(normalized)) {
    throw new RouteError(400, 'invalid_proxy', 'Proxy URLs must not include a username or password; use the HTTPS_PROXY/HTTP_PROXY environment variables for an authenticated proxy')
  }
  return normalized ?? ''
}

/**
 * Build the exact Fetch routes.
 * @param {{
 *   auth: object, upstream: object, usage: object, preferencesStore: object,
 *   config: { proxy?: string, imageModel?: string }, env?: NodeJS.ProcessEnv,
 *   version: string,
 *   warmAfterLogin?: () => Promise<void>,
 *   onModelsChanged?: () => void,
 *   applyPreferences?: () => Promise<void> | void,
 * }} deps - plugin services.
 * @returns {Array<{ path: string, methods: string[], requestBody: 'buffered', fetch: (request: Request) => Promise<Response> }>} routes.
 */
export function createGeminiRoutes(deps) {
  const state = async (options = {}) => buildState({
    auth: deps.auth,
    upstream: deps.upstream,
    usage: deps.usage,
    preferencesStore: deps.preferencesStore,
    config: deps.config ?? {},
    env: deps.env ?? process.env,
    version: deps.version,
    ...options,
  })

  const wrap = handler => async (request) => {
    try {
      return await handler(request)
    } catch (error) {
      return failureResponse(error)
    }
  }

  return [
    {
      path: ROUTES.state,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: wrap(async (request) => success({ ok: true, state: await state({ signal: request.signal }) })),
    },
    {
      path: ROUTES.loginStart,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: wrap(async (request) => {
        if (deps.auth.isLoggedIn()) {
          throw new RouteError(409, 'already_logged_in', 'Gemini is already signed in; sign out before adding another account')
        }
        const body = await readBody(request)
        const lang = body.lang === 'en' ? 'en' : 'zh'
        const result = await deps.auth.startLogin({ lang })
        return success({
          ok: true,
          authorizeUrl: result.authorizeUrl,
          manualOnly: result.manualOnly === true,
          callbackPort: result.callbackPort,
          redirectUri: result.redirectUri,
          expiresAt: result.expiresAt,
          ...(result.manualOnly === true
            ? { warning: `Automatic local callback is unavailable (port ${result.callbackPort} may be busy or blocked); finish sign-in and paste the full callback URL below.` }
            : {}),
        })
      }),
    },
    {
      path: ROUTES.loginComplete,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: wrap(async (request) => {
        const body = await readBody(request)
        if (typeof body.callback !== 'string' || body.callback.trim() === '') {
          throw new RouteError(400, 'invalid_callback', 'Paste the complete callback URL from the browser address bar')
        }
        await deps.auth.completeCallback(body.callback.trim())
        await deps.warmAfterLogin?.()
        return success({ ok: true, state: await state({}) })
      }),
    },
    {
      path: ROUTES.loginCancel,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: wrap(async () => {
        deps.auth.cancelLogin()
        return success({ ok: true, state: await state({}) })
      }),
    },
    {
      path: ROUTES.logout,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: wrap(async () => {
        const result = await deps.auth.logout({ revoke: true })
        return success({
          ok: true,
          ...(typeof result?.warning === 'string' && result.warning !== '' ? { warning: result.warning } : {}),
        })
      }),
    },
    {
      path: ROUTES.quotaRefresh,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: wrap(async (request) => {
        if (!deps.auth.isLoggedIn()) {
          throw new RouteError(401, 'not_logged_in', 'Sign in with Google in Settings → Gemini first')
        }
        const quota = await deps.upstream.getQuota({ force: true, signal: request.signal })
        if (quota?.error) {
          throw new RouteError(502, quota.error.code ?? 'quota_refresh_failed', quota.error.message ?? 'Gemini quota refresh failed')
        }
        if (!quota || !Array.isArray(quota.groups) || quota.groups.length === 0) {
          throw new RouteError(502, 'quota_unavailable', 'Google returned no readable quota data for this account')
        }
        const next = await state({})
        return success({ ok: true, quota: next.quota, state: next })
      }),
    },
    {
      path: ROUTES.modelsRefresh,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: wrap(async (request) => {
        const catalog = await deps.upstream.getCatalog({ force: true, signal: request.signal })
        if (catalog.error) {
          throw new RouteError(502, catalog.error.code ?? 'catalog_refresh_failed', catalog.error.message ?? 'Gemini model catalog refresh failed')
        }
        deps.onModelsChanged?.()
        const next = await state({})
        return success({ ok: true, models: next.models, state: next })
      }),
    },
    {
      path: ROUTES.preferences,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: wrap(async (request) => {
        const body = await readBody(request)
        const hasProxy = Object.hasOwn(body, 'proxy')
        const hasImageModel = Object.hasOwn(body, 'imageModel')
        if (!hasProxy && !hasImageModel) {
          throw new RouteError(400, 'no_fields', 'Provide proxy and/or imageModel')
        }
        const stored = deps.preferencesStore.get()
        const next = { ...stored }
        if (hasProxy) next.proxy = checkProxy(body.proxy)
        if (hasImageModel) {
          if (typeof body.imageModel !== 'string') {
            throw new RouteError(400, 'invalid_image_model', 'imageModel must be a string')
          }
          const wanted = body.imageModel.trim()
          if (wanted === '') {
            next.imageModel = ''
          } else {
            const catalog = await deps.upstream.getCatalog({ force: false, signal: request.signal })
            const offered = new Set((catalog.image ?? []).map(model => model.id))
            if (!offered.has(wanted)) {
              throw new RouteError(400, 'unknown_image_model', `Unknown image model "${wanted}". Available: ${[...offered].join(', ') || 'none'}`)
            }
            next.imageModel = wanted
          }
        }
        await deps.preferencesStore.set(next)
        await deps.applyPreferences?.()
        const current = await state({})
        return success({ ok: true, preferences: current.preferences, state: current })
      }),
    },
  ]
}
