import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  API, CATALOG_TTL_MS, FALLBACK_CLIENT_VERSION, OAUTH, QUOTA_TTL_MS, REPLAY_KIND,
} from '../lib/constants.js'
import {
  AuthError, UpstreamError, classifyUpstreamError, parseGoogleError, redactSecrets,
  toLlmFailure,
} from '../lib/errors.js'
import {
  antigravityHeaders, createGoogleFetch, normalizeProxyUrl,
} from '../lib/http.js'
import {
  ClientVersionTracker, antigravityUserAgent, parseVersionManifest,
} from '../lib/version.js'
import { AuthStore, isValidSession } from '../lib/auth-store.js'
import { GoogleAuthManager, tierLabel } from '../lib/google-auth.js'
import { GeminiUpstream } from '../lib/upstream.js'
import { buildChatEnvelope } from '../lib/protocol.js'

const PROD = 'https://prod.test'
const DAILY = 'https://daily.test'
const VERIFICATION_URL = 'https://accounts.google.com/signin/continue?x=1'

/** Create a temp directory and return a path inside it. */
async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-gemini-test-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }))
  return dir
}

/** Case-insensitive header lookup on a recorded request. */
function headerOf(record, name) {
  const headers = record.headers
  if (headers && typeof headers.get === 'function') return headers.get(name) ?? undefined
  if (!headers || typeof headers !== 'object') return undefined
  const wanted = name.toLowerCase()
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value
  }
  return undefined
}

/** Build a JSON Response. */
function jsonResponse(value, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } })
}

/** Build an SSE Response from frames (objects or raw strings). */
function sseResponse(frames, { status = 200 } = {}) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const frame of frames) {
        const text = typeof frame === 'string' ? frame : `data: ${JSON.stringify(frame)}\n\n`
        controller.enqueue(encoder.encode(text))
      }
      controller.close()
    },
  })
  return new Response(stream, { status, headers: { 'content-type': 'text/event-stream' } })
}

/** Recording fetch wrapper. */
function makeFetch(handler) {
  const calls = []
  const fetch = async (url, init = {}) => {
    const record = {
      url: String(url),
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      body: typeof init.body === 'string' ? init.body : undefined,
      signal: init.signal,
      init,
    }
    calls.push(record)
    return handler(record, calls.length - 1)
  }
  return { fetch, calls }
}

/** Find an unused loopback port. */
async function freePort() {
  const server = createNetServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

/** Listen on a loopback port (used to force EADDRINUSE). */
async function occupyPort(port) {
  const server = createNetServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  return server
}

/** Minimal fake version tracker. */
function fakeVersion(version = '2.40.0') {
  return { get: async () => version }
}

/** Fake auth manager for upstream tests. */
function makeFakeAuth({ loggedIn = true, session = { email: 'user@example.com', project: 'proj-1' }, token = 'token-1', tokenFor, tokenError } = {}) {
  const calls = []
  return {
    calls,
    isLoggedIn() {
      return loggedIn
    },
    getSession() {
      return loggedIn ? session : null
    },
    async getAccessToken({ force = false } = {}) {
      calls.push({ force })
      if (tokenError !== undefined) throw tokenError
      return tokenFor ? tokenFor(force) : token
    },
  }
}

// ---------------------------------------------------------------------------
// errors
// ---------------------------------------------------------------------------

describe('errors', () => {
  it('redacts secrets and URL credentials', () => {
    assert.equal(redactSecrets('Bearer ya29.abc123 failed', ['super-secret']), 'Bearer [redacted] failed')
    const withExtra = redactSecrets('value super-secret-value here', ['super-secret-value'])
    assert.equal(withExtra.includes('super-secret-value'), false)
    assert.equal(withExtra.includes('[redacted]'), true)
    const callback = redactSecrets('http://localhost:51121/oauth-callback?code=4/abc&state=xyz')
    assert.equal(callback.includes('4/abc'), false)
    assert.equal(callback.includes('xyz'), false)
    assert.equal(callback.includes('oauth-callback'), true)
    assert.equal(redactSecrets('secret GOCSPX-abc_DEF-123').includes('GOCSPX-abc'), false)
    assert.equal(redactSecrets('https://user:pass@example.com/path').includes('user:pass'), false)
    assert.equal(redactSecrets('a\nb\tc').includes('\n'), false)
    assert.equal(redactSecrets('x'.repeat(800)).length, 400)
    assert.equal(redactSecrets(undefined), '')
    assert.equal(redactSecrets(null), '')
  })

  it('parses Google errors, validation URLs and retry delays', () => {
    const validation = parseGoogleError(JSON.stringify({
      error: {
        code: 403,
        message: 'Validation required',
        status: 'PERMISSION_DENIED',
        details: [
          { reason: 'VALIDATION_REQUIRED', metadata: { validation_url: VERIFICATION_URL } },
          { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '30s' },
        ],
      },
    }))
    assert.equal(validation.status, 403)
    assert.equal(validation.reason, 'VALIDATION_REQUIRED')
    assert.equal(validation.validationUrl, VERIFICATION_URL)
    assert.equal(validation.retryAfterMs, 30_000)
    assert.equal(validation.message, 'Validation required')

    const oauth = parseGoogleError(JSON.stringify({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }))
    assert.equal(oauth.reason, 'invalid_grant')
    assert.match(oauth.message, /invalid_grant/)
    assert.equal(oauth.status, undefined)

    const wrapped = parseGoogleError({ response: { error: { code: 429, message: 'Quota exceeded', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '60s' }] } } })
    assert.equal(wrapped.status, 429)
    assert.equal(wrapped.retryAfterMs, 60_000)

    const textDelay = parseGoogleError(JSON.stringify({ error: { code: 429, message: 'quotaResetDelay: "1.5s"' } }))
    assert.equal(textDelay.retryAfterMs, 1_500)

    const html = parseGoogleError('<html><body>Error 404 (Not Found)!!</body></html>')
    assert.match(html.message, /Error 404/)
    assert.equal(html.raw, undefined)
    assert.deepEqual(parseGoogleError(''), { message: '' })
    const bare = parseGoogleError({ message: 'plain error' })
    assert.equal(bare.message, 'plain error')
    const redacted = parseGoogleError(JSON.stringify({ error: { code: 401, message: 'bad token Bearer abc.def' } }))
    assert.equal(redacted.message.includes('abc.def'), false)
  })

  it('classifies auth, validation, quota/rate, model and server failures', () => {
    const auth = classifyUpstreamError({ status: 401, body: { error: { code: 401, message: 'Request had invalid authentication credentials.' } } })
    assert.equal(auth.kind, 'auth')
    assert.equal(auth.status, 401)
    assert.match(auth.message, /Settings → Gemini/)

    const reauth = classifyUpstreamError({ status: 403, body: { error: { code: 403, message: 'User disabled', status: 'PERMISSION_DENIED' } } })
    assert.equal(reauth.kind, 'reauth')
    assert.match(reauth.message, /Settings → Gemini/)

    const validation = classifyUpstreamError({
      status: 403,
      model: 'gemini-3-pro-image',
      body: {
        error: {
          code: 403,
          message: 'Validation required',
          status: 'PERMISSION_DENIED',
          details: [{ reason: 'VALIDATION_REQUIRED', metadata: { validation_url: VERIFICATION_URL } }],
        },
      },
    })
    assert.equal(validation.kind, 'validation')
    assert.equal(validation.validationUrl, VERIFICATION_URL)
    assert.equal(validation.model, 'gemini-3-pro-image')
    assert.match(validation.message, /Verify your Google account at https:\/\/accounts\.google\.com\/signin\/continue\?x=1/)
    assert.match(validation.message, /gemini-3\.1-flash-image/)

    const textValidation = classifyUpstreamError({
      status: 403,
      model: 'gemini-3.1-pro',
      body: { error: { code: 403, message: 'Validation required', details: [{ reason: 'VALIDATION_REQUIRED', metadata: { validation_url: VERIFICATION_URL } }] } },
    })
    assert.equal(textValidation.kind, 'validation')
    assert.equal(textValidation.message.includes('gemini-3.1-flash-image'), false)

    const quota = classifyUpstreamError({
      status: 429,
      body: { error: { code: 429, message: 'Quota exceeded for the weekly limit', status: 'RESOURCE_EXHAUSTED' } },
    })
    assert.equal(quota.kind, 'quota')
    assert.equal(quota.status, 429)
    assert.match(quota.message, /quota is exhausted/i)

    const longWait = classifyUpstreamError({
      status: 429,
      body: { error: { code: 429, message: 'Resource exhausted', details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '600s' }] } },
    })
    assert.equal(longWait.kind, 'quota')
    assert.equal(longWait.retryAfterMs, 600_000)
    assert.match(longWait.message, /10 minutes/)

    const rate = classifyUpstreamError({
      status: 429,
      headers: { 'Retry-After': '10' },
      body: { error: { code: 429, message: 'Too many requests', status: 'RESOURCE_EXHAUSTED' } },
    })
    assert.equal(rate.kind, 'rate')
    assert.equal(rate.retryAfterMs, 10_000)
    assert.match(rate.message, /rate limiting/i)

    const monthly = classifyUpstreamError({ status: 429, body: { error: { code: 429, message: 'Monthly limit reached' } } })
    assert.equal(monthly.kind, 'quota')

    const model = classifyUpstreamError({ status: 404, model: 'gemini-4-argon', body: { error: { code: 404, message: 'Model not found', status: 'NOT_FOUND' } } })
    assert.equal(model.kind, 'model')
    assert.equal(model.model, 'gemini-4-argon')
    assert.match(model.message, /gemini-4-argon/)
    assert.match(model.message, /Settings → Gemini/)

    const server = classifyUpstreamError({ status: 500, headers: new Headers({ 'Retry-After': '5' }), body: 'internal error' })
    assert.equal(server.kind, 'server')
    assert.equal(server.retryAfterMs, 5_000)

    const now = 1_700_000_000_000
    const dateHeader = classifyUpstreamError({ status: 503, headers: { 'Retry-After': new Date(now + 30_000).toUTCString() }, body: '', now })
    assert.equal(dateHeader.retryAfterMs, 30_000)

    const isoReset = new Date(now + 45_000).toISOString()
    const timestamped = classifyUpstreamError({
      status: 429,
      now,
      body: { error: { code: 429, message: 'Quota exhausted', status: 'RESOURCE_EXHAUSTED', details: [{ metadata: { quotaResetTimeStamp: isoReset } }] } },
    })
    assert.equal(timestamped.retryAfterMs, 45_000)
    assert.equal(timestamped.kind, 'quota')

    const invalid = classifyUpstreamError({ status: 400, body: { error: { code: 400, message: 'Request contains an invalid argument (Bearer secret.token)' } } })
    assert.equal(invalid.kind, 'invalid')
    assert.match(invalid.message, /Gemini rejected the request/)
    assert.equal(invalid.message.includes('secret.token'), false)

    const inBandRate = classifyUpstreamError({ body: { error: { code: 'RESOURCE_EXHAUSTED', message: 'Too many requests' } } })
    assert.equal(inBandRate.kind, 'rate')
    assert.equal(inBandRate.status, undefined)

    const inBandValidation = classifyUpstreamError({ body: { error: { code: 'VALIDATION_REQUIRED', message: 'Verify', details: [{ metadata: { validation_url: VERIFICATION_URL } }] } } })
    assert.equal(inBandValidation.kind, 'validation')
    assert.equal(inBandValidation.validationUrl, VERIFICATION_URL)

    const other = classifyUpstreamError({ body: { error: { message: 'something odd happened' } } })
    assert.equal(other.kind, 'other')
    assert.match(other.message, /Gemini request failed/)
  })

  it('maps failures to DSH LLM failure codes', () => {
    const cases = [
      ['auth', 'AUTH'], ['reauth', 'AUTH'], ['validation', 'AUTH'], ['quota', 'QUOTA'], ['rate', 'RATE_LIMIT'],
      ['model', 'MODEL_UNSUPPORTED'], ['invalid', 'INVALID_REQUEST'], ['server', 'SERVER'], ['transport', 'TRANSPORT'],
      ['aborted', 'ABORTED'], ['content', 'CONTENT_REFUSED'], ['empty', 'EMPTY_RESPONSE'], ['other', 'UNKNOWN'],
    ]
    for (const [kind, code] of cases) {
      const failure = toLlmFailure(new UpstreamError({ kind, message: `kind ${kind}`, status: 429, retryAfterMs: 1000 }))
      assert.equal(failure.code, code, `kind ${kind}`)
      assert.equal(failure.status, 429)
      assert.equal(failure.providerRetryAfterMs, 1000)
    }
    const noFacts = toLlmFailure(new UpstreamError({ kind: 'server', message: 'failed', retryAfterMs: -5 }))
    assert.equal(noFacts.providerRetryAfterMs, undefined)
    assert.equal(noFacts.status, undefined)

    const reauth = toLlmFailure(new AuthError('reauth_required'))
    assert.equal(reauth.code, 'AUTH')
    assert.match(reauth.message, /Settings → Gemini/)
    const missing = toLlmFailure(new AuthError('not_logged_in'))
    assert.equal(missing.code, 'MISSING_CREDENTIAL')
    const refresh = toLlmFailure(new AuthError('refresh_failed', 'Could not refresh the Google sign-in for Gemini (HTTP 503). Check your network or proxy, then try again; if it persists, sign in again in Settings → Gemini.', { status: 503, retryAfterMs: 2000 }))
    assert.equal(refresh.code, 'AUTH')
    assert.equal(refresh.status, 503)
    assert.equal(refresh.providerRetryAfterMs, 2000)

    const validation = toLlmFailure(classifyUpstreamError({ status: 403, body: { error: { code: 403, message: 'Validation required', details: [{ metadata: { validation_url: VERIFICATION_URL } }] } } }))
    assert.equal(validation.code, 'AUTH')
    assert.equal(validation.message.includes(VERIFICATION_URL), true)

    // A long verification URL survives redaction and truncation intact.
    const longUrl = `https://accounts.google.com/signin/continue?sarp=1&scc=1&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&plt=${'A'.repeat(180)}&flowName=GlifWebSignIn&authuser=0`
    const longValidation = toLlmFailure(classifyUpstreamError({
      status: 403,
      model: 'gemini-3-pro-image',
      body: {
        error: {
          code: 403,
          message: 'Validation required Bearer ya29.secret-token',
          details: [{ reason: 'VALIDATION_REQUIRED', metadata: { validation_url: longUrl } }],
        },
      },
    }))
    assert.equal(longValidation.message.includes(longUrl), true)
    assert.equal(longValidation.message.includes('ya29.secret-token'), false)

    const leaked = toLlmFailure(new UpstreamError({ kind: 'other', message: 'Bearer ya29.secret failed' }))
    assert.equal(leaked.message.includes('ya29.secret'), false)
    assert.equal(leaked.code, 'UNKNOWN')

    const abort = new Error('cancelled')
    abort.name = 'AbortError'
    assert.equal(toLlmFailure(abort).code, 'ABORTED')
    assert.equal(toLlmFailure(new Error('plain failure')).code, 'UNKNOWN')
  })
})

