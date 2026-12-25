/**
 * Antigravity / Cloud Code upstream client.
 *
 * Owns the model catalog, subscription quota, chat streaming and image
 * generation calls, plus the `cache.json` snapshot. Every request goes through
 * the injected proxy-aware fetch; authentication comes from
 * `GoogleAuthManager`; client identity comes from `ClientVersionTracker`.
 */

import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import {
  API, CATALOG_TTL_MS, DEFAULT_IMAGE_MODEL, FALLBACK_CLIENT_VERSION,
  GENERATION_HEADERS_TIMEOUT_MS, GENERATION_IDLE_TIMEOUT_MS, QUOTA_TTL_MS,
} from './constants.js'
import {
  AuthError, UpstreamError, classifyUpstreamError, toLlmFailure,
} from './errors.js'
import { antigravityHeaders } from './http.js'
import {
  buildCatalog, buildImageEnvelope, extractImageParts, parseAvailableModels,
  parseModelQuota, parseQuotaSummary, parseSseStream,
} from './protocol.js'

/** JSON endpoint timeout while reading catalog/quota. */
const JSON_TIMEOUT_MS = 20_000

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
 * @param {unknown} error - thrown value.
 * @returns {boolean} whether it is an abort error.
 */
function isAbortError(error) {
  return Boolean(error) && typeof error === 'object' && (error.name === 'AbortError' || error.code === 'ABORT_ERR' || error.code === 20)
}

/**
 * @returns {Error} an AbortError-shaped error.
 */
function makeAbortError() {
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

/**
 * Race a shared promise against a caller's AbortSignal without cancelling the
 * shared work for other callers.
 * @template T
 * @param {Promise<T>} promise - shared operation.
 * @param {AbortSignal | undefined} signal - caller cancellation.
 * @returns {Promise<T>} result or AbortError.
 */
function waitWithSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(makeAbortError())
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cleanup()
      reject(makeAbortError())
    }
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (error) => {
        cleanup()
        reject(error)
      },
    )
  })
}

/**
 * @param {unknown} error - thrown failure.
 * @returns {{ code: string, message: string }} browser-safe failure summary.
 */
function errorInfo(error) {
  let failure
  try {
    failure = toLlmFailure(error)
  } catch {
    failure = undefined
  }
  const message = typeof failure?.message === 'string' && failure.message !== ''
    ? failure.message
    : error instanceof Error && error.message !== '' ? error.message : 'Gemini request failed.'
  const code = typeof failure?.code === 'string' && failure.code !== '' ? failure.code : 'UNKNOWN'
  return { code, message }
}

/**
 * Deep-copy quota groups so callers cannot mutate the cache.
 * @param {unknown[]} groups - quota groups.
 * @returns {object[]} detached groups.
 */
function cloneGroups(groups) {
  if (!Array.isArray(groups)) return []
  return groups.map(group => ({
    name: typeof group?.name === 'string' ? group.name : '',
    description: typeof group?.description === 'string' ? group.description : '',
    buckets: (Array.isArray(group?.buckets) ? group.buckets : []).map(bucket => ({ ...bucket })),
  }))
}

/**
 * @param {unknown} value - parsed `cache.json` document.
 * @returns {{ catalog: object | null, quota: object | null }} validated cache.
 */
