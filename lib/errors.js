/**
 * Failure taxonomy, secret redaction, and Google error parsing for the Gemini
 * subscription plugin.
 *
 * This module is pure: no I/O and no DSH imports. The adapter converts
 * `UpstreamError`/`AuthError` into `LlmError` through `toLlmFailure`; routes
 * surface the same `message`/`code` pairs to the browser.
 */

import { DEFAULT_IMAGE_MODEL } from './constants.js'

/** Upstream failure kinds understood by the adapter, routes and image tool. */
const UPSTREAM_KINDS = new Set([
  'auth', 'reauth', 'quota', 'rate', 'model', 'invalid', 'server', 'transport',
  'aborted', 'content', 'validation', 'empty', 'other',
])

/** Auth failure codes understood by the routes and settings UI. */
const AUTH_CODES = new Set([
  'not_logged_in', 'reauth_required', 'refresh_failed', 'login_failed', 'invalid_callback',
  'state_mismatch', 'oauth_error', 'port_busy', 'disposed',
])

/** Human-readable fallback for every `AuthError` code. */
const AUTH_CODE_MESSAGES = Object.freeze({
  not_logged_in: 'Not signed in to Gemini. Sign in with Google in Settings → Gemini.',
  reauth_required: 'Your Google sign-in for Gemini is no longer valid. Sign in again in Settings → Gemini.',
  refresh_failed: 'Could not refresh the Google sign-in for Gemini. Check your network or proxy, then try again; if it persists, sign in again in Settings → Gemini.',
  login_failed: 'Google sign-in could not be completed. Try again in Settings → Gemini.',
  invalid_callback: 'The pasted callback URL is not valid. Copy the full URL from the browser address bar and try again.',
  state_mismatch: 'The callback does not match the current sign-in attempt. Start sign-in again in Settings → Gemini.',
  oauth_error: 'Google declined the sign-in. Start again in Settings → Gemini.',
  port_busy: 'The local sign-in callback port is unavailable. Paste the full callback URL into Settings → Gemini instead.',
  disposed: 'The Gemini plugin is shutting down.',
})

/** Finish reasons that mean the model refused to answer. */
const SAFETY_FINISH_REASONS = new Set([
  'SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII',
  'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT', 'IMAGE_RECITATION',
])

/** Image-model id pattern (kept local so this module never imports protocol.js). */
const IMAGE_MODEL_RE = /image|imagen|nano-banana/i

/** Retryable auth/service reason fragments that mean the saved sign-in is dead. */
const REAUTH_REASON_RE = /INVALID_GRANT|TOKEN_REVOKED|REFRESH_TOKEN|UNAUTHORIZED_CLIENT|INVALID_CLIENT|INVALID_RAPT|UNAUTHENTICATED|ACCOUNT_DISABLED|USER_DISABLED|ACCOUNT_SUSPENDED|SERVICE_SUSPENDED|CONSUMER_INVALID|AUTH_FAILED|ACCESS_TOKEN_EXPIRED/i

/** Rate-limit wording that is actually a request-rate limit, not quota. */
const RATE_WORDING_RE = /rate[\s_-]?limit|too many requests|per[\s_-]?minute|requests? per|throttl|requestsperminute/i

/** Quota-exhaustion wording (generic "resource exhausted" is rate limiting unless a long wait is given). */
const QUOTA_WORDING_RE = /monthly|weekly|5[\s-]?h(?:our)?\b|five[\s-]?hour|daily|quota|usage limit|plan limit|rolling window|limit (?:has been )?reached|resets? (?:at|in)/i

/** Safety refusal wording in a Google error message. */
const SAFETY_WORDING_RE = /safety|blocked|prohibited|recitation|policy|content[_\s]filter|flagged|harmful/i

/**
 * Upstream (Gemini/Code Assist) failure with a normalized kind.
 *
 * Accepts either `new UpstreamError({ kind, message, ... })` or
 * `new UpstreamError(message, { kind, ... })`.
 */