// ---------------------------------------------------------------------------
// http and version
// ---------------------------------------------------------------------------

describe('proxy-aware fetch and headers', () => {
  it('normalizes proxy URLs and rejects unsafe forms without echoing credentials', () => {
    assert.equal(normalizeProxyUrl(undefined), undefined)
    assert.equal(normalizeProxyUrl(null), undefined)
    assert.equal(normalizeProxyUrl(''), undefined)
    assert.equal(normalizeProxyUrl('   '), undefined)
    assert.equal(normalizeProxyUrl('http://127.0.0.1:7890'), 'http://127.0.0.1:7890')
    assert.equal(normalizeProxyUrl('http://127.0.0.1:7890/'), 'http://127.0.0.1:7890')
    assert.equal(normalizeProxyUrl('https://proxy.example.com:8443'), 'https://proxy.example.com:8443')
    assert.equal(normalizeProxyUrl('http://user:pass@proxy.example.com:8080'), 'http://user:pass@proxy.example.com:8080')
    assert.throws(() => normalizeProxyUrl(42), /Gemini proxy must be a string/)
    assert.throws(() => normalizeProxyUrl('socks5://proxy:1080'), /http:\/\/ or https:\/\//)
    assert.throws(() => normalizeProxyUrl('http://'), /valid/)
    assert.throws(() => normalizeProxyUrl('http://host/path'), /path, query, or fragment/)
    assert.throws(() => normalizeProxyUrl('http://host?x=1'), /path, query, or fragment/)
    assert.throws(() => normalizeProxyUrl('http://host#frag'), /path, query, or fragment/)
    try {
      normalizeProxyUrl('http://user:supersecret@host/path')
    } catch (error) {
      assert.equal(error.message.includes('supersecret'), false)
    }
  })

  it('applies explicit proxies with an injected dispatcher and disposes it', async () => {
    const seen = []
    let closed = 0
    const { fetch: fetchImpl, calls } = makeFetch(() => jsonResponse({ ok: true }))
    const { fetch, proxySource, dispose } = createGoogleFetch({
      proxy: 'http://proxy.test:3128',
      fetchImpl,
      createDispatcher: async (url) => {
        seen.push(url)
        return { close: async () => { closed += 1 } }
      },
    })
    assert.equal(proxySource, 'config')
    const response = await fetch('https://example.test/a', { method: 'POST' })
    assert.equal(response.status, 200)
    assert.deepEqual(seen, ['http://proxy.test:3128'])
    assert.equal(calls.length, 1)
    assert.equal(typeof calls[0].init?.dispatcher, 'object')
    assert.equal(calls[0].init.method, 'POST')
    await dispose()
    assert.equal(closed, 1)
  })

  it('passes through when no proxy applies and keeps caller-provided dispatchers', async () => {
    const { fetch: fetchImpl, calls } = makeFetch(() => jsonResponse({ ok: true }))
    const plain = createGoogleFetch({ fetchImpl, env: {} })
    assert.equal(plain.proxySource, 'none')
    await plain.fetch('https://example.test/x')
    assert.equal(calls[0].init?.dispatcher, undefined)

    const custom = { custom: true }
    const proxied = createGoogleFetch({ proxy: 'http://proxy.test:3128', fetchImpl, createDispatcher: async () => ({ close: async () => {} }) })
    await proxied.fetch('https://example.test/x', { dispatcher: custom })
    assert.equal(calls[1].init.dispatcher, custom)
  })

  it('uses environment proxies via EnvHttpProxyAgent and lets explicit config win', async () => {
    const envSeen = []
    let envClosed = 0
    const { fetch: fetchImpl, calls } = makeFetch(() => jsonResponse({ ok: true }))
    const envFetch = createGoogleFetch({
      fetchImpl,
      env: { HTTPS_PROXY: 'http://env-proxy:3128', HTTP_PROXY: 'http://http-proxy:3128', NO_PROXY: 'localhost' },
      createEnvDispatcher: async (options) => {
        envSeen.push(options)
        return { close: async () => { envClosed += 1 } }
      },
    })
    assert.equal(envFetch.proxySource, 'env')
    await envFetch.fetch('https://example.test/a')
    assert.equal(envSeen.length, 1)
    assert.equal(envSeen[0].httpsProxy, 'http://env-proxy:3128')
    assert.equal(envSeen[0].httpProxy, 'http://http-proxy:3128')
    assert.equal(envSeen[0].noProxy, 'localhost')
    assert.equal(typeof calls[0].init.dispatcher, 'object')
    await envFetch.dispose()
    assert.equal(envClosed, 1)

    const allEnv = []
    const allFetch = createGoogleFetch({
      fetchImpl,
      env: { ALL_PROXY: 'http://all-proxy:8080' },
      createEnvDispatcher: async (options) => {
        allEnv.push(options)
        return { close: async () => {} }
      },
    })
    assert.equal(allFetch.proxySource, 'env')
    await allFetch.fetch('https://example.test/a')
    assert.equal(allEnv[0].httpsProxy, 'http://all-proxy:8080')
    assert.equal(allEnv[0].httpProxy, 'http://all-proxy:8080')

    let configSeen
    let envCalled = false
    const both = createGoogleFetch({
      proxy: 'http://config-proxy:9000',
      fetchImpl,
      env: { HTTPS_PROXY: 'http://env-proxy:3128' },
      createDispatcher: async (url) => {
        configSeen = url
        return { close: async () => {} }
      },
      createEnvDispatcher: async () => {
        envCalled = true
        return { close: async () => {} }
      },
    })
    assert.equal(both.proxySource, 'config')
    await both.fetch('https://example.test/a')
    assert.equal(configSeen, 'http://config-proxy:9000')
    assert.equal(envCalled, false)

    const invalidEnv = createGoogleFetch({ fetchImpl, env: { HTTPS_PROXY: 'not a url' } })
    assert.equal(invalidEnv.proxySource, 'none')
  })

  it('reports an initialization failure without echoing proxy credentials', async () => {
    const { fetch: fetchImpl } = makeFetch(() => jsonResponse({ ok: true }))
    const created = createGoogleFetch({
      proxy: 'http://user:supersecret@proxy.test:3128',
      fetchImpl,
      createDispatcher: async (url) => {
        throw new Error(`connect failed to ${url}`)
      },
    })
    await assert.rejects(
      created.fetch('https://example.test/a'),
      error => /Gemini proxy could not be initialized/.test(error.message) && !error.message.includes('supersecret'),
    )
  })

  it('builds Antigravity headers', () => {
    const headers = antigravityHeaders('2.41.0')
    assert.equal(headers['User-Agent'], `antigravity/hub/2.41.0 ${process.platform}/${process.arch}`)
    assert.equal(headers['X-Client-Name'], 'antigravity')
    assert.equal(headers['X-Client-Version'], '2.41.0')
    assert.equal(headers['Content-Type'], 'application/json')
    assert.equal(typeof headers['x-goog-api-client'], 'string')
    assert.equal(headers.Authorization, undefined)
    assert.equal(headers.Accept, undefined)
    assert.equal(headers['X-Machine-Session-Id'], undefined)

    const full = antigravityHeaders('2.41.0', { token: 'tok', accept: 'text/event-stream', sessionId: 'sess', long: true })
    assert.equal(full.Authorization, 'Bearer tok')
    assert.equal(full.Accept, 'text/event-stream')
    assert.equal(full['X-Machine-Session-Id'], 'sess')
    assert.equal(full['User-Agent'], `antigravity/hub/2.41.0 ${process.platform}/${process.arch} google-api-nodejs-client/10.3.0`)

    const fallback = antigravityHeaders('not-a-version')
    assert.equal(fallback['X-Client-Version'], FALLBACK_CLIENT_VERSION)
  })
})

describe('ClientVersionTracker', () => {
  it('parses manifests and derives user agents', () => {
    assert.equal(parseVersionManifest('version: 2.41.0\nnotes: x\n'), '2.41.0')
    assert.equal(parseVersionManifest('version: "2.41.0"\n'), '2.41.0')
    assert.equal(parseVersionManifest('{"version":"2.41.0"}'), '2.41.0')
    assert.equal(parseVersionManifest('version: 2.41\n'), undefined)
    assert.equal(parseVersionManifest('version: not-a-version'), undefined)
    assert.equal(parseVersionManifest(null), undefined)
    assert.equal(antigravityUserAgent('2.41.0', 'linux', 'arm64'), 'antigravity/hub/2.41.0 linux/arm64')
    assert.equal(antigravityUserAgent('bad', 'linux', 'x64'), `antigravity/hub/${FALLBACK_CLIENT_VERSION} linux/x64`)
  })

  it('prefers a configured override and otherwise tracks the manifest with a TTL', async () => {
    let now = 1_000_000
    const configured = new ClientVersionTracker({ configured: '9.9.9', fetch: async () => { throw new Error('must not fetch') } })
    assert.equal(await configured.get(), '9.9.9')
    const badConfigured = new ClientVersionTracker({ configured: 'nope', fetch: async () => jsonResponse({ version: '2.45.0' }) })
    // Manifest endpoint expects text, so this JSON response still parses via text().
    assert.equal(await badConfigured.get(), '2.45.0')

    const { fetch, calls } = makeFetch(() => new Response('version: 2.42.0\n', { status: 200 }))
    const tracker = new ClientVersionTracker({ fetch, now: () => now, fallback: '2.40.0', ttlMs: 1000 })
    assert.equal(await tracker.get(), '2.42.0')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, API.versionManifestUrl)
    assert.equal(headerOf(calls[0], 'User-Agent'), 'electron-builder')
    assert.equal(await tracker.get(), '2.42.0')
    assert.equal(calls.length, 1)
    now += 1001
    assert.equal(await tracker.get(), '2.42.0')
    assert.equal(calls.length, 2)
    assert.equal(await tracker.get({ force: true }), '2.42.0')
    assert.equal(calls.length, 3)
    assert.equal(tracker.userAgent('2.42.0'), `antigravity/hub/2.42.0 ${process.platform}/${process.arch}`)
    assert.equal(tracker.userAgent(), `antigravity/hub/2.42.0 ${process.platform}/${process.arch}`)
  })

  it('keeps a fallback floor, retries after failures, and disposes cleanly', async () => {
    let ok = false
    const { fetch } = makeFetch(() => (ok ? new Response('version: 2.10.0\n', { status: 200 }) : new Response('down', { status: 503 })))
    const tracker = new ClientVersionTracker({ fetch, fallback: '2.40.0', ttlMs: 1000 })
    assert.equal(await tracker.get(), '2.40.0')
    assert.equal(await tracker.get(), '2.40.0')
    ok = true
    assert.equal(await tracker.get(), '2.40.0')

    const high = new ClientVersionTracker({ fetch: async () => new Response('version: 2.50.0\n', { status: 200 }), fallback: '2.40.0' })
    assert.equal(await high.get(), '2.50.0')

    const pending = new ClientVersionTracker({
      fetch: async (url, init) => {
        await new Promise((resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            const error = new Error('aborted')
            error.name = 'AbortError'
            reject(error)
          })
          setTimeout(resolve, 1_000)
        })
        return new Response('version: 2.50.0\n')
      },
      fallback: '2.40.0',
    })
    const first = pending.get()
    pending.dispose()
    assert.equal(await first, '2.40.0')
    assert.equal(await pending.get(), '2.40.0')
  })
})

