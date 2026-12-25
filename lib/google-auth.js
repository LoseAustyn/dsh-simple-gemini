/**
 * Google OAuth (authorization code + PKCE S256) and Cloud Code registration.
 *
 * The flow uses the fixed loopback callback `http://localhost:51121/oauth-callback`
 * and binds `127.0.0.1:51121`; when that port cannot be bound the flow still
 * starts and the user pastes the full callback URL into the settings page.
 * Refresh tokens are refreshed single-flight, 120 seconds before expiry, and
 * rotated refresh tokens are persisted. Nothing here ever returns tokens to
 * the browser: `safeState()` is the only external view.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'

import {
  API, FALLBACK_CLIENT_VERSION, LOGIN_TIMEOUT_MS, OAUTH, TOKEN_PREEMPT_MS,
} from './constants.js'
import { isValidSession } from './auth-store.js'
import { AuthError, parseGoogleError, redactSecrets } from './errors.js'
import { antigravityHeaders } from './http.js'

/** Refresh-token endpoint errors that prove the saved grant is permanently dead. */
const PERMANENT_REFRESH_ERRORS = new Set([
  'invalid_grant', 'unauthorized_client', 'invalid_client', 'invalid_rapt',
  'token_revoked', 'refresh_token_revoked', 'refresh_token_expired',
])

/** User-Agent Google's own token endpoint sees from the desktop client. */
const TOKEN_USER_AGENT = 'Go-http-client/2.0'

/**
 * Compare an OAuth state value without leaking a prefix-match timing signal.
 * @param {unknown} expected - state created for the pending flow.
 * @param {unknown} received - state from the callback URL.
 * @returns {boolean} whether both values are identical strings.
 */
function stateMatches(expected, received) {
  if (typeof expected !== 'string' || typeof received !== 'string') return false
  const left = Buffer.from(expected, 'utf8')
  const right = Buffer.from(received, 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}

/**
 * Human label for a Google subscription tier id.
 * @param {unknown} tier - upstream tier id (`g1-pro-tier`, `g1-ultra-tier`, `free-tier`, ...).
 * @returns {string} display label.
 */
export function tierLabel(tier) {
  const value = typeof tier === 'string' ? tier.trim() : ''
  if (value === '') return 'Google AI'
  switch (value.toLowerCase()) {
    case 'g1-pro-tier': return 'Google AI Pro'
    case 'g1-ultra-tier': return 'Google AI Ultra'
    case 'free-tier': return 'Google AI Free'
    default: return value
  }
}

/**
 * @param {unknown} value - base URL candidate.
 * @param {string} fallback - fallback URL.
 * @returns {string} URL without a trailing slash.
 */
function normalizeBase(value, fallback) {
  const raw = typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
  return raw.replace(/\/+$/, '')
}

/**
 * Build the Google authorization URL with PKCE and state.
 * @param {{ state: string, challenge: string, redirectUri: string }} input - flow facts.
 * @returns {string} authorization URL.
 */
function buildAuthorizeUrl({ state, challenge, redirectUri }) {
  const params = new URLSearchParams()
  params.set('client_id', OAUTH.clientId)
  params.set('redirect_uri', redirectUri)
  params.set('response_type', 'code')
  params.set('scope', OAUTH.scopes.join(' '))
  params.set('state', state)
  params.set('code_challenge', challenge)
  params.set('code_challenge_method', 'S256')
  params.set('access_type', 'offline')
  params.set('prompt', 'consent')
  return `${OAUTH.authEndpoint}?${params.toString()}`
}

/**
 * Escape text for a minimal inline HTML page.
 * @param {unknown} value - text.
 * @returns {string} HTML-safe text.
 */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

/**
 * Small bilingual callback completion page (no external assets, no scripts).
 * @param {{ ok: boolean, message?: string, lang?: string }} input - page state.
 * @returns {string} HTML document.
 */
function callbackPage({ ok, message, lang }) {
  const chineseFirst = lang !== 'en'
  const title = ok ? 'Gemini 登录成功 · Gemini sign-in complete' : 'Gemini 登录失败 · Gemini sign-in failed'
  const heading = ok ? 'Gemini 已登录' : 'Gemini 登录未完成'
  const headingEn = ok ? 'Signed in to Gemini' : 'Gemini sign-in failed'
  const detail = typeof message === 'string' && message.trim() !== '' ? escapeHtml(message.trim()) : ''
  const bodyZh = ok
    ? '请关闭此标签页并返回 DeepSeek Harness（DSH）窗口。'
    : '请返回 DeepSeek Harness → 设置 → Gemini 重试。'
  const bodyEn = ok
    ? 'You can close this tab and return to DeepSeek Harness (DSH).'
    : 'Return to DeepSeek Harness → Settings → Gemini and try again.'
  const lines = [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    '<style>',
    'body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f6f7f9;color:#1f2328;font:15px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}',
    'main{max-width:520px;margin:24px;padding:28px 32px;background:#fff;border:1px solid #e3e5e8;border-radius:12px;box-shadow:0 4px 20px rgba(0,0,0,.06)}',
    'h1{margin:0 0 12px;font-size:20px}',
    'p{margin:8px 0;color:#4a5058}',
    '.detail{margin-top:14px;padding:10px 12px;background:#f6f7f9;border-radius:8px;color:#3b4048;word-break:break-word}',
    `.state{display:inline-block;margin-bottom:10px;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600;background:${ok ? '#e6f4ea' : '#fdecea'};color:${ok ? '#1e7e34' : '#b3261e'}}`,
    '</style>',
    '</head>',
    '<body>',
    '<main>',
    `<span class="state">${ok ? '成功 · Success' : '失败 · Failed'}</span>`,
    `<h1>${chineseFirst ? escapeHtml(heading) : escapeHtml(headingEn)} / ${chineseFirst ? escapeHtml(headingEn) : escapeHtml(heading)}</h1>`,
    `<p>${chineseFirst ? bodyZh : bodyEn}</p>`,
    `<p lang="${chineseFirst ? 'en' : 'zh-CN'}">${chineseFirst ? bodyEn : bodyZh}</p>`,
    detail !== '' ? `<p class="detail">${detail}</p>` : '',
    '</main>',
    '</body>',
    '</html>',
  ]
  return lines.filter(Boolean).join('\n')
}

/**
 * Extract a Cloud Code project id from a registration payload.
 * @param {unknown} data - response object.
 * @returns {string} project id, or empty string.
 */
function extractProject(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return ''
  const record = /** @type {Record<string, unknown>} */ (data)
  for (const key of ['cloudaicompanionProject', 'projectId', 'project']) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (value && typeof value === 'object' && typeof value.id === 'string' && value.id.trim() !== '') return value.id.trim()
  }
  return ''
}