export class UpstreamError extends Error {
  /**
   * @param {string | { kind?: string, message?: string, status?: number, retryAfterMs?: number,
   *   validationUrl?: string, upstreamReason?: string, model?: string, cause?: unknown }} messageOrOptions - message or options.
   * @param {object | string} [options] - options when the first argument is a message.
   */
  constructor(messageOrOptions, options = {}) {
    let message = 'Gemini request failed.'
    let opts = {}
    if (typeof messageOrOptions === 'object' && messageOrOptions !== null && !(messageOrOptions instanceof Error)) {
      opts = { ...messageOrOptions, ...(typeof options === 'object' && options !== null ? options : {}) }
      if (typeof opts.message === 'string' && opts.message !== '') message = opts.message
    } else {
      opts = typeof options === 'string' ? { kind: options } : (options ?? {})
      if (typeof messageOrOptions === 'string' && messageOrOptions !== '') message = messageOrOptions
      else if (typeof opts.message === 'string' && opts.message !== '') message = opts.message
    }
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause })
    this.name = 'UpstreamError'
    /** @type {string} normalized failure kind. */
    this.kind = UPSTREAM_KINDS.has(opts.kind) ? opts.kind : 'other'
    if (Number.isInteger(opts.status) && opts.status >= 100 && opts.status <= 599) this.status = opts.status
    if (typeof opts.retryAfterMs === 'number' && Number.isFinite(opts.retryAfterMs) && opts.retryAfterMs > 0) this.retryAfterMs = opts.retryAfterMs
    if (typeof opts.validationUrl === 'string' && opts.validationUrl !== '') this.validationUrl = opts.validationUrl
    if (typeof opts.upstreamReason === 'string' && opts.upstreamReason !== '') this.upstreamReason = opts.upstreamReason
    if (typeof opts.model === 'string' && opts.model !== '') this.model = opts.model
  }
}

/**
 * OAuth/session failure with a stable machine code.
 *
 * Accepts `new AuthError(code, message, options)` or `new AuthError(message, code, options)`;
 * a missing message falls back to the controlled default for the code.
 */
export class AuthError extends Error {
  /**
   * @param {string} codeOrMessage - error code or message.
   * @param {string | object} [messageOrCode] - message (when code is first) or code.
   * @param {{ status?: number, retryAfterMs?: number, cause?: unknown }} [options] - optional facts.
   */
  constructor(codeOrMessage, messageOrCode, options = {}) {
    let code = 'login_failed'
    let message = ''
    let opts = {}
    const first = typeof codeOrMessage === 'string' ? codeOrMessage : ''
    const second = typeof messageOrCode === 'string' ? messageOrCode : ''
    if (AUTH_CODES.has(first)) {
      code = first
      message = second
      opts = typeof messageOrCode === 'object' && messageOrCode !== null ? messageOrCode : (options ?? {})
    } else if (AUTH_CODES.has(second)) {
      code = second
      message = first
      opts = typeof messageOrCode === 'object' && messageOrCode !== null ? messageOrCode : (options ?? {})
    } else {
      code = 'login_failed'
      message = first || second
      opts = typeof messageOrCode === 'object' && messageOrCode !== null ? messageOrCode : (options ?? {})
    }
    super(message !== '' ? message : (AUTH_CODE_MESSAGES[code] ?? 'Gemini sign-in failed.'), opts.cause === undefined ? undefined : { cause: opts.cause })
    this.name = 'AuthError'
    /** @type {string} stable failure code. */
    this.code = code
    if (Number.isInteger(opts.status) && opts.status >= 100 && opts.status <= 599) this.status = opts.status
    if (typeof opts.retryAfterMs === 'number' && Number.isFinite(opts.retryAfterMs) && opts.retryAfterMs > 0) this.retryAfterMs = opts.retryAfterMs
  }
}

/**
 * Redact bearer tokens, OAuth codes/tokens, client secrets, URL userinfo and
 * control characters from a diagnostic string.
 * @param {unknown} text - candidate message.
 * @param {string[]} [extraSecrets] - exact secret values to remove (e.g. the current access token).
 * @returns {string} bounded, redacted single-line text.
 */