// ---------------------------------------------------------------------------
// auth store
// ---------------------------------------------------------------------------

describe('AuthStore', () => {
  const session = {
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    expiresAt: 1_700_003_600_000,
    email: 'user@example.com',
    name: 'Test User',
    project: 'proj-1',
    tier: 'g1-pro-tier',
    signedInAt: 1_700_000_000_000,
  }

  it('validates session shapes', () => {
    assert.equal(isValidSession(session), true)
    assert.equal(isValidSession({ accessToken: 'a', refreshToken: 'r', expiresAt: 10 }), true)
    assert.equal(isValidSession({ ...session, refreshToken: '' }), false)
    assert.equal(isValidSession({ ...session, refreshToken: undefined }), false)
    assert.equal(isValidSession({ ...session, accessToken: 5 }), false)
    assert.equal(isValidSession({ ...session, expiresAt: 'soon' }), false)
    assert.equal(isValidSession({ ...session, email: 5 }), false)
    assert.equal(isValidSession(null), false)
    assert.equal(isValidSession([]), false)
    assert.equal(isValidSession('nope'), false)
  })

  it('saves atomically with mode 0600, loads, tolerates corruption and clears', async (t) => {
    const dir = await tempDir(t)
    const file = join(dir, 'nested', 'auth.json')
    const store = new AuthStore(file)
    assert.equal(await store.load(), null)
    await store.save(session)
    assert.deepEqual(await store.load(), session)
    const info = await stat(file)
    assert.equal(info.mode & 0o777, 0o600)
    const raw = await readFile(file, 'utf8')
    assert.deepEqual(JSON.parse(raw), session)

    await writeFile(file, '{not json', { mode: 0o600 })
    assert.equal(await store.load(), null)
    await writeFile(file, JSON.stringify({ accessToken: 'a' }), { mode: 0o600 })
    assert.equal(await store.load(), null)

    await store.save({ ...session, accessToken: 'access-2' })
    assert.equal((await store.load()).accessToken, 'access-2')
    await store.clear()
    assert.equal(await store.load(), null)
    await store.clear()
    await assert.rejects(store.save({ accessToken: 'only' }), /invalid/i)
  })
})

// ---------------------------------------------------------------------------
// GoogleAuthManager
// ---------------------------------------------------------------------------

/** Build a login fetch router with configurable OAuth/registration responses. */
function loginFetch({
  calls = [],
  tokenResponse,
  refreshResponse,
  userinfoResponse,
  loadResponse,
  onboardResponses,
  project = 'proj-1',
  tier = 'g1-pro-tier',
  email = 'user@example.com',
  name = 'Test User',
  onToken,
  onLoad,
} = {}) {
  let onboardIndex = 0
  return async (url, init) => {
    const record = { url, method: init.method, headers: init.headers, body: init.body }
    calls.push(record)
    const body = typeof init.body === 'string' ? init.body : ''
    if (url === OAUTH.tokenEndpoint) {
      onToken?.(record, new URLSearchParams(body))
      if (new URLSearchParams(body).get('grant_type') === 'refresh_token') {
        if (refreshResponse !== undefined) return refreshResponse(record)
        return jsonResponse({ access_token: 'access-2', expires_in: 3600, refresh_token: 'refresh-2' })
      }
      if (tokenResponse !== undefined) return tokenResponse(record)
      return jsonResponse({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 })
    }
    if (url === OAUTH.userinfoEndpoint) {
      if (userinfoResponse !== undefined) return userinfoResponse(record)
      return jsonResponse({ email, name })
    }
    if (url === `${PROD}${API.loadCodeAssistPath}`) {
      onLoad?.(record)
      if (loadResponse !== undefined) return loadResponse(record)
      return jsonResponse({ cloudaicompanionProject: project, paidTier: { id: tier }, currentTier: { id: 'free-tier' } })
    }
    if (url === `${DAILY}${API.onboardUserPath}`) {
      if (onboardResponses !== undefined) {
        const response = onboardResponses[Math.min(onboardIndex, onboardResponses.length - 1)]
        onboardIndex += 1
        return response(record)
      }
      return jsonResponse({ response: { cloudaicompanionProject: project } })
    }
    if (url === OAUTH.revokeEndpoint) {
      return new Response('', { status: 200 })
    }
    throw new Error(`unexpected fetch ${url}`)
  }
}

async function makeAuth(t, options = {}) {
  const dir = await tempDir(t)
  const file = join(dir, 'auth.json')
  const store = options.store ?? new AuthStore(file)
  const calls = []
  const handler = options.handler ?? loginFetch({ calls })
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers, body: init.body })
    return handler(String(url), init)
  }
  const events = []
  const now = options.now ?? (() => 1_700_000_000_000)
  const auth = new GoogleAuthManager({
    store,
    fetch,
    version: options.version ?? fakeVersion(),
    now,
    callbackPort: options.callbackPort ?? 0,
    redirectUri: options.redirectUri ?? 'http://localhost:51121/oauth-callback',
    callbackPath: options.callbackPath ?? OAUTH.callbackPath,
    loginTimeoutMs: options.loginTimeoutMs ?? 600_000,
    baseURLs: { prodBase: PROD, dailyBase: DAILY },
    onboardAttempts: options.onboardAttempts ?? 3,
    onboardPollMs: options.onboardPollMs ?? 0,
    exchangeTimeoutMs: options.exchangeTimeoutMs ?? 5_000,
    registerTimeoutMs: options.registerTimeoutMs ?? 5_000,
  })
  await auth.init()
  const off = auth.onChange(event => events.push(event))
  t.after(() => {
    off()
    auth.dispose()
  })
  return { auth, store, file, calls, events, dir }
}