function parseCacheDocument(value) {
  const out = { catalog: null, quota: null }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out
  const record = /** @type {Record<string, unknown>} */ (value)
  const catalog = record.catalog
  if (catalog && typeof catalog === 'object' && !Array.isArray(catalog)) {
    const item = /** @type {Record<string, unknown>} */ (catalog)
    if (Array.isArray(item.entries) && typeof item.fetchedAt === 'number' && Number.isFinite(item.fetchedAt)) {
      const entries = item.entries.filter(entry => entry && typeof entry === 'object' && typeof entry.id === 'string' && entry.id !== '')
      const unavailable = item.unavailable && typeof item.unavailable === 'object' && !Array.isArray(item.unavailable)
        ? Object.fromEntries(Object.entries(item.unavailable).filter(([key, reason]) => typeof key === 'string' && typeof reason === 'string'))
        : {}
      out.catalog = { entries, unavailable, fetchedAt: item.fetchedAt }
    }
  }
  const quota = record.quota
  if (quota && typeof quota === 'object' && !Array.isArray(quota)) {
    const item = /** @type {Record<string, unknown>} */ (quota)
    if (Array.isArray(item.groups) && typeof item.fetchedAt === 'number' && Number.isFinite(item.fetchedAt)) {
      const groups = item.groups.filter(group => group && typeof group === 'object' && Array.isArray(group.buckets))
      out.quota = { groups: cloneGroups(groups), fetchedAt: item.fetchedAt }
    }
  }
  return out
}

/**
 * Gemini Code Assist upstream client.
 */
export class GeminiUpstream {
  /**
   * @param {{
   *   auth: object, fetch: typeof fetch, version: object, cachePath?: string,
   *   now?: () => number, baseURLs?: { prodBase?: string, dailyBase?: string },
   *   generationHeadersTimeoutMs?: number, generationIdleTimeoutMs?: number,
   * }} options - injected services and overrides.
   */
  constructor({
    auth, fetch, version, cachePath, now = Date.now, baseURLs = {},
    generationHeadersTimeoutMs = GENERATION_HEADERS_TIMEOUT_MS,
    generationIdleTimeoutMs = GENERATION_IDLE_TIMEOUT_MS,
  } = {}) {
    this.auth = auth
    this.fetch = fetch ?? globalThis.fetch
    this.version = version
    this.cachePath = typeof cachePath === 'string' && cachePath !== '' ? cachePath : undefined
    this.now = typeof now === 'function' ? now : Date.now
    this.prodBase = normalizeBase(baseURLs?.prodBase, API.prodBase)
    this.dailyBase = normalizeBase(baseURLs?.dailyBase, API.dailyBase)
    /** @type {{ catalog: object | null, quota: object | null }} */
    this.cache = { catalog: null, quota: null }
    /** @type {Promise<object> | null} */
    this.catalogPromise = null
    /** @type {Promise<object> | null} */
    this.quotaPromise = null
    /** @type {Promise<unknown>} */
    this.saveQueue = Promise.resolve()
    /** @type {Set<AbortController>} */
    this.controllers = new Set()
    this.generationHeadersTimeoutMs = Number.isFinite(generationHeadersTimeoutMs) && generationHeadersTimeoutMs >= 0
      ? generationHeadersTimeoutMs
      : GENERATION_HEADERS_TIMEOUT_MS
    this.generationIdleTimeoutMs = Number.isFinite(generationIdleTimeoutMs) && generationIdleTimeoutMs >= 0
      ? generationIdleTimeoutMs
      : GENERATION_IDLE_TIMEOUT_MS
    this.disposed = false
  }

  /** Load a persisted catalog/quota snapshot; corrupt files are ignored. */
  async init() {
    if (this.cachePath === undefined) return
    try {
      const raw = await readFile(this.cachePath, 'utf8')
      this.cache = parseCacheDocument(JSON.parse(raw))
    } catch {
      this.cache = { catalog: null, quota: null }
    }
  }

  /**
   * @param {unknown[]} list - base URLs.
   * @returns {string[]} unique bases preserving order.
   */
  _unique(list) {
    return [...new Set(list.filter(value => typeof value === 'string' && value !== ''))]
  }

  /** @returns {string[]} catalog bases (prod then daily). */
  _modelBases() {
    return this._unique([this.prodBase, this.dailyBase])
  }

  /** @returns {string[]} quota bases (daily then prod). */
  _quotaBases() {
    return this._unique([this.dailyBase, this.prodBase])
  }

  /** @returns {string} signed-in project id, or empty string. */
  _project() {
    try {
      const session = this.auth?.getSession?.()
      return typeof session?.project === 'string' ? session.project.trim() : ''
    } catch {
      return ''
    }
  }