export function redactSecrets(text, extraSecrets = []) {
  let out = typeof text === 'string' ? text : text === undefined || text === null ? '' : String(text)
  if (Array.isArray(extraSecrets)) {
    const secrets = extraSecrets
      .filter(value => typeof value === 'string' && value.length >= 4)
      .sort((a, b) => b.length - a.length)
    for (const secret of secrets) out = out.split(secret).join('[redacted]')
  }
  out = out
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\bya29\.[A-Za-z0-9._-]+/g, '[redacted]')
    .replace(/\b1\/\/[A-Za-z0-9._-]+/g, '[redacted]')
    .replace(/GOCSPX-[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/([?&](?:code|state|access_token|refresh_token|id_token|token|client_secret)=)[^&\s"'<>]+/gi, '$1[redacted]')
    .replace(/((?:access_token|refresh_token|id_token|client_secret|code_verifier|code)"?\s*[:=]\s*"?)[^\s"'&,}]+/gi, '$1[redacted]')
    .replace(/(\b(?:https?:\/\/))[^/\s@]+@/gi, '$1')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  return out.length > 400 ? `${out.slice(0, 397)}...` : out
}

/**
 * Parse a protobuf Duration (`"60s"`, `"0.5s"`, `{ seconds: "60" }`) or millisecond value.
 * @param {unknown} value - duration candidate.
 * @returns {number | undefined} duration in milliseconds.
 */
function parseDurationMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.round(value * 1000)
  if (typeof value === 'string') {
    const trimmed = value.trim()
    const ms = /^(\d+(?:\.\d+)?)ms$/i.exec(trimmed)
    if (ms) return Math.round(Number(ms[1]))
    const seconds = /^(\d+(?:\.\d+)?)s$/i.exec(trimmed)
    if (seconds) return Math.round(Number(seconds[1]) * 1000)
    const plain = /^\d+(?:\.\d+)?$/.exec(trimmed)
    if (plain) return Math.round(Number(plain[0]) * 1000)
    return undefined
  }
  if (value && typeof value === 'object') {
    const seconds = Number(value.seconds ?? value.secs ?? 0)
    const nanos = Number(value.nanos ?? 0)
    if (Number.isFinite(seconds) && Number.isFinite(nanos)) {
      const total = Math.round(seconds * 1000 + nanos / 1_000_000)
      return total > 0 ? total : undefined
    }
  }
  return undefined
}

/**
 * Extract a retry delay from Google error details or message text.
 * @param {unknown} parsed - parsed Google error object.
 * @param {string} text - raw response/body text.
 * @param {number} [now] - current epoch ms for absolute timestamps.
 * @returns {number | undefined} positive delay in milliseconds.
 */
function extractRetryAfterMs(parsed, text, now) {
  const details = Array.isArray(parsed?.details) ? parsed.details : []
  for (const detail of details) {
    if (!detail || typeof detail !== 'object') continue
    const type = typeof detail['@type'] === 'string' ? detail['@type'] : ''
    if (/retryinfo/i.test(type) || detail.retryDelay !== undefined || detail.retry_delay !== undefined) {
      const ms = parseDurationMs(detail.retryDelay ?? detail.retry_delay)
      if (ms !== undefined) return ms
    }
    const metadata = detail.metadata && typeof detail.metadata === 'object' ? detail.metadata : undefined
    if (metadata !== undefined) {
      for (const key of ['quotaResetDelay', 'quota_reset_delay', 'retryDelay', 'retry_delay']) {
        const ms = parseDurationMs(metadata[key])
        if (ms !== undefined) return ms
      }
      const resetTimestamp = metadata.quotaResetTimeStamp ?? metadata.quota_reset_timestamp
      if (typeof resetTimestamp === 'string') {
        const at = Date.parse(resetTimestamp)
        if (Number.isFinite(at) && at > (now ?? Date.now())) return at - (now ?? Date.now())
      }
    }
  }
  const source = `${parsed?.message ?? ''} ${typeof text === 'string' ? text : ''}`
  if (source.trim() === '') return undefined
  const delay = /(?:quotaResetDelay|retryDelay|retry_after)[^\d]{0,12}(\d+(?:\.\d+)?)\s*(ms|s)\b/i.exec(source)
  if (delay) {
    const amount = Number(delay[1])
    return Math.round(delay[2].toLowerCase() === 'ms' ? amount : amount * 1000)
  }
  const quota = /quotaResetDelay[:\s"]+(\d+(?:\.\d+)?)(ms|s)/i.exec(source)
  if (quota) {
    const amount = Number(quota[1])
    return Math.round(quota[2].toLowerCase() === 'ms' ? amount : amount * 1000)
  }
  const timestamp = /quotaResetTimeStamp[:\s"]+(\d{4}-\d{2}-\d{2}T[\d:.]+Z?)/i.exec(source)
  if (timestamp) {
    const at = Date.parse(timestamp[1])
    const current = now ?? Date.now()
    if (Number.isFinite(at) && at > current) return at - current
  }
  const seconds = /retry\s+(?:after\s+)?(\d+)\s*(?:sec|seconds?)\b/i.exec(source)
  if (seconds) return Number(seconds[1]) * 1000
  const duration = /(\d+)h(\d+)m(\d+)s|(\d+)m(\d+)s/.exec(source)
  if (duration) {
    if (duration[1] !== undefined) {
      return ((Number(duration[1]) * 3600) + (Number(duration[2]) * 60) + Number(duration[3])) * 1000
    }
    return (Number(duration[4]) * 60 + Number(duration[5])) * 1000
  }
  return undefined
}

/**
 * Locate the Google error object inside a response body, accepting bare
 * `{error}`, `{response:{error}}`, OAuth `{error, error_description}` and arrays.
 * @param {unknown} value - parsed JSON or raw text.
 * @returns {{ error: unknown, root: unknown }} located error and root.
 */
function locateError(value) {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = locateError(item)
      if (found.error !== undefined && found.error !== null) return found
    }
    return { error: undefined, root: value }
  }
  if (!value || typeof value !== 'object') return { error: undefined, root: value }
  const record = /** @type {Record<string, unknown>} */ (value)
  if (record.error !== undefined && record.error !== null) return { error: record.error, root: record }
  if (record.response && typeof record.response === 'object') {
    const inner = locateError(record.response)
    if (inner.error !== undefined && inner.error !== null) return { error: inner.error, root: record }
  }
  return { error: undefined, root: record }
}

/**
 * Parse a Google/OAuth error body into normalized fields.
 * @param {unknown} bodyText - raw response text or already-parsed JSON value.
 * @returns {{ status?: number, message: string, reason?: string, validationUrl?: string, retryAfterMs?: number, raw?: unknown }} parsed facts.
 */
export function parseGoogleError(bodyText) {
  let parsed
  let rawText = ''
  if (typeof bodyText === 'string') {
    rawText = bodyText
    const trimmed = bodyText.trim()
    if (trimmed !== '') {
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        parsed = undefined
      }
    }
  } else if (bodyText !== undefined && bodyText !== null) {
    parsed = bodyText
  }

  if (parsed === undefined) {
    const message = redactSecrets(rawText)
    return { message }
  }

  const located = locateError(parsed)
  const root = located.root
  const error = located.error
  const out = { message: '', raw: parsed }
  if (typeof error === 'string') {
    // OAuth errors: { error: 'invalid_grant', error_description: 'Token has been revoked' }
    const rootRecord = root && typeof root === 'object' ? /** @type {Record<string, unknown>} */ (root) : {}
    const description = typeof rootRecord.error_description === 'string' ? rootRecord.error_description : ''
    out.message = redactSecrets(description !== '' ? `${error}: ${description}` : error)
    out.reason = error
    const retry = extractRetryAfterMs({ message: out.message }, rawText)
    if (retry !== undefined) out.retryAfterMs = retry
    return out
  }

  if (!error || typeof error !== 'object') {
    // Bare error-like object (`{code, message, status, details}`) or unrecognized JSON.
    const bare = root && typeof root === 'object' ? /** @type {Record<string, unknown>} */ (root) : undefined
    if (bare && (bare.message !== undefined || bare.details !== undefined || bare.code !== undefined)) {
      Object.assign(out, parseErrorObject(bare, rawText))
      return out
    }
    out.message = ''
    return out
  }

  const errorRecord = /** @type {Record<string, unknown>} */ (error)
  Object.assign(out, parseErrorObject(errorRecord, rawText))
  const numericCode = typeof errorRecord.code === 'number' ? errorRecord.code : undefined
  if (numericCode !== undefined && Number.isInteger(numericCode) && numericCode >= 100 && numericCode <= 599) out.status = numericCode
  return out
}

/**
 * @param {Record<string, unknown>} errorRecord - Google error object.
 * @param {string} rawText - original response text.
 * @returns {object} normalized error fields.
 */
function parseErrorObject(errorRecord, rawText) {
  const out = {}
  const details = Array.isArray(errorRecord.details) ? errorRecord.details : []
  let reason
  let validationUrl
  let retryAfterMs

  for (const detail of details) {
    if (!detail || typeof detail !== 'object') continue
    const entry = /** @type {Record<string, unknown>} */ (detail)
    const metadata = entry.metadata && typeof entry.metadata === 'object' ? /** @type {Record<string, unknown>} */ (entry.metadata) : undefined
    if (metadata !== undefined) {
      for (const key of ['validation_url', 'validationUrl']) {
        if (typeof metadata[key] === 'string' && metadata[key] !== '' && validationUrl === undefined) validationUrl = metadata[key]
      }
    }
    if (validationUrl === undefined && typeof entry.validation_url === 'string' && entry.validation_url !== '') {
      validationUrl = entry.validation_url
    }
    const type = typeof entry['@type'] === 'string' ? entry['@type'] : ''
    if (/retryinfo/i.test(type) || entry.retryDelay !== undefined || entry.retry_delay !== undefined) {
      const ms = parseDurationMs(entry.retryDelay ?? entry.retry_delay)
      if (ms !== undefined && retryAfterMs === undefined) retryAfterMs = ms
    }
    if (typeof entry.reason === 'string' && entry.reason !== '' && reason === undefined) reason = entry.reason
    if (metadata !== undefined && retryAfterMs === undefined) {
      for (const key of ['quotaResetDelay', 'quota_reset_delay', 'retryDelay', 'retry_delay']) {
        const ms = parseDurationMs(metadata[key])
        if (ms !== undefined) {
          retryAfterMs = ms
          break
        }
      }
    }
  }

  const statusText = typeof errorRecord.status === 'string' ? errorRecord.status : ''
  if (reason === undefined && statusText !== '') reason = statusText
  if (reason === undefined) {
    const code = errorRecord.code
    if (typeof code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(code)) reason = code
  }

  const retryShallow = parseDurationMs(errorRecord.retryDelay ?? errorRecord.retry_delay)
  if (retryAfterMs === undefined && retryShallow !== undefined) retryAfterMs = retryShallow

  if (validationUrl === undefined) {
    const messageText = typeof errorRecord.message === 'string' ? errorRecord.message : ''
    const match = /https:\/\/accounts\.google\.com\/signin\/continue\?[^\s"'\\]+/.exec(messageText)
    if (match) validationUrl = match[0].replace(/[,.)}>\]]+$/, '')
  }

  if (validationUrl === undefined) {
    const match = /https:\/\/accounts\.google\.com\/signin\/continue\?[^\s"'\\]+/.exec(rawText)
    if (match) validationUrl = match[0].replace(/[,.)}>\]]+$/, '')
  }

  const retryText = extractRetryAfterMs({
    message: typeof errorRecord.message === 'string' ? errorRecord.message : '',
    details,
  }, rawText)
  if (retryAfterMs === undefined && retryText !== undefined) retryAfterMs = retryText

  const rawMessage = typeof errorRecord.message === 'string' && errorRecord.message !== ''
    ? errorRecord.message
    : typeof errorRecord.error_description === 'string'
      ? errorRecord.error_description
      : ''
  out.message = redactSecrets(rawMessage)
  if (reason !== undefined) out.reason = reason
  if (validationUrl !== undefined) out.validationUrl = validationUrl
  if (retryAfterMs !== undefined && retryAfterMs > 0) out.retryAfterMs = retryAfterMs
  return out
}