describe('GoogleAuthManager', () => {
  it('labels tiers and exposes safe state without tokens', async (t) => {
    assert.equal(tierLabel('g1-pro-tier'), 'Google AI Pro')
    assert.equal(tierLabel('g1-ultra-tier'), 'Google AI Ultra')
    assert.equal(tierLabel('free-tier'), 'Google AI Free')
    assert.equal(tierLabel('standard-tier'), 'standard-tier')
    assert.equal(tierLabel(undefined), 'Google AI')
    assert.equal(tierLabel(''), 'Google AI')

    const { auth } = await makeAuth(t)
    assert.equal(auth.isLoggedIn(), false)
    assert.equal(auth.getSession(), null)
    const empty = auth.safeState()
    assert.deepEqual(empty, {
      loggedIn: false,
      account: null,
      login: {
        pending: false, authorizeUrl: null, manualOnly: false, callbackPort: 0,
        startedAt: null, expiresAt: null, error: null,
      },
    })

    const session = {
      accessToken: 'access-secret', refreshToken: 'refresh-secret', expiresAt: 1_700_003_600_000,
      email: 'user@example.com', name: 'Test User', project: 'proj-1', tier: 'g1-pro-tier', signedInAt: 1_699_999_000_000,
    }
    await auth.store.save(session)
    const second = await makeAuth(t, { store: auth.store })
    assert.equal(second.auth.isLoggedIn(), true)
    const state = second.auth.safeState()
    assert.equal(state.loggedIn, true)
    assert.deepEqual(state.account, {
      email: 'user@example.com', name: 'Test User', tier: 'g1-pro-tier', tierLabel: 'Google AI Pro',
      project: 'proj-1', signedInAt: 1_699_999_000_000, expiresAt: 1_700_003_600_000,
    })
    assert.equal(JSON.stringify(state).includes('access-secret'), false)
    assert.equal(JSON.stringify(state).includes('refresh-secret'), false)
    assert.equal(second.auth.getSession().accessToken, 'access-secret')
  })

  it('builds the PKCE authorization URL, reuses pending flows and cancels', async (t) => {
    const { auth, events } = await makeAuth(t)
    const now = 1_700_000_000_000
    const started = await auth.startLogin({ lang: 'en' })
    assert.equal(started.manualOnly, false)
    assert.equal(started.callbackPort, 0)
    assert.equal(started.redirectUri, 'http://localhost:51121/oauth-callback')
    assert.equal(started.expiresAt, now + 600_000)
    const url = new URL(started.authorizeUrl)
    assert.equal(`${url.origin}${url.pathname}`, OAUTH.authEndpoint)
    assert.equal(url.searchParams.get('client_id'), OAUTH.clientId)
    assert.equal(url.searchParams.get('redirect_uri'), 'http://localhost:51121/oauth-callback')
    assert.equal(url.searchParams.get('response_type'), 'code')
    assert.equal(url.searchParams.get('scope'), OAUTH.scopes.join(' '))
    assert.match(url.searchParams.get('state'), /^[0-9a-f]{32}$/)
    assert.match(url.searchParams.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/)
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
    assert.equal(url.searchParams.get('access_type'), 'offline')
    assert.equal(url.searchParams.get('prompt'), 'consent')

    const pending = auth.safeState().login
    assert.equal(pending.pending, true)
    assert.equal(pending.authorizeUrl, started.authorizeUrl)
    assert.equal(pending.startedAt, now)
    assert.equal(pending.expiresAt, started.expiresAt)
    assert.equal(pending.error, null)

    const again = await auth.startLogin()
    assert.equal(again.authorizeUrl, started.authorizeUrl)
    assert.equal(again.expiresAt, started.expiresAt)

    auth.cancelLogin()
    assert.equal(auth.safeState().login.pending, false)
    assert.equal(auth.safeState().login.authorizeUrl, null)
    assert.equal(events.length, 0)

    const restarted = await auth.startLogin()
    assert.notEqual(restarted.authorizeUrl, started.authorizeUrl)
    auth.cancelLogin()
  })

  it('times out pending logins', async (t) => {
    const { auth } = await makeAuth(t, { loginTimeoutMs: 30, now: Date.now })
    await auth.startLogin()
    assert.equal(auth.safeState().login.pending, true)
    await new Promise(resolve => setTimeout(resolve, 90))
    const state = auth.safeState()
    assert.equal(state.login.pending, false)
    assert.equal(state.login.error.code, 'login_failed')
    assert.match(state.login.error.message, /timed out/)
    const restarted = await auth.startLogin()
    assert.equal(restarted.manualOnly, false)
    auth.cancelLogin()
  })

  it('falls back to manual-only when the callback port is busy', async (t) => {
    const port = await freePort()
    const blocker = await occupyPort(port)
    t.after(() => new Promise(resolve => blocker.close(resolve)))
    const { auth } = await makeAuth(t, { callbackPort: port, redirectUri: `http://localhost:${port}/oauth-callback` })
    const started = await auth.startLogin()
    assert.equal(started.manualOnly, true)
    assert.equal(started.callbackPort, port)
    assert.equal(auth.safeState().login.pending, true)
    assert.equal(auth.safeState().login.manualOnly, true)
    auth.cancelLogin()
    assert.equal(auth.safeState().login.pending, false)
  })

  it('completes a manual callback: PKCE exchange, userinfo, loadCodeAssist, save and emit', async (t) => {
    const calls = []
    const verifiers = []
    const { auth, file, store, events } = await makeAuth(t, {
      handler: loginFetch({
        calls,
        onToken: (record, form) => verifiers.push(form.get('code_verifier')),
      }),
    })
    const started = await auth.startLogin()
    const authorizeUrl = new URL(started.authorizeUrl)
    const state = authorizeUrl.searchParams.get('state')
    const challenge = authorizeUrl.searchParams.get('code_challenge')
    const callback = `http://localhost:51121/oauth-callback?code=4%2F0abc&state=${state}`

    const result = await auth.completeCallback(callback)
    assert.equal(result.loggedIn, true)
    assert.equal(result.login.pending, false)
    assert.equal(result.login.error, null)
    assert.deepEqual(result.account, {
      email: 'user@example.com', name: 'Test User', tier: 'g1-pro-tier', tierLabel: 'Google AI Pro',
      project: 'proj-1', signedInAt: 1_700_000_000_000, expiresAt: 1_700_003_600_000,
    })
    assert.deepEqual(events, [{ reason: 'login' }])
    assert.equal(auth.isLoggedIn(), true)
    assert.equal(auth.getSession().accessToken, 'access-1')
    assert.equal(auth.getSession().refreshToken, 'refresh-1')

    // PKCE verifier matches the challenge in the authorization URL.
    assert.equal(verifiers.length, 1)
    const derived = createHash('sha256').update(verifiers[0]).digest('base64url')
    assert.equal(derived, challenge)

    const exchange = calls[0]
    assert.equal(exchange.url, OAUTH.tokenEndpoint)
    assert.equal(exchange.method, 'POST')
    assert.match(headerOf(exchange, 'Content-Type'), /application\/x-www-form-urlencoded/)
    assert.equal(headerOf(exchange, 'User-Agent'), 'Go-http-client/2.0')
    const form = new URLSearchParams(exchange.body)
    assert.equal(form.get('grant_type'), 'authorization_code')
    assert.equal(form.get('code'), '4/0abc')
    assert.equal(form.get('client_id'), OAUTH.clientId)
    assert.equal(form.get('client_secret'), OAUTH.clientSecret)
    assert.equal(form.get('redirect_uri'), 'http://localhost:51121/oauth-callback')

    const userinfo = calls[1]
    assert.equal(userinfo.url, OAUTH.userinfoEndpoint)
    assert.equal(headerOf(userinfo, 'Authorization'), 'Bearer access-1')
    assert.match(headerOf(userinfo, 'User-Agent'), /^antigravity\/hub\/2\.40\.0 /)

    const load = calls[2]
    assert.equal(load.url, `${PROD}${API.loadCodeAssistPath}`)
    assert.deepEqual(JSON.parse(load.body), { metadata: { ideType: 'ANTIGRAVITY' } })
    assert.equal(headerOf(load, 'X-Client-Name'), 'antigravity')
    assert.equal(headerOf(load, 'X-Client-Version'), '2.40.0')
    assert.equal(calls.length, 3)

    const saved = await store.load()
    assert.equal(saved.email, 'user@example.com')
    assert.equal((await stat(file)).mode & 0o777, 0o600)
  })

  it('polls onboardUser when no project is provisioned and uses free-tier when needed', async (t) => {
    const calls = []
    const onboard = []
    let onboardCount = 0
    const { auth } = await makeAuth(t, {
      handler: loginFetch({
        calls,
        loadResponse: () => jsonResponse({ currentTier: { id: 'free-tier' } }),
        onboardResponses: [
          () => {
            onboardCount += 1
            return jsonResponse({ response: {} })
          },
          (record) => {
            onboardCount += 1
            onboard.push(record)
            return jsonResponse({ response: { cloudaicompanionProject: { id: 'proj-2' } } })
          },
        ],
      }),
    })
    const started = await auth.startLogin()
    const state = new URL(started.authorizeUrl).searchParams.get('state')
    const result = await auth.completeCallback(`http://localhost:51121/oauth-callback?code=abc&state=${state}`)
    assert.equal(onboardCount, 2)
    assert.equal(result.account.project, 'proj-2')
    assert.equal(result.account.tier, 'free-tier')
    assert.equal(result.account.tierLabel, 'Google AI Free')
    assert.equal(onboard[0].url, `${DAILY}${API.onboardUserPath}`)
    assert.deepEqual(JSON.parse(onboard[0].body), {
      tier_id: 'free-tier',
      cloudaicompanionProject: '',
      metadata: { ideType: 'ANTIGRAVITY' },
    })
    assert.match(headerOf(onboard[0], 'User-Agent'), /google-api-nodejs-client/)
  })

  it('parses projects as objects and prefers paidTier over currentTier', async (t) => {
    const { auth } = await makeAuth(t, {
      handler: loginFetch({
        loadResponse: () => jsonResponse({
          cloudaicompanionProject: { id: 'proj-obj' },
          paidTier: { id: 'g1-ultra-tier' },
          currentTier: { id: 'standard-tier' },
        }),
      }),
    })
    const started = await auth.startLogin()
    const state = new URL(started.authorizeUrl).searchParams.get('state')
    const result = await auth.completeCallback(`http://localhost:51121/oauth-callback?code=abc&state=${state}`)
    assert.equal(result.account.project, 'proj-obj')
    assert.equal(result.account.tier, 'g1-ultra-tier')
    assert.equal(result.account.tierLabel, 'Google AI Ultra')
  })

  it('rejects missing, malformed, mismatched and expired callbacks without losing a pending attempt', async (t) => {
    let now = 1_700_000_000_000
    const calls = []
    const { auth } = await makeAuth(t, { now: () => now, handler: loginFetch({ calls }) })
    await assert.rejects(auth.completeCallback('http://localhost:51121/oauth-callback?code=a&state=b'), error => error instanceof AuthError && error.code === 'login_failed' && /pending/i.test(error.message))

    const started = await auth.startLogin()
    const state = new URL(started.authorizeUrl).searchParams.get('state')
    await assert.rejects(auth.completeCallback('not a url'), error => error instanceof AuthError && error.code === 'invalid_callback')
    assert.equal(auth.safeState().login.pending, true)
    await assert.rejects(
      auth.completeCallback(`http://localhost:51121/oauth-callback?code=a&state=wrong`),
      error => error instanceof AuthError && error.code === 'state_mismatch',
    )
    assert.equal(auth.safeState().login.pending, true)
    await assert.rejects(
      auth.completeCallback(`http://localhost:51121/oauth-callback?error=access_denied&state=wrong`),
      error => error instanceof AuthError && error.code === 'state_mismatch',
    )
    assert.equal(auth.safeState().login.pending, true)
    await assert.rejects(auth.completeCallback(`ftp://localhost/cb?code=a&state=${state}`), error => error instanceof AuthError && error.code === 'invalid_callback')
    assert.equal(auth.safeState().login.pending, true)

    now += 600_001
    await assert.rejects(
      auth.completeCallback(`http://localhost:51121/oauth-callback?code=a&state=${state}`),
      error => error instanceof AuthError && error.code === 'login_failed' && /expired/i.test(error.message),
    )
    assert.equal(auth.safeState().login.pending, false)
    assert.equal(auth.safeState().login.error.code, 'login_failed')
    assert.equal(calls.length, 0)
  })

  it('records OAuth errors, missing codes and code exchange failures in login.error', async (t) => {
    const { auth, events } = await makeAuth(t)
    let started = await auth.startLogin()
    let state = new URL(started.authorizeUrl).searchParams.get('state')
    await assert.rejects(
      auth.completeCallback(`http://localhost:51121/oauth-callback?error=access_denied&error_description=User%20denied&state=${state}`),
      error => error instanceof AuthError && error.code === 'oauth_error' && /Google declined/.test(error.message) && /User denied/.test(error.message),
    )
    assert.equal(auth.safeState().login.pending, false)
    assert.equal(auth.safeState().login.error.code, 'oauth_error')
    assert.equal(auth.isLoggedIn(), false)

    started = await auth.startLogin()
    state = new URL(started.authorizeUrl).searchParams.get('state')
    await assert.rejects(
      auth.completeCallback(`http://localhost:51121/oauth-callback?state=${state}`),
      error => error instanceof AuthError && error.code === 'invalid_callback',
    )
    assert.equal(auth.safeState().login.error.code, 'invalid_callback')
    assert.equal(events.length, 0)
  })

  it('fails login cleanly on token rejection, missing refresh token, userinfo failure, registration failure and onboarding timeout', async (t) => {
    const scenarios = [
      {
        name: 'token rejected',
        handler: () => loginFetch({ calls: [], tokenResponse: () => jsonResponse({ error: 'invalid_grant', error_description: 'Bad code' }, { status: 400 }) }),
        pattern: /Google rejected the sign-in/,
      },
      {
        name: 'missing refresh',
        handler: () => loginFetch({ calls: [], tokenResponse: () => jsonResponse({ access_token: 'a', expires_in: 3600 }) }),
        pattern: /refresh token/,
      },
      {
        name: 'userinfo failure',
        handler: () => loginFetch({ calls: [], userinfoResponse: () => new Response('nope', { status: 500 }) }),
        pattern: /account lookup failed/,
      },
      {
        name: 'registration failure',
        handler: () => loginFetch({ calls: [], loadResponse: () => jsonResponse({ error: { code: 500, message: 'boom' } }, { status: 500 }) }),
        pattern: /account setup failed/,
      },
      {
        name: 'registration validation',
        handler: () => loginFetch({
          calls: [],
          loadResponse: () => jsonResponse({ error: { code: 403, message: 'Validation required', details: [{ reason: 'VALIDATION_REQUIRED', metadata: { validation_url: VERIFICATION_URL } }] } }, { status: 403 }),
        }),
        pattern: /Verify your Google account at/,
      },
      {
        name: 'onboard timeout',
        handler: () => loginFetch({ calls: [], loadResponse: () => jsonResponse({ currentTier: { id: 'free-tier' } }), onboardResponses: [() => jsonResponse({ response: {} })] }),
        pattern: /did not finish in time/,
      },
    ]
    for (const scenario of scenarios) {
      const { auth, store, events } = await makeAuth(t, { handler: scenario.handler(), onboardAttempts: 2 })
      const started = await auth.startLogin()
      const state = new URL(started.authorizeUrl).searchParams.get('state')
      await assert.rejects(
        auth.completeCallback(`http://localhost:51121/oauth-callback?code=abc&state=${state}`),
        error => error instanceof AuthError && error.code === 'login_failed' && scenario.pattern.test(error.message),
        scenario.name,
      )
      assert.equal(auth.isLoggedIn(), false, scenario.name)
      assert.equal(auth.safeState().login.pending, false, scenario.name)
      assert.equal(auth.safeState().login.error.code, 'login_failed', scenario.name)
      assert.equal(await store.load(), null, scenario.name)
      assert.deepEqual(events, [], scenario.name)
    }
  })

  it('reports a save failure and leaves the user signed out', async (t) => {
    const inner = new AuthStore(join(await tempDir(t), 'auth.json'))
    const failingStore = {
      load: () => inner.load(),
      clear: () => inner.clear(),
      save: async () => {
        throw new Error('disk full')
      },
    }
    const calls = []
    const { auth } = await makeAuth(t, { store: failingStore, handler: loginFetch({ calls }) })
    const started = await auth.startLogin()
    const state = new URL(started.authorizeUrl).searchParams.get('state')
    await assert.rejects(
      auth.completeCallback(`http://localhost:51121/oauth-callback?code=abc&state=${state}`),
      error => error instanceof AuthError && error.code === 'login_failed' && /Could not save/.test(error.message),
    )
    assert.equal(auth.isLoggedIn(), false)
    assert.equal(auth.safeState().login.pending, false)
  })

  it('serves the loopback callback listener: 404 path, 400 bad state and success', async (t) => {
    const port = await freePort()
    const calls = []
    const { auth, store, events } = await makeAuth(t, {
      callbackPort: port,
      redirectUri: `http://localhost:${port}/oauth-callback`,
      handler: loginFetch({ calls }),
    })
    const started = await auth.startLogin()
    assert.equal(started.manualOnly, false)
    const state = new URL(started.authorizeUrl).searchParams.get('state')
    const base = `http://127.0.0.1:${port}`

    const notFound = await fetch(`${base}/other`)
    assert.equal(notFound.status, 404)
    assert.equal(auth.safeState().login.pending, true)

    const badState = await fetch(`${base}/oauth-callback?code=abc&state=wrong`)
    assert.equal(badState.status, 400)
    assert.match(await badState.text(), /state does not match/i)
    assert.equal(auth.safeState().login.pending, true)

    const success = await fetch(`${base}/oauth-callback?code=4%2Fok&state=${state}`)
    assert.equal(success.status, 200)
    const html = await success.text()
    assert.match(html, /DSH/)
    assert.match(html, /Gemini/)
    assert.equal(auth.safeState().login.pending, false)
    assert.equal(auth.isLoggedIn(), true)
    assert.equal((await store.load()).email, 'user@example.com')
    assert.deepEqual(events, [{ reason: 'login' }])
  })

  it('serves an OAuth error on the loopback listener', async (t) => {
    const port = await freePort()
    const calls = []
    const { auth } = await makeAuth(t, {
      callbackPort: port,
      redirectUri: `http://localhost:${port}/oauth-callback`,
      handler: loginFetch({ calls }),
    })
    const started = await auth.startLogin()
    const state = new URL(started.authorizeUrl).searchParams.get('state')
    const response = await fetch(`http://127.0.0.1:${port}/oauth-callback?error=access_denied&error_description=User%20denied&state=${state}`)
    assert.equal(response.status, 400)
    assert.match(await response.text(), /User denied/)
    assert.equal(auth.safeState().login.pending, false)
    assert.equal(auth.safeState().login.error.code, 'oauth_error')
    assert.equal(calls.length, 0)
  })

  it('refreshes tokens single-flight, preemptively, and persists rotated refresh tokens', async (t) => {
    const calls = []
    let tokenCalls = 0
    let release
    const gate = new Promise(resolve => { release = resolve })
    const { auth, store } = await makeAuth(t, {
      handler: loginFetch({
        calls,
        refreshResponse: async () => {
          tokenCalls += 1
          await gate
          return jsonResponse({ access_token: 'access-2', expires_in: 1800, refresh_token: 'refresh-2' })
        },
      }),
    })
    const expired = {
      accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: 1_700_000_000_000 + 60_000,
      email: 'user@example.com', project: 'proj-1', tier: 'g1-pro-tier', signedInAt: 1_699_999_000_000,
    }
    auth.session = expired
    const firstPromise = auth.getAccessToken()
    const secondPromise = auth.getAccessToken()
    await new Promise(resolve => setImmediate(resolve))
    release()
    const [first, second] = await Promise.all([firstPromise, secondPromise])
    assert.equal(first, 'access-2')
    assert.equal(second, 'access-2')
    assert.equal(tokenCalls, 1)
    const refreshCall = calls.find(call => call.url === OAUTH.tokenEndpoint)
    assert.equal(refreshCall.method, 'POST')
    assert.equal(headerOf(refreshCall, 'User-Agent'), 'Go-http-client/2.0')
    const form = new URLSearchParams(refreshCall.body)
    assert.equal(form.get('grant_type'), 'refresh_token')
    assert.equal(form.get('refresh_token'), 'refresh-1')
    assert.equal(form.get('client_id'), OAUTH.clientId)
    assert.equal(form.get('client_secret'), OAUTH.clientSecret)
    assert.equal(auth.getSession().accessToken, 'access-2')
    assert.equal(auth.getSession().refreshToken, 'refresh-2')
    assert.equal(auth.getSession().expiresAt, 1_700_000_000_000 + 1_800_000)
    assert.equal((await store.load()).refreshToken, 'refresh-2')
  })

  it('reuses a valid access token and refreshes a forced token', async (t) => {
    const calls = []
    const { auth } = await makeAuth(t, { handler: loginFetch({ calls }) })
    auth.session = {
      accessToken: 'valid-token', refreshToken: 'refresh-1', expiresAt: 1_700_000_000_000 + 3_600_000,
      email: 'user@example.com', project: 'proj-1', tier: 'g1-pro-tier', signedInAt: 1_699_999_000_000,
    }
    assert.equal(await auth.getAccessToken(), 'valid-token')
    assert.equal(calls.length, 0)
    assert.equal(await auth.getAccessToken({ force: true }), 'access-2')
    assert.equal(calls.length, 1)
  })

  it('clears the session and emits reauth on permanent refresh errors', async (t) => {
    const calls = []
    const { auth, store, events } = await makeAuth(t, {
      handler: loginFetch({
        calls,
        refreshResponse: () => jsonResponse({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, { status: 400 }),
      }),
    })
    await store.save({
      accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: 1_700_000_000_000 + 10_000,
      email: 'user@example.com', project: 'proj-1', tier: 'g1-pro-tier', signedInAt: 1_699_999_000_000,
    })
    await auth.init()
    await assert.rejects(
      auth.getAccessToken(),
      error => error instanceof AuthError && error.code === 'reauth_required' && /Settings → Gemini/.test(error.message),
    )
    assert.equal(auth.isLoggedIn(), false)
    assert.equal(auth.getSession(), null)
    assert.equal(await store.load(), null)
    assert.deepEqual(events, [{ reason: 'reauth' }])
    const state = auth.safeState()
    assert.equal(state.loggedIn, false)
    assert.equal(state.login.error.code, 'reauth_required')
    await assert.rejects(auth.getAccessToken(), error => error instanceof AuthError && error.code === 'not_logged_in')
  })

  it('keeps the session on transient refresh failures', async (t) => {
    const calls = []
    let mode = 'http'
    const { auth, store, events } = await makeAuth(t, {
      handler: loginFetch({
        calls,
        refreshResponse: () => {
          if (mode === 'network') throw new TypeError('fetch failed')
          return jsonResponse({ error: 'unavailable' }, { status: 503, headers: { 'Retry-After': '30' } })
        },
      }),
    })
    const saved = {
      accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: 1_700_000_000_000 + 10_000,
      email: 'user@example.com', project: 'proj-1', tier: 'g1-pro-tier', signedInAt: 1_699_999_000_000,
    }
    await store.save(saved)
    await auth.init()
    await assert.rejects(
      auth.getAccessToken(),
      error => error instanceof AuthError && error.code === 'refresh_failed' && error.status === 503 && error.retryAfterMs === 30_000,
    )
    assert.equal(auth.isLoggedIn(), true)
    assert.equal(auth.getSession().refreshToken, 'refresh-1')
    assert.equal((await store.load()).refreshToken, 'refresh-1')
    assert.deepEqual(events, [])

    mode = 'network'
    await assert.rejects(
      auth.getAccessToken({ force: true }),
      error => error instanceof AuthError && error.code === 'refresh_failed' && /Could not reach Google/.test(error.message),
    )
    assert.equal(auth.isLoggedIn(), true)
  })

  it('does not clear a newer session when an old refresh fails late', async (t) => {
    let release
    const gate = new Promise(resolve => { release = resolve })
    const { auth, store, events } = await makeAuth(t, {
      handler: loginFetch({
        refreshResponse: async () => {
          await gate
          return jsonResponse({ error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }, { status: 400 })
        },
      }),
    })
    const oldSession = {
      accessToken: 'old-access', refreshToken: 'old-refresh', expiresAt: 1_700_000_000_000 + 10_000,
      email: 'old@example.com', project: 'proj-old', tier: 'g1-pro-tier', signedInAt: 1_699_999_000_000,
    }
    await store.save(oldSession)
    await auth.init()
    const lateRefresh = auth.getAccessToken()
    await new Promise(resolve => setImmediate(resolve))

    // Simulate an account switch: the old session is replaced before the
    // in-flight refresh settles with invalid_grant.
    const newSession = {
      accessToken: 'new-access', refreshToken: 'new-refresh', expiresAt: 1_700_000_000_000 + 3_600_000,
      email: 'new@example.com', project: 'proj-new', tier: 'g1-pro-tier', signedInAt: 1_700_000_000_000,
    }
    auth.session = newSession
    await store.save(newSession)

    release()
    await assert.rejects(lateRefresh, error => error instanceof AuthError && error.code === 'reauth_required')
    assert.equal(auth.isLoggedIn(), true)
    assert.equal(auth.getSession(), newSession)
    assert.equal((await store.load()).refreshToken, 'new-refresh')
    assert.deepEqual(events, [])
    assert.equal(auth.safeState().login.error, null)
  })

  it('handles a missing refresh token during refresh', async (t) => {
    const calls = []
    const { auth, events } = await makeAuth(t, { handler: loginFetch({ calls }) })
    auth.session = {
      accessToken: 'access-1', expiresAt: 1_700_000_000_000 + 10_000,
      email: 'user@example.com', project: 'proj-1', tier: 'g1-pro-tier', signedInAt: 1_699_999_000_000,
    }
    await assert.rejects(
      auth.getAccessToken(),
      error => error instanceof AuthError && error.code === 'reauth_required' && /refresh token/.test(error.message),
    )
    assert.equal(auth.getSession(), null)
    assert.deepEqual(events, [{ reason: 'reauth' }])
  })

  it('logs out with best-effort revocation and clears local state', async (t) => {
    const calls = []
    const { auth, store, events } = await makeAuth(t, { handler: loginFetch({ calls }) })
    await store.save({
      accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: 1_700_003_600_000,
      email: 'user@example.com', project: 'proj-1', tier: 'g1-pro-tier', signedInAt: 1_699_999_000_000,
    })
    await auth.init()
    const result = await auth.logout({ revoke: true })
    assert.deepEqual(result, { revoked: true })
    assert.equal(auth.isLoggedIn(), false)
    assert.equal(await store.load(), null)
    assert.deepEqual(events, [{ reason: 'logout' }])
    const revoke = calls.find(call => call.url === OAUTH.revokeEndpoint)
    assert.equal(revoke.method, 'POST')
    assert.equal(new URLSearchParams(revoke.body).get('token'), 'refresh-1')
    assert.equal(headerOf(revoke, 'User-Agent'), 'Go-http-client/2.0')
    assert.equal(revoke.url.includes('refresh-1'), false)
  })

  it('warns when revocation fails but still clears local state', async (t) => {
    const calls = []
    const { auth, store, events } = await makeAuth(t, {
      handler: loginFetch({ calls, refreshResponse: () => new Response('', { status: 200 }) }),
    })
    await store.save({
      accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: 1_700_003_600_000,
      email: 'user@example.com', project: 'proj-1', tier: 'g1-pro-tier', signedInAt: 1_699_999_000_000,
    })
    await auth.init()
    const failingFetch = async (url, init) => {
      if (url === OAUTH.revokeEndpoint) return new Response('nope', { status: 500 })
      return jsonResponse({})
    }
    auth.fetch = failingFetch
    const result = await auth.logout({ revoke: true })
    assert.equal(result.revoked, false)
    assert.match(result.warning, /did not confirm/)
    assert.equal(auth.isLoggedIn(), false)
    assert.deepEqual(events, [{ reason: 'logout' }])

    await store.save({
      accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: 1_700_003_600_000,
      email: 'user@example.com', project: 'proj-1', tier: 'g1-pro-tier', signedInAt: 1_699_999_000_000,
    })
    await auth.init()
    auth.fetch = async () => {
      throw new TypeError('network down')
    }
    const networkResult = await auth.logout({ revoke: true })
    assert.equal(networkResult.revoked, false)
    assert.match(networkResult.warning, /could not be reached/)

    await store.save({
      accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: 1_700_003_600_000,
      email: 'user@example.com', project: 'proj-1', tier: 'g1-pro-tier', signedInAt: 1_699_999_000_000,
    })
    await auth.init()
    const noRevoke = await auth.logout({ revoke: false })
    assert.deepEqual(noRevoke, { revoked: false })
    assert.equal(auth.isLoggedIn(), false)
  })

  it('cancels pending flows on logout and stops everything on dispose', async (t) => {
    const { auth } = await makeAuth(t)
    await auth.startLogin()
    await auth.logout({ revoke: false })
    assert.equal(auth.safeState().login.pending, false)
    assert.equal(auth.safeState().login.error, null)

    await auth.startLogin()
    const started = auth.safeState().login
    auth.dispose()
    assert.equal(auth.safeState().login.pending, false)
    assert.equal(started.pending, true)
    await assert.rejects(auth.getAccessToken(), error => error instanceof AuthError && error.code === 'disposed')
    await assert.rejects(auth.startLogin(), error => error instanceof AuthError && error.code === 'disposed')
    await assert.rejects(auth.completeCallback('http://localhost:51121/oauth-callback?code=a&state=b'), error => error instanceof AuthError && error.code === 'disposed')
  })
})

// ---------------------------------------------------------------------------
// GeminiUpstream
// ---------------------------------------------------------------------------

/** Build an upstream client with a temp cache file. */
async function makeUpstream(t, options = {}) {
  const dir = options.dir ?? await tempDir(t)
  const cachePath = options.cachePath ?? join(dir, 'cache.json')
  const auth = options.auth ?? makeFakeAuth()
  let now = options.now ?? 1_700_000_000_000
  const upstream = new GeminiUpstream({
    auth,
    fetch: options.fetch,
    version: options.version ?? fakeVersion(),
    cachePath,
    now: () => now,
    baseURLs: { prodBase: PROD, dailyBase: DAILY },
  })
  await upstream.init()
  t.after(() => upstream.dispose())
  return { upstream, auth, cachePath, dir, setNow: (value) => { now = value } }
}

const availableModels = {
  models: {
    'gemini-3.1-pro-high': { displayName: 'Gemini 3.1 Pro (High)', maxTokens: 1_048_576, maxOutputTokens: 65_536 },
    'gemini-3.1-pro-low': { maxTokens: 1_000_000, maxOutputTokens: 32_000 },
    'gemini-3.1-flash-image': { displayName: 'Gemini 3.1 Flash Image' },
    'gemini-4-argon-disabled': { disabled: true, tagDescription: 'Needs Ultra' },
    'chat_internal': {},
  },
}

describe('GeminiUpstream catalog', () => {
  it('returns the fallback catalog when signed out and tolerates missing/corrupt cache files', async (t) => {
    const dir = await tempDir(t)
    const corruptPath = join(dir, 'cache.json')
    await writeFile(corruptPath, '{oops', { mode: 0o600 })
    const { fetch, calls } = makeFetch(() => {
      throw new Error('must not fetch')
    })
    const { upstream } = await makeUpstream(t, { fetch, auth: makeFakeAuth({ loggedIn: false }), dir, cachePath: corruptPath })
    const catalog = await upstream.getCatalog()
    assert.equal(catalog.source, 'fallback')
    assert.equal(catalog.stale, false)
    assert.equal(catalog.error, undefined)
    assert.equal(catalog.chat.length > 0, true)
    assert.deepEqual(catalog.chat.map(entry => entry.id), ['gemini-3.1-pro', 'gemini-3.7-flash-high', 'gemini-3-flash'])
    assert.equal(catalog.image.some(entry => entry.id === 'gemini-3.1-flash-image'), true)
    assert.equal(calls.length, 0)
    assert.equal(await upstream.getQuota(), null)

    const forced = await upstream.getCatalog({ force: true })
    assert.equal(forced.source, 'fallback')
  })

  it('fetches, caches and reuses the live catalog', async (t) => {
    const calls = []
    const { fetch } = makeFetch((record) => {
      calls.push(record)
      return jsonResponse(availableModels)
    })
    const auth = makeFakeAuth()
    const { upstream, cachePath, setNow } = await makeUpstream(t, { fetch, auth })
    const live = await upstream.getCatalog()
    assert.equal(live.source, 'live')
    assert.equal(live.stale, false)
    assert.equal(live.fetchedAt, 1_700_000_000_000)
    assert.deepEqual(live.chat.map(entry => entry.id), ['gemini-3.1-pro'])
    assert.deepEqual(live.chat[0].variants, { low: 'gemini-3.1-pro-low', high: 'gemini-3.1-pro-high' })
    assert.deepEqual(live.image, [{ id: 'gemini-3.1-flash-image', name: 'Gemini 3.1 Flash Image' }])
    assert.deepEqual(live.unavailable, { 'gemini-4-argon-disabled': 'Needs Ultra' })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, `${PROD}${API.fetchModelsPath}`)
    assert.equal(calls[0].method, 'POST')
    assert.equal(headerOf(calls[0], 'Authorization'), 'Bearer token-1')
    assert.deepEqual(JSON.parse(calls[0].body), { project: 'proj-1' })

    const cached = await upstream.getCatalog()
    assert.equal(cached.source, 'cache')
    assert.equal(cached.stale, false)
    assert.equal(calls.length, 1)

    const forced = await upstream.getCatalog({ force: true })
    assert.equal(forced.source, 'live')
    assert.equal(calls.length, 2)

    const raw = JSON.parse(await readFile(cachePath, 'utf8'))
    assert.equal(raw.catalog.entries.length, 4)
    assert.equal((await stat(cachePath)).mode & 0o777, 0o600)

    setNow(1_700_000_000_000 + CATALOG_TTL_MS + 1)
    const refreshed = await upstream.getCatalog()
    assert.equal(refreshed.source, 'live')
    assert.equal(calls.length, 3)
  })

  it('falls back from prod to daily and shares one in-flight fetch', async (t) => {
    const calls = []
    let release
    const gate = new Promise(resolve => { release = resolve })
    const { fetch } = makeFetch(async (record) => {
      calls.push(record)
      if (record.url.startsWith(PROD)) return new Response('down', { status: 503 })
      await gate
      return jsonResponse(availableModels)
    })
    const { upstream } = await makeUpstream(t, { fetch })
    const first = upstream.getCatalog()
    const second = upstream.getCatalog()
    release()
    const [a, b] = await Promise.all([first, second])
    assert.equal(a.source, 'live')
    assert.equal(b.source, 'live')
    assert.deepEqual(calls.map(call => call.url), [`${PROD}${API.fetchModelsPath}`, `${DAILY}${API.fetchModelsPath}`])
    assert.equal(a.chat.length, 1)
  })

  it('serves stale cache or fallback on failure without throwing', async (t) => {
    let failing = false
    const calls = []
    const { fetch } = makeFetch((record) => {
      calls.push(record)
      if (failing) return new Response('down', { status: 503 })
      return jsonResponse(availableModels)
    })
    const { upstream, setNow } = await makeUpstream(t, { fetch })
    await upstream.getCatalog()
    assert.equal(calls.length, 1)

    failing = true
    setNow(1_700_000_000_000 + CATALOG_TTL_MS + 1)
    const stale = await upstream.getCatalog()
    assert.equal(stale.source, 'cache')
    assert.equal(stale.stale, true)
    assert.equal(stale.error.code, 'SERVER')
    assert.match(stale.error.message, /Try again later/)
    assert.equal(stale.chat.length, 1)
    assert.equal(calls.length, 3)

    // No cache at all: fallback list plus the failure summary.
    const fresh = await makeUpstream(t, { fetch })
    const fallback = await fresh.upstream.getCatalog()
    assert.equal(fallback.source, 'fallback')
    assert.equal(fallback.stale, false)
    assert.equal(fallback.error.code, 'SERVER')
    assert.equal(fallback.chat.length > 0, true)
  })

  it('omits the project key when the session has none, and maps auth errors to fallback', async (t) => {
    let body
    const { fetch } = makeFetch((record) => {
      body = JSON.parse(record.body)
      return jsonResponse(availableModels)
    })
    const auth = makeFakeAuth({ session: { email: 'user@example.com' } })
    const { upstream } = await makeUpstream(t, { fetch, auth })
    await upstream.getCatalog()
    assert.deepEqual(body, {})

    const { fetch: failingFetch } = makeFetch(() => {
      throw new Error('must not fetch')
    })
    const authError = new AuthError('reauth_required')
    const authFail = makeFakeAuth({ tokenError: authError })
    const failed = await makeUpstream(t, { fetch: failingFetch, auth: authFail })
    const result = await failed.upstream.getCatalog()
    assert.equal(result.source, 'fallback')
    assert.equal(result.error.code, 'AUTH')
    assert.match(result.error.message, /Settings → Gemini/)
  })

  it('rethrows caller aborts without cancelling shared work', async (t) => {
    let release
    const gate = new Promise(resolve => { release = resolve })
    const calls = []
    const { fetch } = makeFetch(async (record) => {
      calls.push(record)
      await gate
      return jsonResponse(availableModels)
    })
    const { upstream } = await makeUpstream(t, { fetch })
    const controller = new AbortController()
    const pending = upstream.getCatalog({ signal: controller.signal })
    controller.abort()
    await assert.rejects(pending, error => error.name === 'AbortError')
    assert.equal(calls.length, 1)
    const shared = upstream.catalogPromise
    release()
    await shared
    const after = await upstream.getCatalog()
    assert.equal(after.source, 'cache')
    assert.equal(calls.length, 1)

    const already = new AbortController()
    already.abort()
    await assert.rejects(upstream.getCatalog({ signal: already.signal }), error => error.name === 'AbortError')
  })
})