  /** @returns {Promise<string>} Antigravity client version. */
  async _currentVersion() {
    try {
      const value = await this.version?.get?.()
      if (typeof value === 'string' && /^\d+\.\d+\.\d+$/.test(value)) return value
    } catch {
      // Use the floor below.
    }
    return FALLBACK_CLIENT_VERSION
  }

  /**
   * Snapshot the cache to disk atomically with mode 0600 (best effort).
   * @returns {Promise<void>} resolves after the write attempt.
   */
  _persist() {
    if (this.cachePath === undefined) return Promise.resolve()
    const run = async () => {
      const temp = `${this.cachePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
      try {
        await mkdir(dirname(this.cachePath), { recursive: true })
        const document = JSON.stringify({ version: 1, catalog: this.cache.catalog, quota: this.cache.quota }, null, 2)
        await writeFile(temp, `${document}\n`, { encoding: 'utf8', mode: 0o600 })
        await rename(temp, this.cachePath)
      } catch {
        try {
          await unlink(temp)
        } catch {
          // The temp file may never have been created.
        }
      }
    }
    const next = this.saveQueue.then(run, run)
    this.saveQueue = next.catch(() => {})
    return next
  }

  /**
   * Forget cached catalog/quota in memory and on disk.
   */
  clearCache() {
    this.cache = { catalog: null, quota: null }
    if (this.cachePath !== undefined) void this._persist()
  }

  /**
   * POST a JSON endpoint with a bounded timeout.
   * @param {string} url - request URL.
   * @param {{ token: string, body: object, accept?: string, long?: boolean, timeoutMs?: number }} options - request facts.
   * @returns {Promise<{ status: number, ok: boolean, headers: unknown, text: string, json: unknown }>} parsed response.
   */
  async _postJson(url, { token, body, accept = 'application/json', long = false, timeoutMs = JSON_TIMEOUT_MS }) {
    if (this.disposed) throw makeAbortError()
    const controller = new AbortController()
    this.controllers.add(controller)
    const timer = setTimeout(() => {
      try {
        controller.abort()
      } catch {
        // Nothing to abort.
      }
    }, timeoutMs)
    timer.unref?.()
    try {
      const version = await this._currentVersion()
      const headers = antigravityHeaders(version, { token, accept, long })
      const response = await this.fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body ?? {}),
        signal: controller.signal,
      })
      const text = await response.text().catch(() => '')
      let json = null
      if (text.trim() !== '') {
        try {
          json = JSON.parse(text)
        } catch {
          json = null
        }
      }
      const ok = response.ok === true || (response.status >= 200 && response.status < 300)
      return { status: response.status, ok, headers: response.headers, text, json }
    } catch (error) {
      if (this.disposed) {
        throw new UpstreamError({ kind: 'aborted', message: 'Gemini request was cancelled.', cause: error })
      }
      if (controller.signal.aborted) {
        throw new UpstreamError({ kind: 'transport', message: 'Gemini upstream timed out. Try again later.', cause: error })
      }
      throw error
    } finally {
      clearTimeout(timer)
      this.controllers.delete(controller)
    }
  }

  /**
   * @param {{ entries: object[], unavailable?: Record<string, string>, fetchedAt: number }} cache - cached catalog.
   * @param {{ stale: boolean, error?: { code: string, message: string } }} state - view state.
   * @returns {object} catalog view.
   */
  _catalogFromCache(cache, { stale, error }) {
    const built = buildCatalog(cache.entries)
    return {
      chat: built.chat,
      image: built.image,
      unavailable: { ...(cache.unavailable ?? {}), ...built.unavailable },
      fetchedAt: cache.fetchedAt,
      source: 'cache',
      stale,
      ...(error === undefined ? {} : { error }),
    }
  }

  /**
   * @param {unknown} error - failure.
   * @returns {object} catalog fallback/stale view.
   */
  _catalogFailure(error) {
    const info = errorInfo(error)
    if (this.cache.catalog !== null) return this._catalogFromCache(this.cache.catalog, { stale: true, error: info })
    const built = buildCatalog([])
    return {
      chat: built.chat,
      image: built.image,
      unavailable: built.unavailable,
      source: 'fallback',
      stale: false,
      error: info,
    }
  }

  /**
   * Fetch and cache the model catalog (single-flight).
   * @returns {Promise<object>} catalog view; never throws transport errors.
   */
  async _refreshCatalog() {
    let token
    try {
      token = await this.auth.getAccessToken()
    } catch (error) {
      if (isAbortError(error)) throw error
      return this._catalogFailure(error)
    }
    const project = this._project()
    const body = project !== '' ? { project } : {}
    let lastError
    for (const base of this._modelBases()) {
      let result
      try {
        result = await this._postJson(`${base}${API.fetchModelsPath}`, { token, body })
      } catch (error) {
        if (isAbortError(error)) throw error
        lastError = error instanceof UpstreamError
          ? error
          : new UpstreamError({ kind: 'transport', message: 'Could not reach Gemini. Check your internet connection or proxy in Settings → Gemini.', cause: error })
        continue
      }
      if (!result.ok) {
        lastError = classifyUpstreamError({ status: result.status, body: result.json ?? result.text, headers: result.headers, now: this.now() })
        continue
      }
      const parsed = parseAvailableModels(result.json)
      if (parsed.entries.length === 0) {
        lastError = new UpstreamError({ kind: 'empty', message: 'Gemini returned no available Gemini models for this account. Try again later.' })
        continue
      }
      const built = buildCatalog(parsed.entries)
      const unavailable = { ...parsed.unavailable, ...built.unavailable }
      const fetchedAt = this.now()
      this.cache.catalog = { entries: parsed.entries, unavailable: parsed.unavailable, fetchedAt }
      await this._persist()
      return { chat: built.chat, image: built.image, unavailable, fetchedAt, source: 'live', stale: false }
    }
    return this._catalogFailure(lastError ?? new UpstreamError({ kind: 'other', message: 'Gemini model catalog lookup failed. Try again later.' }))
  }

  /**
   * Current model catalog, using cache or fallback rather than throwing.
   * @param {{ force?: boolean, signal?: AbortSignal }} [options] - refresh options.
   * @returns {Promise<{ chat: object[], image: object[], unavailable: Record<string, string>, fetchedAt?: number, source: 'live' | 'cache' | 'fallback', stale: boolean, error?: { code: string, message: string } }>} catalog.
   */
  async getCatalog({ force = false, signal } = {}) {
    let loggedIn = false
    try {
      loggedIn = this.auth?.isLoggedIn?.() === true
    } catch {
      loggedIn = false
    }
    if (!loggedIn) {
      const built = buildCatalog([])
      return { chat: built.chat, image: built.image, unavailable: built.unavailable, source: 'fallback', stale: false }
    }
    if (signal?.aborted) throw makeAbortError()
    const now = this.now()
    if (!force && this.cache.catalog !== null && now - this.cache.catalog.fetchedAt < CATALOG_TTL_MS) {
      return this._catalogFromCache(this.cache.catalog, { stale: false })
    }
    if (this.catalogPromise === null) {
      this.catalogPromise = this._refreshCatalog().finally(() => {
        this.catalogPromise = null
      })
    }
    try {
      return await waitWithSignal(this.catalogPromise, signal)
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw makeAbortError()
      return this._catalogFailure(error)
    }
  }

  /**
   * @param {unknown} error - failure.
   * @returns {never | object} throws when no cache exists.
   */
  _quotaFailure(error) {
    const authError = error instanceof AuthError
    if (this.cache.quota !== null) {
      return {
        groups: cloneGroups(this.cache.quota.groups),
        fetchedAt: this.cache.quota.fetchedAt,
        source: 'cache',
        stale: true,
        error: errorInfo(error),
      }
    }
    if (authError || error instanceof UpstreamError) throw error
    throw new UpstreamError({
      kind: 'transport',
      message: 'Could not read Gemini quota. Check your internet connection or proxy in Settings → Gemini, then try again.',
      cause: error,
    })
  }

  /**
   * Fetch and cache quota (single-flight): summary first, then per-model fallback.
   * @returns {Promise<object>} quota view.
   */
  async _refreshQuota() {
    let token
    try {
      token = await this.auth.getAccessToken()
    } catch (error) {
      if (isAbortError(error)) throw error
      return this._quotaFailure(error)
    }
    const project = this._project()
    const body = project !== '' ? { project } : {}
    /** @type {Array<Error>} */
    const errors = []

    for (const base of this._quotaBases()) {
      let result
      try {
        result = await this._postJson(`${base}${API.quotaSummaryPath}`, { token, body })
      } catch (error) {
        if (isAbortError(error)) throw error
        errors.push(error instanceof UpstreamError
          ? error
          : new UpstreamError({ kind: 'transport', message: 'Could not reach Gemini. Check your internet connection or proxy in Settings → Gemini.', cause: error }))
        continue
      }
      if (!result.ok) {
        errors.push(classifyUpstreamError({ status: result.status, body: result.json ?? result.text, headers: result.headers, now: this.now() }))
        continue
      }
      const parsed = parseQuotaSummary(result.json)
      if (parsed === null) {
        errors.push(new UpstreamError({ kind: 'empty', message: 'Gemini returned no readable quota summary.' }))
        continue
      }
      const fetchedAt = this.now()
      this.cache.quota = { groups: parsed.groups, fetchedAt }
      await this._persist()
      return { groups: cloneGroups(parsed.groups), fetchedAt, source: 'summary', stale: false }
    }

    for (const base of this._quotaBases()) {
      let result
      try {
        result = await this._postJson(`${base}${API.quotaPath}`, { token, body })
      } catch (error) {
        if (isAbortError(error)) throw error
        errors.push(error instanceof UpstreamError
          ? error
          : new UpstreamError({ kind: 'transport', message: 'Could not reach Gemini. Check your internet connection or proxy in Settings → Gemini.', cause: error }))
        continue
      }
      if (!result.ok) {
        errors.push(classifyUpstreamError({ status: result.status, body: result.json ?? result.text, headers: result.headers, now: this.now() }))
        continue
      }
      const parsed = parseModelQuota(result.json)
      if (parsed === null) {
        errors.push(new UpstreamError({ kind: 'empty', message: 'Gemini returned no readable per-model quota data.' }))
        continue
      }
      const fetchedAt = this.now()
      this.cache.quota = { groups: parsed.groups, fetchedAt }
      await this._persist()
      return { groups: cloneGroups(parsed.groups), fetchedAt, source: 'models', stale: false }
    }

    const last = errors.length > 0 ? errors[errors.length - 1] : new UpstreamError({ kind: 'other', message: 'Gemini quota lookup failed. Try again later.' })
    if (!(last instanceof UpstreamError) || !(last.retryAfterMs > 0)) {
      const retry = errors.find(error => error && error.retryAfterMs > 0)?.retryAfterMs
      if (retry !== undefined && last instanceof UpstreamError) last.retryAfterMs = retry
    }
    return this._quotaFailure(last)
  }

  /**
   * Current subscription quota.
   *
   * Returns null when signed out, fresh/stale cache when available, and throws
   * only when no readable quota exists (or the caller aborts).
   * @param {{ force?: boolean, signal?: AbortSignal }} [options] - refresh options.
   * @returns {Promise<{ groups: object[], fetchedAt: number, source: 'summary' | 'models' | 'cache', stale: boolean, error?: { code: string, message: string } } | null>} quota.
   */
  async getQuota({ force = false, signal } = {}) {
    let loggedIn = false
    try {
      loggedIn = this.auth?.isLoggedIn?.() === true
    } catch {
      loggedIn = false
    }
    if (!loggedIn) return null
    if (signal?.aborted) throw makeAbortError()
    const now = this.now()
    if (!force && this.cache.quota !== null && now - this.cache.quota.fetchedAt < QUOTA_TTL_MS) {
      return {
        groups: cloneGroups(this.cache.quota.groups),
        fetchedAt: this.cache.quota.fetchedAt,
        source: 'cache',
        stale: false,
      }
    }
    if (this.quotaPromise === null) {
      this.quotaPromise = this._refreshQuota().finally(() => {
        this.quotaPromise = null
      })
    }
    try {
      return await waitWithSignal(this.quotaPromise, signal)
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) throw makeAbortError()
      throw error
    }
  }

  /**
   * Shared generation request: token, headers, one 401 retry after a forced refresh.
   * @param {object} envelope - request envelope.
   * @param {{ model?: string, signal?: AbortSignal }} options - wire model and cancellation.
   * @returns {Promise<Response>} successful streaming response.
   */
  async _generationRequest(envelope, { model, signal } = {}) {
    const wireModel = typeof model === 'string' && model !== '' ? model
      : typeof envelope?.model === 'string' ? envelope.model : ''
    const sessionId = typeof envelope?.request?.sessionId === 'string' && envelope.request.sessionId !== ''
      ? envelope.request.sessionId
      : undefined
    const url = `${this.dailyBase}${API.streamPath}`
    const body = JSON.stringify(envelope ?? {})
    const headersTimeoutMs = this.generationHeadersTimeoutMs
    const idleTimeoutMs = this.generationIdleTimeoutMs
    const timeoutError = (message) => new UpstreamError({
      kind: 'transport',
      message,
      ...(wireModel !== '' ? { model: wireModel } : {}),
    })
    const abortedError = () => new UpstreamError({
      kind: 'aborted',
      message: 'Gemini request was cancelled.',
      ...(wireModel !== '' ? { model: wireModel } : {}),
    })

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (signal?.aborted || this.disposed) throw abortedError()
      let token
      try {
        token = await this.auth.getAccessToken({ force: attempt > 1 })
      } catch (error) {
        if (signal?.aborted || isAbortError(error)) throw abortedError()
        throw error
      }
      if (signal?.aborted || this.disposed) throw abortedError()
      const version = await this._currentVersion()
      const headers = antigravityHeaders(version, { token, accept: 'text/event-stream', ...(sessionId !== undefined ? { sessionId } : {}) })

      const controller = new AbortController()
      this.controllers.add(controller)
      let callerAborted = false
      const onCallerAbort = () => {
        callerAborted = true
        try {
          controller.abort()
        } catch {
          // Nothing to abort.
        }
      }
      if (signal !== undefined) {
        if (signal.aborted) {
          this.controllers.delete(controller)
          throw abortedError()
        }
        signal.addEventListener('abort', onCallerAbort, { once: true })
      }
      let cleaned = false
      let headersTimer
      let idleTimer
      const cleanup = () => {
        if (cleaned) return
        cleaned = true
        if (headersTimer !== undefined) clearTimeout(headersTimer)
        if (idleTimer !== undefined) clearTimeout(idleTimer)
        this.controllers.delete(controller)
        signal?.removeEventListener('abort', onCallerAbort)
      }
      const abortWith = (reason) => {
        try {
          if (!controller.signal.aborted) controller.abort(reason)
        } catch {
          // The signal may already be aborted.
        }
      }
      if (headersTimeoutMs > 0) {
        headersTimer = setTimeout(() => {
          abortWith(timeoutError('Gemini did not start responding in time. Check your network or proxy in Settings → Gemini, then try again.'))
        }, headersTimeoutMs)
        headersTimer.unref?.()
      }

      let response
      try {
        response = await this.fetch(url, { method: 'POST', headers, body, signal: controller.signal })
      } catch (error) {
        cleanup()
        if (this.disposed) throw abortedError()
        if (signal?.aborted || callerAborted || isAbortError(error)) throw abortedError()
        if (error instanceof UpstreamError) throw error
        throw new UpstreamError({
          kind: 'transport',
          message: 'Could not reach Gemini. Check your internet connection or proxy in Settings → Gemini.',
          ...(wireModel !== '' ? { model: wireModel } : {}),
          cause: error,
        })
      }
      if (headersTimer !== undefined) {
        clearTimeout(headersTimer)
        headersTimer = undefined
      }

      if (response.status === 401 && attempt === 1) {
        await response.text().catch(() => '')
        cleanup()
        continue
      }
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        cleanup()
        throw classifyUpstreamError({
          status: response.status,
          body: text,
          headers: response.headers,
          ...(wireModel !== '' ? { model: wireModel } : {}),
          now: this.now(),
        })
      }
      if (this.disposed) {
        cleanup()
        throw abortedError()
      }
      if (response.body === null || response.body === undefined) {
        cleanup()
        return response
      }

      const reader = response.body.getReader()
      let touch = () => {}
      if (idleTimeoutMs > 0) {
        touch = () => {
          if (idleTimer !== undefined) clearTimeout(idleTimer)
          idleTimer = setTimeout(() => {
            abortWith(timeoutError('Gemini stopped sending data for too long. Check your network or proxy in Settings → Gemini, then try again.'))
          }, idleTimeoutMs)
          idleTimer.unref?.()
        }
        touch()
      }
      const wrappedBody = new ReadableStream({
        async pull(streamController) {
          try {
            const { done, value } = await reader.read()
            if (done) {
              cleanup()
              streamController.close()
              return
            }
            touch()
            streamController.enqueue(value)
          } catch (error) {
            cleanup()
            streamController.error(error)
          }
        },
        async cancel(reason) {
          cleanup()
          try {
            await reader.cancel(reason)
          } catch {
            // The underlying stream may already be closed.
          }
        },
      }, { highWaterMark: 1 })
      return new Response(wrappedBody, { status: response.status, statusText: response.statusText, headers: response.headers })
    }
    throw new UpstreamError({
      kind: 'auth',
      message: 'Gemini rejected the saved Google sign-in. Sign in again in Settings → Gemini.',
      ...(wireModel !== '' ? { model: wireModel } : {}),
    })
  }

  /**
   * Open a chat SSE stream.
   * @param {object} envelope - chat envelope from `buildChatEnvelope`.
   * @param {{ model?: string, signal?: AbortSignal }} options - wire model and cancellation.
   * @returns {Promise<Response>} streaming response.
   */
  async streamChat(envelope, { model, signal } = {}) {
    return this._generationRequest(envelope, { model, signal })
  }

  /**
   * Run an image-generation request and collect images/texts.
   * @param {{ prompt: string, model?: string, referenceImages?: unknown[], aspectRatio?: string, imageSize?: string, sessionId?: string, signal?: AbortSignal }} input - image request.
   * @returns {Promise<{ images: Array<{ mediaType: string, dataBase64: string }>, texts: string[], text: string, model: string }>} result.
   */
  async generateImages({ prompt, model, referenceImages, aspectRatio, imageSize, sessionId, signal } = {}) {
    const imageModel = typeof model === 'string' && model !== '' ? model : DEFAULT_IMAGE_MODEL
    const project = this._project()
    const envelope = buildImageEnvelope({
      model: imageModel,
      project,
      prompt,
      referenceImages,
      aspectRatio,
      imageSize,
      sessionId,
      now: this.now,
    })
    const response = await this._generationRequest(envelope, { model: imageModel, signal })

    const images = []
    const seen = new Set()
    const texts = []
    let blockedReason

    const addParts = (parts) => {
      for (const image of parts.images) {
        const key = `${image.mediaType}\u0000${image.dataBase64}`
        if (seen.has(key)) continue
        seen.add(key)
        images.push(image)
      }
      for (const text of parts.texts) texts.push(text)
      if (blockedReason === undefined && typeof parts.blockedReason === 'string' && parts.blockedReason !== '') blockedReason = parts.blockedReason
    }

    const handlePayload = (payload) => {
      if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
        const record = /** @type {Record<string, unknown>} */ (payload)
        const wrappedError = record.response && typeof record.response === 'object' && !Array.isArray(record.response)
          ? /** @type {Record<string, unknown>} */ (record.response).error
          : undefined
        if ((record.error !== undefined && record.error !== null) || (wrappedError !== undefined && wrappedError !== null)) {
          throw classifyUpstreamError({ body: payload, model: imageModel, now: this.now() })
        }
      }
      if (Array.isArray(payload)) {
        for (const item of payload) handlePayload(item)
        return
      }
      addParts(extractImageParts(payload))
    }

    const consumeSse = async (stream) => {
      for await (const frame of parseSseStream(stream)) {
        const data = frame.data.trim()
        if (data === '' || data === '[DONE]') continue
        let payload
        try {
          payload = JSON.parse(data)
        } catch {
          if (frame.event === 'error') {
            throw classifyUpstreamError({ body: frame.data, model: imageModel, now: this.now() })
          }
          continue
        }
        handlePayload(payload)
      }
    }

    const contentType = (typeof response.headers?.get === 'function' ? response.headers.get('content-type') : '')?.toLowerCase() ?? ''
    if (contentType.includes('text/event-stream')) {
      await consumeSse(response.body ?? response)
    } else {
      const text = await response.text().catch(() => '')
      let parsed
      let parsedOk = false
      try {
        parsed = JSON.parse(text)
        parsedOk = true
      } catch {
        parsedOk = false
      }
      if (parsedOk) {
        handlePayload(parsed)
      } else if (text.trim() !== '') {
        await consumeSse(text)
      }
    }

    if (images.length === 0) {
      if (blockedReason !== undefined) {
        throw new UpstreamError({
          kind: 'content',
          message: `Gemini refused the image request (${blockedReason}). Try a different prompt or image model.`,
          upstreamReason: blockedReason,
          model: imageModel,
        })
      }
      const joined = texts.join('').trim()
      if (joined !== '') {
        const excerpt = joined.length > 240 ? `${joined.slice(0, 237)}...` : joined
        throw new UpstreamError({
          kind: 'empty',
          message: `Gemini returned no image; the model responded: ${excerpt}`,
          model: imageModel,
        })
      }
      throw new UpstreamError({
        kind: 'empty',
        message: 'Gemini returned no image. Try a more specific prompt or another image model.',
        model: imageModel,
      })
    }

    return { images, texts, text: texts.join(''), model: imageModel }
  }

  /**
   * Warm catalog and quota after a successful sign-in; quota failures are ignored.
   * @param {{ signal?: AbortSignal }} [options] - cancellation.
   * @returns {Promise<void>} resolves when attempts finish.
   */
  async refreshAfterLogin({ signal } = {}) {
    // Catalog and quota are independent; warm them together so a slow quota
    // endpoint cannot delay model availability and vice versa.
    await Promise.allSettled([
      this.getCatalog({ force: true, signal }).catch((error) => {
        if (signal?.aborted || isAbortError(error)) throw error
        return undefined
      }),
      this.getQuota({ force: true, signal }).catch((error) => {
        if (signal?.aborted || isAbortError(error)) throw error
        return undefined
      }),
    ])
    if (signal?.aborted) throw makeAbortError()
    await this._persist()
  }

  /** Stop accepting new work and drop cached state references. */
  dispose() {
    this.disposed = true
    const reason = new UpstreamError({ kind: 'aborted', message: 'Gemini request was cancelled.' })
    for (const controller of [...this.controllers]) {
      try {
        controller.abort(reason)
      } catch {
        // Nothing to abort.
      }
    }
    this.controllers.clear()
  }
}