/**
 * Read one response header from a `Headers` instance or a plain record.
 * @param {unknown} headers - response headers.
 * @param {string} name - header name, case-insensitive.
 * @returns {string | undefined} header value.
 */
function headerValue(headers, name) {
  if (!headers) return undefined
  if (typeof headers.get === 'function') {
    try {
      const value = headers.get(name)
      if (typeof value === 'string' && value !== '') return value
    } catch {
      // Fall through to plain-record lookup.
    }
  }
  if (typeof headers === 'object') {
    const wanted = name.toLowerCase()
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === wanted && value !== undefined && value !== null) {
        const first = Array.isArray(value) ? value[0] : value
        if (typeof first === 'string' && first !== '') return first
        if (typeof first === 'number') return String(first)
      }
    }
  }
  return undefined
}

/**
 * Parse `Retry-After` / rate-limit headers into milliseconds.
 * @param {unknown} headers - response headers.
 * @param {number} now - current epoch ms.
 * @returns {number | undefined} delay in milliseconds.
 */
function headerRetryAfterMs(headers, now) {
  const retryAfter = headerValue(headers, 'retry-after')
  if (retryAfter !== undefined) {
    const seconds = Number(retryAfter)
    if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1000)
    const date = Date.parse(retryAfter)
    if (Number.isFinite(date) && date > now) return date - now
  }
  const retryAfterMs = headerValue(headers, 'retry-after-ms')
  if (retryAfterMs !== undefined) {
    const ms = Number(retryAfterMs)
    if (Number.isFinite(ms) && ms > 0) return Math.round(ms)
  }
  const resetAfter = headerValue(headers, 'x-ratelimit-reset-after')
  if (resetAfter !== undefined) {
    const seconds = Number(resetAfter)
    if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1000)
  }
  const reset = headerValue(headers, 'x-ratelimit-reset')
  if (reset !== undefined) {
    const epoch = Number(reset)
    if (Number.isFinite(epoch) && epoch > 0) {
      const ms = epoch > 1e12 ? epoch - now : epoch * 1000 - now
      if (ms > 0) return Math.round(ms)
    }
  }
  return undefined
}