describe('GeminiUpstream quota', () => {
  const summary = {
    description: 'Quota',
    groups: [{
      displayName: 'Gemini Models',
      description: 'Gemini',
      buckets: [
        { bucketId: 'gemini-weekly', displayName: 'Weekly limit', window: 'weekly', remainingFraction: 0.75, resetTime: '2026-12-26T00:00:00Z' },
        { bucketId: 'gemini-5h', displayName: '5-hour limit', window: '5h', remainingFraction: 1, resetTime: '2026-12-25T18:00:00Z' },
      ],
    }],
  }
  const modelQuota = {
    buckets: [
      { modelId: 'gemini-3.1-pro', remainingFraction: 0.5, resetTime: '2026-12-26T00:00:00Z' },
      { modelId: 'gemini-3-flash', remainingFraction: 0.2 },
    ],
  }

  it('fetches and caches the quota summary, and refreshes after the TTL', async (t) => {
    const calls = []
    const { fetch } = makeFetch((record) => {
      calls.push(record)
      return jsonResponse(summary)
    })
    const { upstream, setNow } = await makeUpstream(t, { fetch })
    const live = await upstream.getQuota()
    assert.equal(live.source, 'summary')
    assert.equal(live.stale, false)
    assert.equal(live.fetchedAt, 1_700_000_000_000)
    assert.equal(live.groups[0].buckets[0].usedPercent, 25)
    assert.equal(live.groups[0].buckets[0].remaining, 0.75)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, `${DAILY}${API.quotaSummaryPath}`)
    assert.deepEqual(JSON.parse(calls[0].body), { project: 'proj-1' })
    assert.equal(headerOf(calls[0], 'Authorization'), 'Bearer token-1')

    const cached = await upstream.getQuota()
    assert.equal(cached.source, 'cache')
    assert.equal(cached.stale, false)
    assert.equal(calls.length, 1)

    setNow(1_700_000_000_000 + QUOTA_TTL_MS + 1)
    const refreshed = await upstream.getQuota()
    assert.equal(refreshed.source, 'summary')
    assert.equal(calls.length, 2)

    const forced = await upstream.getQuota({ force: true })
    assert.equal(forced.source, 'summary')
    assert.equal(calls.length, 3)
  })

  it('tries prod after daily and falls back to per-model quota when the summary is empty', async (t) => {
    const calls = []
    const { fetch } = makeFetch((record) => {
      calls.push(record)
      if (record.url === `${DAILY}${API.quotaSummaryPath}`) return jsonResponse({ groups: [] })
      if (record.url === `${PROD}${API.quotaSummaryPath}`) return jsonResponse(summary)
      throw new Error(`unexpected ${record.url}`)
    })
    const { upstream } = await makeUpstream(t, { fetch })
    const result = await upstream.getQuota()
    assert.equal(result.source, 'summary')
    assert.deepEqual(calls.map(call => call.url), [`${DAILY}${API.quotaSummaryPath}`, `${PROD}${API.quotaSummaryPath}`])

    const calls2 = []
    const { fetch: fetch2 } = makeFetch((record) => {
      calls2.push(record)
      if (record.url.endsWith(API.quotaSummaryPath)) return jsonResponse({ groups: [] })
      if (record.url === `${DAILY}${API.quotaPath}`) return jsonResponse(modelQuota)
      throw new Error(`unexpected ${record.url}`)
    })
    const second = await makeUpstream(t, { fetch: fetch2 })
    const fallback = await second.upstream.getQuota()
    assert.equal(fallback.source, 'models')
    assert.deepEqual(fallback.groups[0].buckets.map(bucket => bucket.id), ['gemini-3.1-pro', 'gemini-3-flash'])
    assert.equal(fallback.groups[0].name, 'Gemini Models')
    assert.deepEqual(calls2.map(call => call.url), [
      `${DAILY}${API.quotaSummaryPath}`, `${PROD}${API.quotaSummaryPath}`, `${DAILY}${API.quotaPath}`,
    ])
  })

  it('returns stale cache with an error, or throws with retry facts when no cache exists', async (t) => {
    let failing = false
    const { fetch } = makeFetch((record) => {
      if (failing) {
        if (record.url === `${DAILY}${API.quotaSummaryPath}`) {
          return jsonResponse({ error: { code: 429, message: 'Quota exceeded for the weekly limit' } }, { status: 429, headers: { 'Retry-After': '60' } })
        }
        return new Response('down', { status: 503 })
      }
      return jsonResponse(summary)
    })
    const { upstream, setNow } = await makeUpstream(t, { fetch })
    await upstream.getQuota()

    failing = true
    setNow(1_700_000_000_000 + QUOTA_TTL_MS + 1)
    const stale = await upstream.getQuota()
    assert.equal(stale.source, 'cache')
    assert.equal(stale.stale, true)
    assert.equal(stale.groups.length, 1)
    assert.equal(typeof stale.error.message, 'string')
    assert.equal(stale.error.code === 'QUOTA' || stale.error.code === 'SERVER', true)

    const fresh = await makeUpstream(t, { fetch })
    await assert.rejects(
      fresh.upstream.getQuota(),
      error => error instanceof UpstreamError
        && error.retryAfterMs === 60_000
        && (error.status === 429 || error.status === 503),
    )
  })

  it('shares one quota fetch across concurrent callers and rethrows aborts', async (t) => {
    let release
    const gate = new Promise(resolve => { release = resolve })
    const calls = []
    const { fetch } = makeFetch(async (record) => {
      calls.push(record)
      await gate
      return jsonResponse(summary)
    })
    const { upstream } = await makeUpstream(t, { fetch })
    const first = upstream.getQuota()
    const second = upstream.getQuota()
    release()
    const [a, b] = await Promise.all([first, second])
    assert.equal(a.source, 'summary')
    assert.equal(b.source, 'summary')
    assert.equal(calls.length, 1)

    const { fetch: gated } = makeFetch(async (record) => {
      calls.push(record)
      await new Promise(resolve => setTimeout(resolve, 20))
      return jsonResponse(summary)
    })
    const other = await makeUpstream(t, { fetch: gated })
    const controller = new AbortController()
    const pending = other.upstream.getQuota({ force: true, signal: controller.signal })
    controller.abort()
    await assert.rejects(pending, error => error.name === 'AbortError')
    await other.upstream.quotaPromise?.catch(() => {})
  })
})