/**
 * @param {unknown} value - `paidTier`/`currentTier` value.
 * @returns {string} tier id or empty string.
 */
function extractTierId(value) {
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  if (value && typeof value === 'object' && typeof value.id === 'string' && value.id.trim() !== '') return value.id.trim()
  return ''
}

/**
 * Resolve the governing registration tier: paidTier, then currentTier, else free-tier.
 * @param {unknown} data - loadCodeAssist response.
 * @returns {string} tier id.
 */
function resolveTierId(data) {
  if (!data || typeof data !== 'object') return 'free-tier'
  const record = /** @type {Record<string, unknown>} */ (data)
  const candidates = [record, record.response && typeof record.response === 'object' ? record.response : undefined]
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue
    const item = /** @type {Record<string, unknown>} */ (candidate)
    const paid = extractTierId(item.paidTier)
    if (paid !== '') return paid
  }
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue
    const item = /** @type {Record<string, unknown>} */ (candidate)
    const current = extractTierId(item.currentTier)
    if (current !== '') return current
  }
  return 'free-tier'
}

/**
 * @param {unknown} error - thrown value.
 * @returns {AuthError} normalized auth failure.
 */
function asAuthError(error) {
  if (error instanceof AuthError) return error
  const detail = redactSecrets(error instanceof Error ? error.message : String(error))
  return new AuthError('login_failed', `Google sign-in failed${detail !== '' ? `: ${detail}` : ''}. Try again in Settings → Gemini.`, {
    ...(error instanceof Error ? { cause: error } : {}),
  })
}

/**
 * @param {unknown} headers - response headers.
 * @param {() => number} now - clock.
 * @returns {number | undefined} retry delay in milliseconds.
 */
function retryAfterFromHeaders(headers, now) {
  if (!headers || typeof headers.get !== 'function') return undefined
  let value
  try {
    value = headers.get('retry-after')
  } catch {
    return undefined
  }
  if (typeof value !== 'string' || value === '') return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1000)
  const date = Date.parse(value)
  if (Number.isFinite(date) && date > now()) return date - now()
  return undefined
}

/**
 * @param {number} ms - delay length.
 * @returns {Promise<void>} resolves after the delay.
 */