/**
 * @param {number | undefined} ms - retry delay.
 * @returns {string} short human wait suffix, or empty string.
 */
function waitText(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return ''
  if (ms >= 60_000) {
    const minutes = Math.ceil(ms / 60_000)
    if (minutes < 60) return ` Try again in about ${minutes} minute${minutes === 1 ? '' : 's'}.`
    const hours = Math.floor(minutes / 60)
    const rest = minutes % 60
    return rest === 0 ? ` Try again in about ${hours} hour${hours === 1 ? '' : 's'}.` : ` Try again in about ${hours}h ${rest}m.`
  }
  const seconds = Math.max(1, Math.ceil(ms / 1000))
  return ` Try again in about ${seconds} second${seconds === 1 ? '' : 's'}.`
}

/**
 * Build the controlled message for one normalized failure.
 * @param {string} kind - upstream failure kind.
 * @param {{ status?: number, model?: string, validationUrl?: string, retryAfterMs?: number, detail?: string, reason?: string }} facts - context.
 * @returns {string} redacted user-facing message naming the fix.
 */
function failureMessage(kind, facts) {
  const wait = waitText(facts.retryAfterMs)
  switch (kind) {
    case 'validation': {
      const url = facts.validationUrl
      const imageFix = typeof facts.model === 'string' && IMAGE_MODEL_RE.test(facts.model) && facts.model !== DEFAULT_IMAGE_MODEL
        ? ' For image generation, use gemini-3.1-flash-image instead.'
        : ''
      if (url) return `Verify your Google account at ${url}${imageFix !== '' ? imageFix : ''} Then try again.`
      return `Your Google account needs verification before Gemini can be used. Open the verification link Google provides, then try again in Settings → Gemini.${imageFix}`
    }
    case 'quota':
      return `Gemini quota is exhausted for this Google account.${wait} Wait for the quota to reset or switch accounts.`
    case 'rate':
      return `Gemini is rate limiting requests.${wait} Try again shortly.`
    case 'model': {
      const modelName = typeof facts.model === 'string' && facts.model !== '' ? ` ${facts.model}` : ''
      return `Gemini model${modelName} is not available for this Google account. Choose another model in Settings → Gemini.`
    }
    case 'auth':
      return `Gemini rejected the saved Google sign-in${typeof facts.status === 'number' ? ` (HTTP ${facts.status})` : ''}. Sign in again in Settings → Gemini.`
    case 'reauth':
      return 'The Google sign-in for Gemini was revoked, expired, or disabled. Sign in again in Settings → Gemini.'
    case 'content':
      return 'Gemini refused the request because of safety or policy filters. Rephrase the prompt or remove the flagged content.'
    case 'server':
      return `Gemini upstream failed${typeof facts.status === 'number' ? ` (HTTP ${facts.status})` : ''}. Try again later.`
    case 'transport':
      return 'Could not reach Gemini. Check your internet connection or proxy in Settings → Gemini.'
    case 'aborted':
      return 'Gemini request was cancelled.'
    case 'empty':
      return 'Gemini returned an empty response. Try again.'
    case 'invalid': {
      const detail = typeof facts.detail === 'string' ? facts.detail : ''
      if (detail !== '') {
        const contextHint = /context|too large|too long|token limit|input token/i.test(detail)
          ? ' The request may be too large for this model; shorten the conversation and try again.'
          : ''
        return `Gemini rejected the request: ${detail}.${contextHint}`
      }
      return `Gemini rejected the request${typeof facts.status === 'number' ? ` (HTTP ${facts.status})` : ''}.`
    }
    default: {
      const detail = typeof facts.detail === 'string' ? facts.detail : ''
      if (detail !== '') return `Gemini request failed: ${detail}.`
      return `Gemini request failed${typeof facts.status === 'number' ? ` (HTTP ${facts.status})` : ''}.`
    }
  }
}