describe('GeminiUpstream generation', () => {
  it('streams chat with Antigravity headers and a stable session header', async (t) => {
    const calls = []
    const { fetch } = makeFetch((record) => {
      calls.push(record)
      return sseResponse([{ response: { candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }] } }])
    })
    const { upstream } = await makeUpstream(t, { fetch })
    const envelope = buildChatEnvelope({
      model: 'gemini-3.1-pro', upstreamModel: 'gemini-3.1-pro-high', project: 'proj-1',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }], sessionId: 'sess-1',
    })
    const response = await upstream.streamChat(envelope, { model: 'gemini-3.1-pro-high' })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'text/event-stream')
    assert.equal(calls.length, 1)
    const call = calls[0]
    assert.equal(call.url, `${DAILY}${API.streamPath}`)
    assert.equal(call.method, 'POST')
    assert.equal(headerOf(call, 'Authorization'), 'Bearer token-1')
    assert.equal(headerOf(call, 'Accept'), 'text/event-stream')
    assert.equal(headerOf(call, 'X-Client-Name'), 'antigravity')
    assert.equal(headerOf(call, 'X-Machine-Session-Id'), 'sess-1')
    assert.match(headerOf(call, 'User-Agent'), /^antigravity\/hub\/2\.40\.0 /)
    const sent = JSON.parse(call.body)
    assert.equal(sent.model, 'gemini-3.1-pro-high')
    assert.equal(sent.requestType, 'agent')
    assert.equal(sent.request.sessionId, 'sess-1')
  })

  it('refreshes once on 401 and retries with the new token', async (t) => {
    const calls = []
    const { fetch } = makeFetch((record) => {
      calls.push(record)
      if (calls.length === 1) return new Response('unauthorized', { status: 401 })
      return sseResponse([{ response: { candidates: [{ finishReason: 'STOP' }] } }])
    })
    const auth = makeFakeAuth({ tokenFor: (force) => (force ? 'token-2' : 'token-1') })
    const { upstream } = await makeUpstream(t, { fetch, auth })
    const envelope = { model: 'gemini-3.1-pro-high', request: { contents: [], sessionId: 's' } }
    const response = await upstream.streamChat(envelope, { model: 'gemini-3.1-pro-high' })
    assert.equal(response.status, 200)
    assert.equal(calls.length, 2)
    assert.equal(headerOf(calls[0], 'Authorization'), 'Bearer token-1')
    assert.equal(headerOf(calls[1], 'Authorization'), 'Bearer token-2')
    assert.deepEqual(auth.calls, [{ force: false }, { force: true }])
  })

  it('classifies non-2xx responses and preserves retry and validation facts', async (t) => {
    const quota = makeFetch(() => jsonResponse({
      error: { code: 429, message: 'Quota exceeded for the weekly limit', status: 'RESOURCE_EXHAUSTED' },
    }, { status: 429, headers: { 'Retry-After': '120' } }))
    const { upstream: quotaUpstream } = await makeUpstream(t, { fetch: quota.fetch })
    await assert.rejects(
      quotaUpstream.streamChat({ model: 'gemini-3.1-pro-high', request: {} }, { model: 'gemini-3.1-pro-high' }),
      error => error instanceof UpstreamError && error.kind === 'quota' && error.status === 429 && error.retryAfterMs === 120_000,
    )

    const validation = makeFetch(() => jsonResponse({
      error: {
        code: 403,
        message: 'Validation required',
        status: 'PERMISSION_DENIED',
        details: [{ reason: 'VALIDATION_REQUIRED', metadata: { validation_url: VERIFICATION_URL } }],
      },
    }, { status: 403 }))
    const { upstream: validationUpstream } = await makeUpstream(t, { fetch: validation.fetch })
    await assert.rejects(
      validationUpstream.streamChat({ model: 'gemini-3-pro-image', request: {} }, { model: 'gemini-3-pro-image' }),
      error => error instanceof UpstreamError
        && error.kind === 'validation'
        && error.validationUrl === VERIFICATION_URL
        && error.model === 'gemini-3-pro-image'
        && /gemini-3\.1-flash-image/.test(error.message),
    )

    const authFail = makeFetch(() => new Response('nope', { status: 401 }))
    const { upstream: authUpstream } = await makeUpstream(t, { fetch: authFail.fetch })
    await assert.rejects(
      authUpstream.streamChat({ model: 'gemini-3.1-pro-high', request: {} }, { model: 'gemini-3.1-pro-high' }),
      error => error instanceof UpstreamError && error.kind === 'auth',
    )
  })

  it('maps network failures and aborts to transport/aborted errors', async (t) => {
    const network = makeFetch(() => {
      throw new TypeError('fetch failed')
    })
    const { upstream } = await makeUpstream(t, { fetch: network.fetch })
    await assert.rejects(
      upstream.streamChat({ model: 'gemini-3.1-pro-high', request: {} }, { model: 'gemini-3.1-pro-high' }),
      error => error instanceof UpstreamError && error.kind === 'transport' && /Settings → Gemini/.test(error.message),
    )

    const controller = new AbortController()
    controller.abort()
    const noFetch = makeFetch(() => {
      throw new Error('must not fetch')
    })
    const { upstream: abortedUpstream } = await makeUpstream(t, { fetch: noFetch.fetch })
    await assert.rejects(
      abortedUpstream.streamChat({ model: 'gemini-3.1-pro-high', request: {} }, { model: 'gemini-3.1-pro-high', signal: controller.signal }),
      error => error instanceof UpstreamError && error.kind === 'aborted',
    )
    assert.equal(noFetch.calls.length, 0)

    const failing = makeFetch(() => {
      const error = new Error('aborted by user')
      error.name = 'AbortError'
      throw error
    })
    const { upstream: aborting } = await makeUpstream(t, { fetch: failing.fetch })
    const live = new AbortController()
    await assert.rejects(
      aborting.streamChat({ model: 'gemini-3.1-pro-high', request: {} }, { model: 'gemini-3.1-pro-high', signal: live.signal }),
      error => error instanceof UpstreamError && error.kind === 'aborted',
    )
  })

  it('propagates AuthError from the auth manager', async (t) => {
    const { fetch } = makeFetch(() => {
      throw new Error('must not fetch')
    })
    const auth = makeFakeAuth({ tokenError: new AuthError('reauth_required') })
    const { upstream } = await makeUpstream(t, { fetch, auth })
    await assert.rejects(
      upstream.streamChat({ model: 'gemini-3.1-pro-high', request: {} }, { model: 'gemini-3.1-pro-high' }),
      error => error instanceof AuthError && error.code === 'reauth_required',
    )
  })

  it('generates images from SSE frames with the image_gen envelope', async (t) => {
    const calls = []
    const { fetch } = makeFetch((record) => {
      calls.push(record)
      return sseResponse([
        { response: { candidates: [{ content: { parts: [{ text: 'Here is your cat.' }] } }] } },
        {
          response: {
            candidates: [{
              content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AAA' } }, { inlineData: { mimeType: 'image/png', data: 'AAA' } }] },
              finishReason: 'STOP',
            }],
          },
        },
      ])
    })
    const { upstream } = await makeUpstream(t, { fetch, now: 1_700_000_000_000 })
    const result = await upstream.generateImages({
      prompt: 'A cat',
      model: 'gemini-3-pro-image',
      referenceImages: [{ mediaType: 'image/jpeg', dataBase64: 'REF' }],
      aspectRatio: '16:9',
      imageSize: '2K',
      sessionId: 'sess-img',
    })
    assert.deepEqual(result, {
      images: [{ mediaType: 'image/png', dataBase64: 'AAA' }],
      texts: ['Here is your cat.'],
      text: 'Here is your cat.',
      model: 'gemini-3-pro-image',
    })
    const call = calls[0]
    assert.equal(call.url, `${DAILY}${API.streamPath}`)
    assert.equal(headerOf(call, 'Accept'), 'text/event-stream')
    assert.equal(headerOf(call, 'X-Machine-Session-Id'), 'sess-img')
    const envelope = JSON.parse(call.body)
    assert.equal(envelope.requestType, 'image_gen')
    assert.match(envelope.requestId, /^image_gen\/1700000000000\/[0-9a-f-]{36}\/0$/)
    assert.equal(envelope.model, 'gemini-3-pro-image')
    assert.equal(envelope.project, 'proj-1')
    assert.equal(envelope.userAgent, 'antigravity')
    assert.deepEqual(envelope.request.contents[0].parts, [
      { text: 'A cat' },
      { inlineData: { mimeType: 'image/jpeg', data: 'REF' } },
    ])
    assert.deepEqual(envelope.request.generationConfig, {
      responseModalities: ['TEXT', 'IMAGE'],
      imageConfig: { aspectRatio: '16:9', imageSize: '2K' },
    })
  })

  it('accepts JSON single and array image responses and text-only/blocked failures', async (t) => {
    const single = makeFetch(() => jsonResponse({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/jpeg', data: 'BBB' } }] } }],
    }))
    const { upstream: singleUpstream } = await makeUpstream(t, { fetch: single.fetch })
    const one = await singleUpstream.generateImages({ prompt: 'p', model: 'gemini-3.1-flash-image' })
    assert.deepEqual(one.images, [{ mediaType: 'image/jpeg', dataBase64: 'BBB' }])
    assert.deepEqual(one.texts, [])
    assert.equal(one.text, '')

    const array = makeFetch(() => jsonResponse([
      { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'I1' } }] } }] },
      { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'I2' } }, { inlineData: { mimeType: 'image/png', data: 'I1' } }] } }] },
    ]))
    const { upstream: arrayUpstream } = await makeUpstream(t, { fetch: array.fetch })
    const many = await arrayUpstream.generateImages({ prompt: 'p' })
    assert.deepEqual(many.images.map(image => image.dataBase64), ['I1', 'I2'])

    const plain = makeFetch(() => new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/webp', data: 'W' } }] } }],
    }), { status: 200, headers: { 'content-type': 'text/plain' } }))
    const { upstream: plainUpstream } = await makeUpstream(t, { fetch: plain.fetch })
    assert.deepEqual((await plainUpstream.generateImages({ prompt: 'p' })).images[0].dataBase64, 'W')

    const textOnly = makeFetch(() => sseResponse([
      { response: { candidates: [{ content: { parts: [{ text: 'I cannot draw that.' }] }, finishReason: 'STOP' }] } },
    ]))
    const { upstream: textUpstream } = await makeUpstream(t, { fetch: textOnly.fetch })
    await assert.rejects(
      textUpstream.generateImages({ prompt: 'p', model: 'gemini-3.1-flash-image' }),
      error => error instanceof UpstreamError && error.kind === 'empty' && /I cannot draw that/.test(error.message),
    )

    const blocked = makeFetch(() => sseResponse([
      { response: { candidates: [{ finishReason: 'IMAGE_SAFETY', content: { parts: [] } }] } },
    ]))
    const { upstream: blockedUpstream } = await makeUpstream(t, { fetch: blocked.fetch })
    await assert.rejects(
      blockedUpstream.generateImages({ prompt: 'p', model: 'gemini-3.1-flash-image' }),
      error => error instanceof UpstreamError && error.kind === 'content' && /refused the image request/.test(error.message),
    )

    const empty = makeFetch(() => jsonResponse({ candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] }))
    const { upstream: emptyUpstream } = await makeUpstream(t, { fetch: empty.fetch })
    await assert.rejects(
      emptyUpstream.generateImages({ prompt: 'p' }),
      error => error instanceof UpstreamError && error.kind === 'empty',
    )
  })

  it('surfaces validation errors, in-band JSON errors and one 401 retry for images', async (t) => {
    const validation = makeFetch(() => jsonResponse({
      error: {
        code: 403,
        message: 'Validation required',
        status: 'PERMISSION_DENIED',
        details: [{ reason: 'VALIDATION_REQUIRED', metadata: { validation_url: VERIFICATION_URL } }],
      },
    }, { status: 403 }))
    const { upstream: validationUpstream } = await makeUpstream(t, { fetch: validation.fetch })
    await assert.rejects(
      validationUpstream.generateImages({ prompt: 'p', model: 'gemini-3-pro-image' }),
      error => error instanceof UpstreamError
        && error.kind === 'validation'
        && error.validationUrl === VERIFICATION_URL
        && /gemini-3\.1-flash-image/.test(error.message),
    )

    const inBand = makeFetch(() => jsonResponse({
      error: {
        code: 403,
        message: 'Validation required',
        status: 'PERMISSION_DENIED',
        details: [{ reason: 'VALIDATION_REQUIRED', metadata: { validation_url: VERIFICATION_URL } }],
      },
    }))
    const { upstream: inBandUpstream } = await makeUpstream(t, { fetch: inBand.fetch })
    await assert.rejects(
      inBandUpstream.generateImages({ prompt: 'p', model: 'gemini-3.1-flash-image' }),
      error => error instanceof UpstreamError && error.kind === 'validation' && error.validationUrl === VERIFICATION_URL,
    )

    let attempts = 0
    const retry = makeFetch(() => {
      attempts += 1
      if (attempts === 1) return new Response('unauthorized', { status: 401 })
      return jsonResponse({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'OK' } }] } }] })
    })
    const auth = makeFakeAuth({ tokenFor: (force) => (force ? 'token-2' : 'token-1') })
    const { upstream: retryUpstream } = await makeUpstream(t, { fetch: retry.fetch, auth })
    const result = await retryUpstream.generateImages({ prompt: 'p' })
    assert.deepEqual(result.images, [{ mediaType: 'image/png', dataBase64: 'OK' }])
    assert.equal(attempts, 2)
    assert.deepEqual(auth.calls, [{ force: false }, { force: true }])
  })
})