function delay(ms) {
  if (typeof ms !== 'number' || !(ms > 0)) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * OAuth + registration manager. Owns the session, the pending login flow and
 * the single-flight token refresh.
 */
export class GoogleAuthManager {
  /**
   * @param {{
   *   store: { load: () => Promise<object | null>, save: (session: object) => Promise<void>, clear: () => Promise<void> },
   *   fetch: typeof fetch,
   *   version: { get: (options?: { force?: boolean }) => Promise<string> },
   *   now?: () => number,
   *   callbackPort?: number,
   *   redirectUri?: string,
   *   callbackPath?: string,
   *   callbackHost?: string,
   *   loginTimeoutMs?: number,
   *   env?: NodeJS.ProcessEnv,
   *   baseURLs?: { prodBase?: string, dailyBase?: string },
   *   onboardAttempts?: number,
   *   onboardPollMs?: number,
   *   exchangeTimeoutMs?: number,
   *   registerTimeoutMs?: number,
   * }} options - injected services and overrides.
   */
  constructor({
    store, fetch, version, now = Date.now,
    callbackPort = OAUTH.callbackPort,
    redirectUri = OAUTH.redirectUri,
    callbackPath = OAUTH.callbackPath,
    callbackHost = OAUTH.callbackHost,
    loginTimeoutMs = LOGIN_TIMEOUT_MS,
    env = process.env,
    baseURLs = {},
    onboardAttempts = 12,
    onboardPollMs = 1_000,
    exchangeTimeoutMs = 15_000,
    registerTimeoutMs = 20_000,
  } = {}) {
    this.store = store
    this.fetch = fetch ?? globalThis.fetch
    this.version = version
    this.now = typeof now === 'function' ? now : Date.now
    this.callbackPort = Number.isInteger(callbackPort) && callbackPort >= 0 ? callbackPort : OAUTH.callbackPort
    this.redirectUri = typeof redirectUri === 'string' && redirectUri !== '' ? redirectUri : OAUTH.redirectUri
    this.callbackPath = typeof callbackPath === 'string' && callbackPath.startsWith('/') ? callbackPath : OAUTH.callbackPath
    this.callbackHost = typeof callbackHost === 'string' && callbackHost !== '' ? callbackHost : OAUTH.callbackHost
    this.loginTimeoutMs = Number.isFinite(loginTimeoutMs) && loginTimeoutMs > 0 ? loginTimeoutMs : LOGIN_TIMEOUT_MS
    this.env = env ?? process.env
    this.prodBase = normalizeBase(baseURLs?.prodBase, API.prodBase)
    this.dailyBase = normalizeBase(baseURLs?.dailyBase, API.dailyBase)
    this.onboardAttempts = Number.isInteger(onboardAttempts) && onboardAttempts > 0 ? onboardAttempts : 12
    this.onboardPollMs = Number.isFinite(onboardPollMs) && onboardPollMs >= 0 ? onboardPollMs : 1_000
    this.exchangeTimeoutMs = Number.isFinite(exchangeTimeoutMs) && exchangeTimeoutMs > 0 ? exchangeTimeoutMs : 15_000
    this.registerTimeoutMs = Number.isFinite(registerTimeoutMs) && registerTimeoutMs > 0 ? registerTimeoutMs : 20_000

    /** @type {object | null} internal session; never returned to the browser. */
    this.session = null
    /** @type {object | null} pending login attempt. */
    this.flow = null
    /** @type {Set<(event: { reason: 'login' | 'logout' | 'reauth' }) => void>} */
    this.listeners = new Set()
    /** @type {Promise<string> | null} */
    this.refreshPromise = null
    /** @type {Set<AbortController>} */
    this.controllers = new Set()
    /** @type {{ code: string, message: string } | null} */
    this.lastLoginError = null
    this.disposed = false
  }

  /** Load a previously saved session from the store. */
  async init() {
    try {
      const loaded = await this.store.load()
      this.session = isValidSession(loaded) ? loaded : null
    } catch {
      this.session = null
    }
  }

  /** @returns {boolean} whether a usable session is stored in memory. */
  isLoggedIn() {
    return this.session !== null && isValidSession(this.session)
  }

  /**
   * Internal session view. Callers must never send this object to the browser.
   * @returns {object | null} session.
   */
  getSession() {
    return this.session
  }

  /**
   * Browser-safe auth state.
   * @returns {{ loggedIn: boolean, account: object | null, login: object }} state.
   */
  safeState() {
    this._sweepExpiredFlow()
    const loggedIn = this.isLoggedIn()
    const session = this.session
    const account = loggedIn
      ? {
          ...(typeof session.email === 'string' && session.email !== '' ? { email: session.email } : {}),
          ...(typeof session.name === 'string' && session.name !== '' ? { name: session.name } : {}),
          ...(typeof session.tier === 'string' && session.tier !== '' ? { tier: session.tier } : {}),
          tierLabel: tierLabel(session.tier),
          ...(typeof session.project === 'string' && session.project !== '' ? { project: session.project } : {}),
          ...(Number.isFinite(session.signedInAt) ? { signedInAt: session.signedInAt } : {}),
          ...(Number.isFinite(session.expiresAt) ? { expiresAt: session.expiresAt } : {}),
        }
      : null
    const flow = this.flow
    const pending = flow !== null && this.now() < flow.expiresAt
    return {
      loggedIn,
      account,
      login: {
        pending,
        authorizeUrl: pending ? flow.authorizeUrl : null,
        manualOnly: pending ? flow.manualOnly === true : false,
        callbackPort: this.callbackPort,
        startedAt: pending ? flow.startedAt : null,
        expiresAt: pending ? flow.expiresAt : null,
        error: this.lastLoginError === null ? null : { ...this.lastLoginError },
      },
    }
  }

  /**
   * Register an auth change listener.
   * @param {(event: { reason: 'login' | 'logout' | 'reauth' }) => void} listener - callback.
   * @returns {() => void} unsubscribe.
   */
  onChange(listener) {
    if (typeof listener !== 'function') throw new TypeError('onChange listener must be a function')
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * @param {{ reason: 'login' | 'logout' | 'reauth' }} event - change reason.
   */
  _emit(event) {
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch {
        // Auth change observers must never break the flow.
      }
    }
  }

  /**
   * @returns {Promise<string>} current Antigravity client version.
   */
  async _currentVersion() {
    try {
      const value = await this.version?.get?.()
      if (typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value)) return value
    } catch {
      // Fall through to the floor.
    }
    return FALLBACK_CLIENT_VERSION
  }

  /**
   * Timed fetch that tracks the controller for disposal.
   * @param {string} url - request URL.
   * @param {RequestInit} init - fetch init.
   * @param {number} timeoutMs - timeout in milliseconds.
   * @returns {Promise<Response>} response.
   */
  async _request(url, init, timeoutMs) {
    if (this.disposed) throw new AuthError('disposed', 'The Gemini plugin is shutting down.')
    if (typeof this.fetch !== 'function') throw new Error('Gemini fetch is unavailable')
    const controller = new AbortController()
    this.controllers.add(controller)
    let timer
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          controller.abort()
        } catch {
          // Nothing to abort.
        }
      }, timeoutMs)
      timer.unref?.()
    }
    try {
      return await this.fetch(url, { ...init, signal: controller.signal })
    } catch (error) {
      if (this.disposed) throw new AuthError('disposed', 'The Gemini plugin is shutting down.', { cause: error })
      throw error
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      this.controllers.delete(controller)
    }
  }

  /**
   * @returns {{ authorizeUrl: string, expiresAt: number, manualOnly: boolean, callbackPort: number, redirectUri: string }} flow view.
   */
  _flowResult(flow) {
    return {
      authorizeUrl: flow.authorizeUrl,
      expiresAt: flow.expiresAt,
      manualOnly: flow.manualOnly === true,
      callbackPort: this.callbackPort,
      redirectUri: this.redirectUri,
    }
  }

  /**
   * @param {object | null} flow - flow to stop.
   * @param {{ force?: boolean }} [options] - force-close active connections.
   */
  _endFlow(flow, { force = false } = {}) {
    if (flow === null || flow === undefined) return
    if (this.flow === flow) this.flow = null
    if (flow.timer !== undefined && flow.timer !== null) {
      clearTimeout(flow.timer)
      flow.timer = null
    }
    const server = flow.server
    flow.server = null
    if (server !== null && server !== undefined) {
      try {
        server.close()
      } catch {
        // The listener may already be closed.
      }
      if (force) {
        try {
          server.closeAllConnections?.()
        } catch {
          // Older Node versions lack closeAllConnections.
        }
      }
    }
  }

  /** Expire a pending attempt whose deadline passed while no timer ran. */
  _sweepExpiredFlow() {
    const flow = this.flow
    if (flow === null || flow.completing === true) return
    if (this.now() < flow.expiresAt) return
    this._onLoginTimeout(flow)
  }

  /**
   * @param {object} flow - pending attempt.
   */
  _onLoginTimeout(flow) {
    if (this.flow !== flow || flow.completing === true) return
    if (this.lastLoginError === null) {
      this.lastLoginError = { code: 'login_failed', message: 'Google sign-in timed out. Start sign-in again in Settings → Gemini.' }
    }
    this._endFlow(flow, { force: true })
  }

  /**
   * Start (or reuse) an OAuth login attempt.
   *
   * Binds the fixed loopback callback port; when binding fails (for example
   * `EADDRINUSE`) the attempt still starts with `manualOnly: true` so the user
   * can paste the callback URL.
   * @param {{ lang?: string }} [options] - callback page language.
   * @returns {Promise<{ authorizeUrl: string, expiresAt: number, manualOnly: boolean, callbackPort: number, redirectUri: string }>} flow view.
   */
  async startLogin({ lang = 'zh' } = {}) {
    if (this.disposed) throw new AuthError('disposed', 'The Gemini plugin is shutting down.')
    if (this.flow !== null) {
      // A completing attempt keeps its state until it settles; an expired one is replaced.
      if (this.flow.completing === true || this.now() < this.flow.expiresAt) return this._flowResult(this.flow)
      this._endFlow(this.flow, { force: true })
    }
    this.lastLoginError = null

    const codeVerifier = randomBytes(32).toString('base64url')
    const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
    const state = randomBytes(16).toString('hex')
    const authorizeUrl = buildAuthorizeUrl({ state, challenge: codeChallenge, redirectUri: this.redirectUri })
    const startedAt = this.now()
    const expiresAt = startedAt + this.loginTimeoutMs
    /** @type {object} */
    const flow = {
      state,
      codeVerifier,
      authorizeUrl,
      startedAt,
      expiresAt,
      manualOnly: false,
      lang: lang === 'en' ? 'en' : 'zh',
      server: null,
      timer: null,
      completing: false,
    }
    this.flow = flow

    const server = createServer((req, res) => {
      void this._handleCallbackRequest(req, res)
    })
    const bound = await new Promise((resolve) => {
      let settled = false
      const finish = (ok) => {
        if (settled) return
        settled = true
        server.removeListener('error', onError)
        server.removeListener('listening', onListening)
        resolve(ok)
      }
      const onError = () => finish(false)
      const onListening = () => finish(true)
      server.once('error', onError)
      server.once('listening', onListening)
      try {
        server.listen(this.callbackPort, this.callbackHost)
      } catch {
        finish(false)
      }
    })
    if (bound) {
      server.on('error', () => {})
      flow.server = server
      flow.manualOnly = false
    } else {
      try {
        server.on('error', () => {})
        server.close()
      } catch {
        // Never listened.
      }
      flow.server = null
      flow.manualOnly = true
    }
    flow.timer = setTimeout(() => {
      this._onLoginTimeout(flow)
    }, this.loginTimeoutMs)
    return this._flowResult(flow)
  }

  /** Stop a pending login attempt without touching any signed-in session. */
  cancelLogin() {
    const flow = this.flow
    if (flow === null) return
    if (flow.completing === true) return
    this._endFlow(flow, { force: true })
  }

  /**
   * Handle one request to the loopback callback listener.
   * @param {import('node:http').IncomingMessage} req - request.
   * @param {import('node:http').ServerResponse} res - response.
   */
  async _handleCallbackRequest(req, res) {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      if (url.pathname !== this.callbackPath) {
        this._send(res, 404, 'text/plain; charset=utf-8', 'Not found')
        return
      }
      if (req.method !== 'GET') {
        this._send(res, 405, 'text/plain; charset=utf-8', 'Method not allowed')
        return
      }
      const flow = this.flow
      if (flow === null) {
        this._send(res, 400, 'text/html; charset=utf-8', callbackPage({ ok: false, message: 'No sign-in is pending. Start sign-in again in Settings → Gemini.', lang: 'zh' }))
        return
      }
      if (flow.completing !== true && this.now() >= flow.expiresAt) {
        this._onLoginTimeout(flow)
        this._send(res, 400, 'text/html; charset=utf-8', callbackPage({ ok: false, message: 'This Google sign-in has expired. Start sign-in again in Settings → Gemini.', lang: flow.lang }))
        return
      }
      const state = url.searchParams.get('state')
      if (!stateMatches(flow.state, state)) {
        // A bad state must never end a pending attempt.
        this._send(res, 400, 'text/html; charset=utf-8', callbackPage({ ok: false, message: 'The callback state does not match this sign-in attempt. Start sign-in again from Settings → Gemini and use the newest link.', lang: flow.lang }))
        return
      }
      if (flow.completing === true) {
        this._send(res, 409, 'text/html; charset=utf-8', callbackPage({ ok: false, message: 'This sign-in is already completing. Return to DSH.', lang: flow.lang }))
        return
      }
      const oauthError = url.searchParams.get('error')
      if (typeof oauthError === 'string' && oauthError !== '') {
        const description = url.searchParams.get('error_description') ?? ''
        const detail = redactSecrets(`${oauthError}${description !== '' ? `: ${description}` : ''}`)
        const error = new AuthError('oauth_error', `Google declined the sign-in (${detail}). Start again in Settings → Gemini.`)
        this._failFlow(flow, error)
        this._send(res, 400, 'text/html; charset=utf-8', callbackPage({ ok: false, message: error.message, lang: flow.lang }))
        return
      }
      const code = url.searchParams.get('code')
      if (typeof code !== 'string' || code === '') {
        const error = new AuthError('invalid_callback', 'The callback URL is missing an authorization code. Start sign-in again in Settings → Gemini.')
        this._failFlow(flow, error)
        this._send(res, 400, 'text/html; charset=utf-8', callbackPage({ ok: false, message: error.message, lang: flow.lang }))
        return
      }
      flow.completing = true
      if (flow.timer !== undefined && flow.timer !== null) {
        clearTimeout(flow.timer)
        flow.timer = null
      }
      try {
        await this._completeLogin(flow, code)
        this._send(res, 200, 'text/html; charset=utf-8', callbackPage({ ok: true, message: 'Gemini signed in. 已登录 Gemini。', lang: flow.lang }))
      } catch (error) {
        const authError = asAuthError(error)
        this._failFlow(flow, authError)
        const status = authError.status !== undefined && authError.status >= 500 ? 502 : 400
        this._send(res, status, 'text/html; charset=utf-8', callbackPage({ ok: false, message: authError.message, lang: flow.lang }))
      }
    } catch {
      try {
        if (!res.writableEnded) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' })
          res.end('Gemini sign-in callback failed.')
        }
      } catch {
        // The socket may already be gone.
      }
    }
  }

  /**
   * @param {import('node:http').ServerResponse} res - response.
   * @param {number} status - HTTP status.
   * @param {string} contentType - content type.
   * @param {string} body - response body.
   */
  _send(res, status, contentType, body) {
    try {
      res.writeHead(status, {
        'Content-Type': contentType,
        'Cache-Control': 'no-store',
        'Connection': 'close',
        'Content-Length': Buffer.byteLength(body),
      })
      res.end(body)
    } catch {
      // The browser may have gone away before the response was written.
    }
  }

  /**
   * Record a failed attempt and stop the listener (idempotent).
   * @param {object} flow - attempt that failed.
   * @param {AuthError} error - normalized failure.
   */
  _failFlow(flow, error) {
    if (this.flow === flow || (this.flow === null && flow.completing === true)) {
      this.lastLoginError = { code: error.code, message: error.message }
    }
    if (this.flow === flow) this._endFlow(flow)
  }

  /**
   * Complete a pending login from a pasted callback URL.
   * @param {string | URL} callbackUrl - full callback URL.
   * @returns {Promise<object>} browser-safe state after signing in.
   */
  async completeCallback(callbackUrl) {
    if (this.disposed) throw new AuthError('disposed', 'The Gemini plugin is shutting down.')
    const flow = this.flow
    if (flow === null || flow.completing === true) {
      throw new AuthError('login_failed', 'No Google sign-in is pending. Start sign-in again in Settings → Gemini.')
    }
    if (this.now() >= flow.expiresAt) {
      this._onLoginTimeout(flow)
      throw new AuthError('login_failed', 'This Google sign-in has expired. Start sign-in again in Settings → Gemini.')
    }
    let url
    try {
      url = callbackUrl instanceof URL ? callbackUrl : new URL(String(callbackUrl ?? '').trim())
    } catch {
      throw new AuthError('invalid_callback', 'The pasted callback URL is not valid. Copy the complete URL from the browser address bar and try again.')
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new AuthError('invalid_callback', 'The pasted callback URL must start with http:// or https://. Copy the complete URL from the browser address bar and try again.')
    }
    const state = url.searchParams.get('state')
    if (!stateMatches(flow.state, state)) {
      throw new AuthError('state_mismatch', 'The callback does not match the current sign-in attempt. Start sign-in again in Settings → Gemini and paste the newest callback URL.')
    }
    const oauthError = url.searchParams.get('error')
    if (typeof oauthError === 'string' && oauthError !== '') {
      const description = url.searchParams.get('error_description') ?? ''
      const detail = redactSecrets(`${oauthError}${description !== '' ? `: ${description}` : ''}`)
      const error = new AuthError('oauth_error', `Google declined the sign-in (${detail}). Start again in Settings → Gemini.`)
      this._failFlow(flow, error)
      throw error
    }
    const code = url.searchParams.get('code')
    if (typeof code !== 'string' || code === '') {
      const error = new AuthError('invalid_callback', 'The callback URL is missing an authorization code. Start sign-in again in Settings → Gemini.')
      this._failFlow(flow, error)
      throw error
    }
    flow.completing = true
    if (flow.timer !== undefined && flow.timer !== null) {
      clearTimeout(flow.timer)
      flow.timer = null
    }
    return this._completeLogin(flow, code)
  }

  /**
   * Exchange the code, fetch identity, register the account and save the session.
   * @param {object} flow - pending attempt.
   * @param {string} code - authorization code.
   * @returns {Promise<object>} browser-safe state after signing in.
   */
  async _completeLogin(flow, code) {
    try {
      if (this.disposed) throw new AuthError('disposed', 'The Gemini plugin is shutting down.')
      const version = await this._currentVersion()
      const tokens = await this._exchangeCode(flow, code, version)
      const user = await this._fetchUserInfo(tokens.accessToken, version)
      const registration = await this._register(tokens.accessToken, version)
      if (this.flow !== flow) {
        throw new AuthError('login_failed', 'Google sign-in was cancelled before it completed. Start sign-in again in Settings → Gemini.')
      }
      const session = {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt,
        ...(user.email !== '' ? { email: user.email } : {}),
        ...(user.name !== '' ? { name: user.name } : {}),
        ...(registration.project !== '' ? { project: registration.project } : {}),
        tier: registration.tier,
        signedInAt: this.now(),
      }
      this.session = session
      try {
        await this.store.save(session)
      } catch (error) {
        this.session = null
        throw new AuthError('login_failed', 'Could not save the Gemini sign-in. Check permissions for the DSH plugin data directory and try again in Settings → Gemini.', { cause: error })
      }
      this.lastLoginError = null
      if (this.flow === flow) this._endFlow(flow)
      this._emit({ reason: 'login' })
      return this.safeState()
    } catch (error) {
      const authError = asAuthError(error)
      if (this.flow === flow) {
        if (authError.code !== 'disposed') this.lastLoginError = { code: authError.code, message: authError.message }
        this._endFlow(flow)
      } else if (this.flow === null && flow.completing === true && authError.code !== 'disposed') {
        this.lastLoginError = { code: authError.code, message: authError.message }
      }
      throw authError
    }
  }

  /**
   * Exchange an authorization code + PKCE verifier for OAuth tokens.
   * @param {object} flow - pending attempt carrying `codeVerifier`.
   * @param {string} code - authorization code.
   * @param {string} _version - Antigravity client version.
   * @returns {Promise<{ accessToken: string, refreshToken: string, expiresAt: number }>} tokens.
   */
  async _exchangeCode(flow, code, _version) {
    const form = new URLSearchParams({
      code,
      client_id: OAUTH.clientId,
      client_secret: OAUTH.clientSecret,
      redirect_uri: this.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: flow.codeVerifier,
    })
    let response
    try {
      response = await this._request(OAUTH.tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': TOKEN_USER_AGENT,
          'Accept': 'application/json',
        },
        body: form.toString(),
      }, this.exchangeTimeoutMs)
    } catch (error) {
      if (error instanceof AuthError) throw error
      throw new AuthError('login_failed', 'Could not reach Google to complete sign-in. Check your network or proxy, then try again in Settings → Gemini.', { cause: error })
    }
    const text = await response.text().catch(() => '')
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
    if (!response.ok) {
      const detail = typeof json?.error_description === 'string' && json.error_description !== ''
        ? json.error_description
        : typeof json?.error === 'string' && json.error !== ''
          ? json.error
          : `HTTP ${response.status}`
      throw new AuthError('login_failed', `Google rejected the sign-in (${redactSecrets(detail)}). Start again in Settings → Gemini.`, { status: response.status })
    }
    const accessToken = typeof json?.access_token === 'string' ? json.access_token.trim() : ''
    if (accessToken === '') {
      throw new AuthError('login_failed', 'Google returned an incomplete sign-in response. Try again in Settings → Gemini.', { status: response.status })
    }
    const refreshToken = typeof json?.refresh_token === 'string' ? json.refresh_token.trim() : ''
    if (refreshToken === '') {
      throw new AuthError('login_failed', 'Google did not return a refresh token, so Gemini cannot stay signed in. Remove the plugin\'s access at myaccount.google.com/permissions and sign in again in Settings → Gemini.', { status: response.status })
    }
    const expiresIn = Number(json?.expires_in)
    const expiresAt = this.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000
    return { accessToken, refreshToken, expiresAt }
  }

  /**
   * Fetch the signed-in Google account's email and display name.
   * @param {string} token - access token.
   * @param {string} version - client version.
   * @returns {Promise<{ email: string, name: string }>} identity.
   */
  async _fetchUserInfo(token, version) {
    let response
    try {
      response = await this._request(OAUTH.userinfoEndpoint, {
        method: 'GET',
        headers: antigravityHeaders(version, { token, accept: 'application/json' }),
      }, 15_000)
    } catch (error) {
      if (error instanceof AuthError) throw error
      throw new AuthError('login_failed', 'Could not read the Google account profile during sign-in. Check your network or proxy, then try again in Settings → Gemini.', { cause: error })
    }
    const text = await response.text().catch(() => '')
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
    if (!response.ok) {
      const parsed = parseGoogleError(json ?? text)
      const detail = parsed.message !== '' ? `: ${parsed.message}` : ''
      throw new AuthError('login_failed', `Google account lookup failed (HTTP ${response.status})${detail}. Try signing in again in Settings → Gemini.`, { status: response.status })
    }
    const email = typeof json?.email === 'string' ? json.email.trim() : ''
    if (email === '') {
      throw new AuthError('login_failed', 'Google did not return an account email for the sign-in. Try signing in again in Settings → Gemini.')
    }
    const name = typeof json?.name === 'string' && json.name.trim() !== ''
      ? json.name.trim()
      : typeof json?.given_name === 'string' && json.given_name.trim() !== '' ? json.given_name.trim() : ''
    return { email, name }
  }

  /**
   * Register the account with Cloud Code: loadCodeAssist then onboardUser when no project exists.
   * @param {string} token - access token.
   * @param {string} version - client version.
   * @returns {Promise<{ project: string, tier: string }>} registration.
   */
  async _register(token, version) {
    const load = await this._loadCodeAssist(token, version)
    let project = load.project
    const tier = load.tier
    if (project === '') project = await this._onboardUser(token, tier, version)
    return { project, tier }
  }

  /**
   * @param {string} token - access token.
   * @param {string} version - client version.
   * @returns {Promise<{ project: string, tier: string }>} load result.
   */
  async _loadCodeAssist(token, version) {
    let response
    try {
      response = await this._request(`${this.prodBase}${API.loadCodeAssistPath}`, {
        method: 'POST',
        headers: antigravityHeaders(version, { token, accept: 'application/json' }),
        body: JSON.stringify({ metadata: { ideType: 'ANTIGRAVITY' } }),
      }, this.registerTimeoutMs)
    } catch (error) {
      if (error instanceof AuthError) throw error
      throw new AuthError('login_failed', 'Could not reach Google account setup. Check your network or proxy, then try again in Settings → Gemini.', { cause: error })
    }
    const text = await response.text().catch(() => '')
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
    if (!response.ok) throw this._registrationError('loadCodeAssist', response, text, json)
    if (json !== null && typeof json === 'object' && json.error && !json.paidTier && !json.currentTier && !json.cloudaicompanionProject) {
      throw this._registrationError('loadCodeAssist', response, text, json)
    }
    const root = json !== null && typeof json === 'object' ? json : {}
    const nested = root.response && typeof root.response === 'object' ? root.response : undefined
    const project = extractProject(root) || extractProject(nested)
    const tier = resolveTierId(root)
    return { project, tier }
  }

  /**
   * @param {string} token - access token.
   * @param {string} tierId - registration tier.
   * @param {string} version - client version.
   * @returns {Promise<string>} provisioned project id.
   */
  async _onboardUser(token, tierId, version) {
    const body = JSON.stringify({
      tier_id: tierId !== '' ? tierId : 'free-tier',
      cloudaicompanionProject: '',
      metadata: { ideType: 'ANTIGRAVITY' },
    })
    for (let attempt = 0; attempt < this.onboardAttempts; attempt += 1) {
      if (this.disposed) throw new AuthError('disposed', 'The Gemini plugin is shutting down.')
      let response
      try {
        response = await this._request(`${this.dailyBase}${API.onboardUserPath}`, {
          method: 'POST',
          headers: antigravityHeaders(version, { token, accept: 'application/json', long: true }),
          body,
        }, this.registerTimeoutMs)
      } catch (error) {
        if (error instanceof AuthError) throw error
        throw new AuthError('login_failed', 'Could not reach Google account onboarding. Check your network or proxy, then try again in Settings → Gemini.', { cause: error })
      }
      const text = await response.text().catch(() => '')
      let json = null
      try {
        json = JSON.parse(text)
      } catch {
        json = null
      }
      if (!response.ok) throw this._registrationError('onboardUser', response, text, json)
      const root = json !== null && typeof json === 'object' ? json : {}
      const nested = root.response && typeof root.response === 'object' ? root.response : undefined
      const project = extractProject(nested) || extractProject(root)
      if (project !== '') return project
      if (attempt < this.onboardAttempts - 1) await delay(this.onboardPollMs)
    }
    throw new AuthError('login_failed', 'Google account setup did not finish in time. Try signing in again in Settings → Gemini.')
  }

  /**
   * @param {string} stage - registration step.
   * @param {Response} response - failed response.
   * @param {string} text - response body text.
   * @param {unknown} json - parsed body, if any.
   * @returns {AuthError} normalized registration failure.
   */
  _registrationError(stage, response, text, json) {
    const parsed = parseGoogleError(json ?? text)
    const label = stage === 'loadCodeAssist' ? 'Google account setup' : 'Google account onboarding'
    if (typeof parsed.validationUrl === 'string' && parsed.validationUrl !== '') {
      return new AuthError(
        'login_failed',
        `Google account setup requires verification: Verify your Google account at ${parsed.validationUrl}. Then sign in again in Settings → Gemini.`,
        { status: response.status },
      )
    }
    const detail = parsed.message !== '' ? parsed.message : ''
    return new AuthError(
      'login_failed',
      `${label} failed (HTTP ${response.status})${detail !== '' ? `: ${detail}` : ''}. Try signing in again in Settings → Gemini.`,
      {
        status: response.status,
        ...(typeof parsed.retryAfterMs === 'number' && parsed.retryAfterMs > 0 ? { retryAfterMs: parsed.retryAfterMs } : {}),
      },
    )
  }

  /**
   * Return a usable access token, refreshing 120 seconds before expiry.
   *
   * Concurrent callers share one refresh. Permanently rejected refresh tokens
   * clear the session and emit `reauth`; transient failures keep the session.
   * @param {{ force?: boolean }} [options] - force a refresh.
   * @returns {Promise<string>} access token.
   */
  async getAccessToken({ force = false } = {}) {
    if (this.disposed) throw new AuthError('disposed', 'The Gemini plugin is shutting down.')
    const session = this.session
    if (session === null || typeof session !== 'object' || Array.isArray(session)) {
      throw new AuthError('not_logged_in', 'Not signed in to Gemini. Sign in with Google in Settings → Gemini.')
    }
    const accessToken = typeof session.accessToken === 'string' ? session.accessToken : ''
    const hasUsableExpiry = typeof session.expiresAt === 'number' && Number.isFinite(session.expiresAt)
    if (!force
      && accessToken !== ''
      && hasUsableExpiry
      && this.now() < session.expiresAt - TOKEN_PREEMPT_MS) {
      return accessToken
    }
    if (typeof session.refreshToken !== 'string' || session.refreshToken.trim() === '') {
      throw await this._dropForReauth('Your Google sign-in for Gemini is missing its refresh token. Sign in again in Settings → Gemini.', {}, session)
    }
    if (this.refreshPromise !== null) return this.refreshPromise
    const promise = this._refreshSession(session).finally(() => {
      if (this.refreshPromise === promise) this.refreshPromise = null
    })
    this.refreshPromise = promise
    return promise
  }

  /**
   * Clear a dead session, persist the removal, and announce reauthentication.
   * @param {string} message - controlled message naming Settings → Gemini.
   * @param {{ status?: number }} [facts] - optional HTTP status.
   * @param {object | null} [expectedSession] - session the failed refresh started from.
   *   When another login/logout has replaced it, leave the newer state untouched.
   * @returns {Promise<AuthError>} reauth error to throw.
   */
  async _dropForReauth(message, facts = {}, expectedSession = this.session) {
    const error = new AuthError('reauth_required', message, facts)
    if (expectedSession !== undefined && this.session !== expectedSession) {
      // A late refresh failure for an old session must never clear or announce
      // a newer sign-in (account switch, logout, or re-auth race).
      return error
    }
    this.session = null
    this.lastLoginError = { code: error.code, message: error.message }
    try {
      await this.store.clear()
    } catch {
      // In-memory state is already cleared; the stale file is retried on next save/clear.
    }
    this._emit({ reason: 'reauth' })
    return error
  }

  /**
   * @param {object} session - session captured when the refresh started.
   * @returns {Promise<string>} access token.
   */
  async _refreshSession(session) {
    const refreshToken = typeof session.refreshToken === 'string' ? session.refreshToken.trim() : ''
    if (refreshToken === '') {
      throw await this._dropForReauth('Your Google sign-in for Gemini is missing its refresh token. Sign in again in Settings → Gemini.', {}, session)
    }
    const form = new URLSearchParams({
      client_id: OAUTH.clientId,
      client_secret: OAUTH.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    })
    let response
    try {
      response = await this._request(OAUTH.tokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': TOKEN_USER_AGENT,
          'Accept': 'application/json',
        },
        body: form.toString(),
      }, 15_000)
    } catch (error) {
      if (error instanceof AuthError) throw error
      throw new AuthError('refresh_failed', 'Could not reach Google to refresh the Gemini sign-in. Check your network or proxy, then try again; if it persists, sign in again in Settings → Gemini.', { cause: error })
    }
    const text = await response.text().catch(() => '')
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
    if (!response.ok) {
      const oauthCode = typeof json?.error === 'string' ? json.error.trim().toLowerCase() : ''
      if (PERMANENT_REFRESH_ERRORS.has(oauthCode)) {
        throw await this._dropForReauth(
          `Your Google sign-in for Gemini is no longer valid (${oauthCode}). Sign in again in Settings → Gemini.`,
          { status: response.status },
          session,
        )
      }
      const retryAfterMs = retryAfterFromHeaders(response.headers, this.now)
      throw new AuthError(
        'refresh_failed',
        `Could not refresh the Google sign-in for Gemini (HTTP ${response.status}). Check your network or proxy, then try again; if it persists, sign in again in Settings → Gemini.`,
        {
          status: response.status,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        },
      )
    }
    const accessToken = typeof json?.access_token === 'string' ? json.access_token.trim() : ''
    if (accessToken === '') {
      throw new AuthError('refresh_failed', 'Google returned an incomplete token refresh response. Try again; if it persists, sign in again in Settings → Gemini.', { status: response.status })
    }
    if (this.disposed) throw new AuthError('disposed', 'The Gemini plugin is shutting down.')
    if (this.session !== session) {
      throw new AuthError('not_logged_in', 'The Gemini sign-in changed while refreshing. Sign in again in Settings → Gemini.')
    }
    const expiresIn = Number(json?.expires_in)
    const updated = {
      ...session,
      accessToken,
      refreshToken: typeof json?.refresh_token === 'string' && json.refresh_token.trim() !== '' ? json.refresh_token.trim() : session.refreshToken,
      expiresAt: this.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000,
    }
    this.session = updated
    try {
      await this.store.save(updated)
    } catch {
      // The token is usable for this process; a later refresh retries persistence.
    }
    return accessToken
  }

  /**
   * Sign out: best-effort revoke, always clear local state, emit `logout`.
   * @param {{ revoke?: boolean }} [options] - whether to revoke the refresh token.
   * @returns {Promise<{ revoked: boolean, warning?: string }>} result.
   */
  async logout({ revoke = true } = {}) {
    const flow = this.flow
    if (flow !== null) this._endFlow(flow, { force: true })
    const session = this.session
    let revoked = false
    let warning
    if (revoke === true && typeof session?.refreshToken === 'string' && session.refreshToken !== '' && !this.disposed) {
      try {
        const form = new URLSearchParams({ token: session.refreshToken })
        const response = await this._request(OAUTH.revokeEndpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': TOKEN_USER_AGENT,
          },
          body: form.toString(),
        }, 8_000)
        await response.text().catch(() => '')
        if (response.ok) revoked = true
        else warning = `Signed out locally, but Google did not confirm token revocation (HTTP ${response.status}).`
      } catch (error) {
        if (!(error instanceof AuthError && error.code === 'disposed')) {
          warning = 'Signed out locally, but Google could not be reached to revoke the token. You can remove access at myaccount.google.com/permissions.'
        }
      }
    }
    this.session = null
    this.lastLoginError = null
    try {
      await this.store.clear()
    } catch {
      warning ??= 'Signed out locally, but the saved Gemini session file could not be removed.'
    }
    this._emit({ reason: 'logout' })
    return warning === undefined ? { revoked } : { revoked, warning }
  }

  /** Stop listeners and in-flight requests; a stored session file is left untouched. */
  dispose() {
    this.disposed = true
    const flow = this.flow
    if (flow !== null) this._endFlow(flow, { force: true })
    for (const controller of [...this.controllers]) {
      try {
        controller.abort()
      } catch {
        // Nothing to abort.
      }
    }
    this.controllers.clear()
    this.listeners.clear()
  }
}