/**
 * Classify one HTTP or in-band upstream failure into an `UpstreamError`.
 *
 * 429 responses are split into quota exhaustion (monthly/weekly/5h wording or a
 * long retry wait) versus request rate limiting. A 403 carrying
 * `VALIDATION_REQUIRED`/`validation_url` becomes kind `validation` and keeps the
 * verification URL.
 * @param {{ status?: number, body?: unknown, headers?: unknown, model?: string, now?: number }} input - failure facts.
 * @returns {UpstreamError} classified failure.
 */
export function classifyUpstreamError({ status, body, headers, model, now = Date.now() } = {}) {
  const parsed = parseGoogleError(body)
  const effectiveStatus = Number.isInteger(status) && status >= 100 && status <= 599 ? status : parsed.status
  const reason = typeof parsed.reason === 'string' ? parsed.reason : ''
  const detail = typeof parsed.message === 'string' ? redactSecrets(parsed.message) : ''
  const lowerReason = reason.toLowerCase()
  const combined = `${reason} ${detail}`.trim()
  const lower = combined.toLowerCase()
  const validationUrl = parsed.validationUrl
  // Body RetryInfo / reset timestamps are interpreted against the injected
  // clock first, then standard retry headers, then relative text delays.
  const raw = parsed.raw && typeof parsed.raw === 'object' ? /** @type {Record<string, unknown>} */ (parsed.raw) : undefined
  const rawError = raw?.error && typeof raw.error === 'object'
    ? /** @type {Record<string, unknown>} */ (raw.error)
    : raw?.response && typeof raw.response === 'object' && /** @type {Record<string, unknown>} */ (raw.response).error
        && typeof /** @type {Record<string, unknown>} */ (raw.response).error === 'object'
      ? /** @type {Record<string, unknown>} */ (/** @type {Record<string, unknown>} */ (raw.response).error)
      : undefined
  const rawDetails = rawError && Array.isArray(rawError.details) ? rawError.details : undefined
  const rawText = typeof body === 'string' ? body : ''
  let retryAfterMs = extractRetryAfterMs({ message: detail, details: rawDetails }, rawText, now)
  if (retryAfterMs === undefined) retryAfterMs = headerRetryAfterMs(headers, now)
  if (retryAfterMs === undefined) retryAfterMs = parsed.retryAfterMs
  if (retryAfterMs === undefined && detail !== '') retryAfterMs = extractRetryAfterMs({ message: detail }, '', now)

  let kind
  if (validationUrl !== undefined || /VALIDATION_REQUIRED|AI_POLICY_REQUIRED|AI_POLICY_SOFT_BLOCK|SECURITY_POLICY_VIOLATED|ACCOUNT_VERIFICATION/i.test(reason)
    || /validation[_\s]?required|verify your (google )?account|account verification required/i.test(combined)) {
    kind = 'validation'
  } else if (SAFETY_FINISH_REASONS.has(reason.toUpperCase()) || (effectiveStatus !== 429 && SAFETY_WORDING_RE.test(detail) && effectiveStatus !== 401 && effectiveStatus !== 403)) {
    kind = 'content'
  } else if (effectiveStatus === 401 || effectiveStatus === 403
    || /UNAUTHENTICATED|UNAUTHORIZED|AUTH_FAILED|ACCESS_TOKEN_EXPIRED|INVALID_GRANT|TOKEN_REVOKED|ACCOUNT_DISABLED|USER_DISABLED|ACCOUNT_SUSPENDED|SERVICE_SUSPENDED|CONSUMER_INVALID|PERMISSION_DENIED/i.test(reason)) {
    const dead = effectiveStatus === 403
      || REAUTH_REASON_RE.test(reason)
      || /invalid_grant|revoked|disabled|suspended|expired|permission_denied|banned|terms of service/i.test(combined)
    kind = dead ? 'reauth' : 'auth'
  } else if (effectiveStatus === 429 || /RESOURCE_EXHAUSTED|RATE_LIMIT|QUOTA/i.test(reason)) {
    const quotaReason = /QUOTA_EXHAUSTED|DAILY_LIMIT|WEEKLY_LIMIT|MONTHLY_LIMIT|USAGE_LIMIT|5H_LIMIT|FIVE_HOUR/i.test(reason)
    const quotaWording = QUOTA_WORDING_RE.test(combined)
    const rateWording = RATE_WORDING_RE.test(combined)
    const longWait = typeof retryAfterMs === 'number' && retryAfterMs >= 300_000
    kind = quotaReason || longWait || (quotaWording && !rateWording) ? 'quota' : 'rate'
  } else if (effectiveStatus === 404 || /NOT_FOUND|MODEL_NOT_FOUND|UNSUPPORTED_MODEL/i.test(reason)
    || /model\b[^.]{0,80}\b(?:not found|not available|unsupported|does not exist|unknown)\b|unknown model/i.test(detail)) {
    if (/model\b|NOT_FOUND/i.test(combined) || effectiveStatus === 404) kind = 'model'
    else kind = 'invalid'
  } else if (effectiveStatus === 408 || effectiveStatus === 529 || (typeof effectiveStatus === 'number' && effectiveStatus >= 500)) {
    kind = 'server'
  } else if (typeof effectiveStatus === 'number' && effectiveStatus >= 400 && effectiveStatus < 500) {
    kind = 'invalid'
  } else if (/PERMISSION|AUTH|UNAUTHENTICATED/i.test(reason)) {
    kind = 'reauth'
  } else if (/MODEL_NOT_FOUND|UNSUPPORTED_MODEL|NOT_FOUND/i.test(reason)) {
    kind = 'model'
  } else if (RATE_WORDING_RE.test(combined) || /RESOURCE_EXHAUSTED/i.test(reason)) {
    kind = QUOTA_WORDING_RE.test(combined) && !RATE_WORDING_RE.test(combined) ? 'quota' : 'rate'
  } else if (QUOTA_WORDING_RE.test(combined)) {
    kind = 'quota'
  } else if (/model\b[^.]{0,80}\b(?:not found|not available|unsupported|unknown)\b/i.test(detail)) {
    kind = 'model'
  } else {
    kind = 'other'
  }

  const message = failureMessage(kind, {
    status: effectiveStatus,
    model,
    validationUrl,
    retryAfterMs,
    detail,
    reason,
  })

  return new UpstreamError({
    kind,
    message,
    ...(typeof effectiveStatus === 'number' ? { status: effectiveStatus } : {}),
    ...(typeof retryAfterMs === 'number' && retryAfterMs > 0 ? { retryAfterMs } : {}),
    ...(validationUrl !== undefined ? { validationUrl } : {}),
    ...(reason !== '' ? { upstreamReason: reason } : {}),
    ...(typeof model === 'string' && model !== '' ? { model } : {}),
  })
}