describe('GeminiUpstream lifecycle', () => {
  it('warms catalog and quota after login and ignores quota failures', async (t) => {
    const calls = []
    const { fetch } = makeFetch((record) => {
      calls.push(record)
      if (record.url.endsWith(API.fetchModelsPath)) return jsonResponse(availableModels)
      return new Response('quota down', { status: 500 })
    })
    const { upstream, cachePath } = await makeUpstream(t, { fetch })
    await upstream.refreshAfterLogin()
    assert.equal(calls.length, 5)
    assert.equal(calls.filter(call => call.url.endsWith(API.quotaSummaryPath)).length, 2)
    assert.equal(calls.filter(call => call.url.endsWith(API.quotaPath)).length, 2)
    const raw = JSON.parse(await readFile(cachePath, 'utf8'))
    assert.equal(raw.catalog.entries.length, 4)
    assert.equal(raw.quota, null)

    const noSignal = await upstream.refreshAfterLogin({})
    assert.equal(noSignal, undefined)
  })

  it('clears the cache and re-fetches after clearCache', async (t) => {
    let catalogCount = 0
    const { fetch } = makeFetch((record) => {
      if (record.url.endsWith(API.fetchModelsPath)) {
        catalogCount += 1
        return jsonResponse(availableModels)
      }
      return jsonResponse({
        groups: [{ displayName: 'Gemini Models', buckets: [{ bucketId: 'warning', window: 'weekly', remainingFraction: 0.5 }] }],
      })
    })
    const { upstream, cachePath } = await makeUpstream(t, { fetch })
    await upstream.getCatalog()
    await upstream.getQuota()
    assert.equal(catalogCount, 1)
    upstream.clearCache()
    const again = await upstream.getCatalog()
    assert.equal(again.source, 'live')
    assert.equal(catalogCount, 2)
    await new Promise(resolve => setTimeout(resolve, 20))
    const raw = JSON.parse(await readFile(cachePath, 'utf8'))
    assert.equal(raw.catalog.entries.length, 4)
  })

  it('loads a persisted catalog and quota from cache on init', async (t) => {
    const dir = await tempDir(t)
    const cachePath = join(dir, 'cache.json')
    await writeFile(cachePath, JSON.stringify({
      version: 1,
      catalog: { entries: [{ id: 'gemini-3-flash', displayName: 'Gemini 3 Flash' }], unavailable: {}, fetchedAt: 1_700_000_000_000 },
      quota: {
        groups: [{ name: 'Gemini Models', description: '', buckets: [{ id: 'b', name: 'B', description: '', window: 'weekly', remaining: 0.5, usedPercent: 50, resetAt: null, disabled: false }] }],
        fetchedAt: 1_700_000_000_000,
      },
    }), { mode: 0o600 })
    const { fetch, calls } = makeFetch(() => {
      throw new Error('must not fetch while cache is fresh')
    })
    const { upstream } = await makeUpstream(t, { fetch, dir, cachePath })
    const catalog = await upstream.getCatalog()
    assert.equal(catalog.source, 'cache')
    assert.deepEqual(catalog.chat.map(entry => entry.id), ['gemini-3-flash'])
    const quota = await upstream.getQuota()
    assert.equal(quota.source, 'cache')
    assert.equal(quota.groups[0].buckets[0].usedPercent, 50)
    assert.equal(calls.length, 0)
  })

  it('passes the replay envelope and session through the wire body', async (t) => {
    let sent
    const { fetch } = makeFetch((record) => {
      sent = JSON.parse(record.body)
      return sseResponse([{ response: { candidates: [{ content: { parts: [{ text: 'ok', thoughtSignature: 'sig' }] }, finishReason: 'STOP' }] } }])
    })
    const { upstream } = await makeUpstream(t, { fetch })
    const replayState = { response: { kind: REPLAY_KIND, version: 1, model: 'gemini-3.1-pro-high' }, blocks: [{ thoughtSignature: 'sig-old' }] }
    const envelope = buildChatEnvelope({
      model: 'gemini-3.1-pro',
      upstreamModel: 'gemini-3.1-pro-high',
      provider: 'gemini',
      messages: [
        { role: 'assistant', source: { kind: 'model', provider: 'gemini', model: 'gemini-3.1-pro', replayState }, content: [{ type: 'reasoning', text: 'r' }, { type: 'text', text: 't' }] },
        { role: 'user', content: [{ type: 'text', text: 'next' }] },
      ],
    })
    await upstream.streamChat(envelope, { model: 'gemini-3.1-pro-high' })
    assert.equal(sent.request.contents[0].role, 'user')
    assert.deepEqual(sent.request.contents[1].parts[0], { text: 'r', thought: true, thoughtSignature: 'sig-old' })
  })
})