/**
 * Map a core failure to DSH's built-in LLM failure vocabulary.
 * @param {unknown} error - thrown core, harness or transport failure.
 * @returns {{ message: string, code: string, status?: number, providerRetryAfterMs?: number }} normalized failure.
 */
export function toLlmFailure(error) {
  if (error instanceof UpstreamError) {
    const map = {
      auth: 'AUTH',
      reauth: 'AUTH',
      validation: 'AUTH',
      quota: 'QUOTA',
      rate: 'RATE_LIMIT',
      model: 'MODEL_UNSUPPORTED',
      invalid: 'INVALID_REQUEST',
      server: 'SERVER',
      transport: 'TRANSPORT',
      aborted: 'ABORTED',
      content: 'CONTENT_REFUSED',
      empty: 'EMPTY_RESPONSE',
      other: 'UNKNOWN',
    }
    const validationUrl = error.kind === 'validation'
      && typeof error.validationUrl === 'string'
      && /^https:\/\/[^\s]+$/.test(error.validationUrl)
      ? error.validationUrl
      : undefined
    let message
    if (validationUrl !== undefined && error.message.includes(validationUrl)) {
      // Keep the verification URL intact (and un-truncated) while redacting
      // any secret-like text around it.
      const placeholder = '__GEMINI_VALIDATION_URL__'
      message = redactSecrets(error.message.split(validationUrl).join(placeholder)).replaceAll(placeholder, validationUrl)
    } else {
      message = redactSecrets(error.message || failureMessage(error.kind, { model: error.model, validationUrl: error.validationUrl, retryAfterMs: error.retryAfterMs, status: error.status }))
    }
    if (message === '') message = 'Gemini request failed.'
    if (validationUrl !== undefined && !message.includes(validationUrl)) {
      message = `${message} Verify your Google account at ${validationUrl}.`
    }
    if (error.kind === 'auth' || error.kind === 'reauth' || error.kind === 'validation') {
      if (!/Settings\s*→\s*Gemini/.test(message)) message = `${message} Check Settings → Gemini.`
    }
    return withFacts({ message, code: map[error.kind] ?? 'UNKNOWN' }, error)
  }

  if (error instanceof AuthError || (error && typeof error === 'object' && error.name === 'AuthError' && AUTH_CODES.has(error.code))) {
    const code = error.code === 'not_logged_in' ? 'MISSING_CREDENTIAL'
      : error.code === 'disposed' ? 'UNKNOWN'
        : 'AUTH'
    let message = redactSecrets(error.message || AUTH_CODE_MESSAGES[error.code] || 'Gemini sign-in failed.')
    if (message === '') message = 'Gemini sign-in failed. Sign in again in Settings → Gemini.'
    if ((code === 'AUTH' || code === 'MISSING_CREDENTIAL') && !/Settings\s*→\s*Gemini/.test(message)) {
      message = `${message} Sign in again in Settings → Gemini.`
    }
    return withFacts({ message, code }, error)
  }

  if (error && typeof error === 'object' && typeof error.kind === 'string' && UPSTREAM_KINDS.has(error.kind)) {
    // Duck-typed copy from another module instance.
    return toLlmFailure(new UpstreamError({
      kind: error.kind,
      message: typeof error.message === 'string' ? error.message : '',
      status: error.status,
      retryAfterMs: error.retryAfterMs,
      validationUrl: error.validationUrl,
      upstreamReason: error.upstreamReason,
      model: error.model,
    }))
  }

  const name = error && typeof error === 'object' && typeof error.name === 'string' ? error.name : ''
  const rawMessage = error instanceof Error && typeof error.message === 'string'
    ? error.message
    : typeof error === 'string'
      ? error
      : ''
  const message = redactSecrets(rawMessage)
  if (name === 'AbortError' || (error && typeof error === 'object' && (error.code === 'ABORT_ERR' || error.code === 20))) {
    return { message: 'Gemini request was cancelled.', code: 'ABORTED' }
  }
  const status = error && typeof error === 'object' && Number.isInteger(error.status) && error.status >= 100 && error.status <= 599
    ? error.status
    : undefined
  let code = 'UNKNOWN'
  if (status === 401 || status === 403) code = 'AUTH'
  else if (status === 429) code = 'RATE_LIMIT'
  else if (status === 404) code = 'MODEL_UNSUPPORTED'
  else if (status !== undefined && status >= 500) code = 'SERVER'
  const finalMessage = message !== '' ? message : 'Gemini request failed.'
  return withFacts({ message: finalMessage, code }, error)
}

/**
 * Attach only valid optional failure facts.
 * @param {{ message: string, code: string }} base - mapped failure.
 * @param {unknown} source - error carrying optional facts.
 * @returns {{ message: string, code: string, status?: number, providerRetryAfterMs?: number }} failure.
 */
function withFacts(base, source) {
  const out = { ...base }
  if (source && typeof source === 'object') {
    if (Number.isInteger(source.status) && source.status >= 100 && source.status <= 599) out.status = source.status
    if (typeof source.retryAfterMs === 'number' && Number.isFinite(source.retryAfterMs) && source.retryAfterMs > 0) {
      out.providerRetryAfterMs = source.retryAfterMs
    }
  }
  return out
}

/** Finish reasons treated as safety/refusal by the stream translator. */
export { SAFETY_FINISH_REASONS }

/** @param {string} reason - raw Gemini finish reason. @returns {boolean} whether it is a refusal. */
export function isSafetyFinishReason(reason) {
  return typeof reason === 'string' && SAFETY_FINISH_REASONS.has(reason.toUpperCase())
}
