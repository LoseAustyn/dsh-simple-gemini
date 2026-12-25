import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'

import { UsageStore, localDayKey } from '../lib/usage.js'
import { PreferencesStore, effectivePreferences } from '../lib/preferences.js'
import { buildState, quotaView, selectImageModel } from '../lib/state.js'
import { GeminiAdapter } from '../lib/adapter.js'
import { createImageGenerateTool } from '../lib/image-tool.js'
import { createGeminiRoutes } from '../lib/routes.js'
import { AuthError, UpstreamError } from '../lib/errors.js'
import { GeminiUpstream } from '../lib/upstream.js'
import { apply, Config } from '../index.js'

const roots = []
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-gemini-test-'))
  roots.push(dir)
  return dir
}
after(async () => {
  await Promise.all(roots.map(dir => rm(dir, { recursive: true, force: true })))
})

describe('usage store', () => {
  it('records text and image calls into local day buckets and aggregates windows', async () => {
    const dir = await tempDir()
    const filePath = join(dir, 'usage.json')
    const now = new Date(2026, 11, 25, 12, 0, 0).getTime()
    const store = new UsageStore({ filePath, now: () => now, debounceMs: 1 })
    await store.init()
    store.recordText({ usage: { inputTokens: 100, outputTokens: 20, reasoningTokens: 5 } })
    store.recordText({ usage: { inputTokens: 50, outputTokens: 10 } })
    store.recordImage({ images: 2 })
    await store.flush()

    const snap = store.snapshot(now)
    assert.deepEqual(snap.today, {
      requests: 3, textRequests: 2, imageRequests: 1,
      inputTokens: 150, outputTokens: 30, reasoningTokens: 5, images: 2,
    })
    assert.equal(snap.last7Days.requests, 3)
    assert.equal(snap.last30Days.inputTokens, 150)
    assert.equal(snap.total.images, 2)
    assert.equal(snap.series.length, 14)
    assert.equal(snap.series.at(-1).date, localDayKey(now))
    assert.equal(snap.series.at(-1).requests, 3)
    assert.equal(snap.series[0].requests, 0)
    assert.equal((await stat(filePath)).mode & 0o777, 0o600)

    const reloaded = new UsageStore({ filePath, now: () => now })
    await reloaded.init()
    assert.equal(reloaded.snapshot(now).total.requests, 3)
    await store.dispose()
    await reloaded.dispose()
  })

  it('starts empty on malformed JSON and ignores negative counts', async () => {
    const dir = await tempDir()
    const filePath = join(dir, 'usage.json')
    const warnings = []
    const store = new UsageStore({ filePath, onWarn: message => warnings.push(message) })
    await store.init()
    store.recordText({ usage: { inputTokens: -5, outputTokens: Number.NaN } })
    assert.equal(store.snapshot().today.inputTokens, 0)
    assert.equal(store.snapshot().today.textRequests, 1)
    await store.dispose()
    assert.equal(warnings.length, 0)
    await import('node:fs/promises').then(fs => fs.writeFile(filePath, '{broken', { mode: 0o600 }))
    const broken = new UsageStore({ filePath, onWarn: message => warnings.push(message) })
    await broken.init()
    assert.equal(broken.snapshot().total.requests, 0)
    assert.equal(warnings.length, 1)
  })

  it('prunes days older than the retention window', async () => {
    const dir = await tempDir()
    const filePath = join(dir, 'usage.json')
    const now = new Date(2026, 11, 25, 12).getTime()
    const store = new UsageStore({ filePath, now: () => now })
    await store.init()
    const old = new Date(2025, 0, 1, 12).getTime()
    store.recordText({ usage: { inputTokens: 9 }, at: old })
    assert.equal(store.snapshot(now).total.inputTokens, 0)
    await store.dispose()
  })

  it('persists empty totals only after a flush', async () => {
    const dir = await tempDir()
    const filePath = join(dir, 'usage.json')
    const store = new UsageStore({ filePath, debounceMs: 1 })
    await store.init()
    store.recordText({ usage: { inputTokens: 1 } })
    await store.flush()
    assert.match(await readFile(filePath, 'utf8'), /"inputTokens": 1/)
    await store.dispose()
  })
})

describe('preferences', () => {
  it('resolves settings > config > env precedence', () => {
    const env = { HTTPS_PROXY: 'http://env-proxy:8080' }
    assert.deepEqual(
      effectivePreferences({ stored: { proxy: 'http://settings:1', imageModel: 'm-settings' }, config: { proxy: 'http://config:2', imageModel: 'm-config' }, env }),
      {
        proxy: 'http://settings:1', proxySource: 'settings', envProxy: 'http://env-proxy:8080',
        imageModel: 'm-settings', imageModelSource: 'settings',
      },
    )
    assert.equal(effectivePreferences({ stored: {}, config: { proxy: 'http://config:2' }, env }).proxySource, 'config')
    assert.equal(effectivePreferences({ stored: {}, config: {}, env }).proxySource, 'env')
    assert.equal(effectivePreferences({ stored: {}, config: {}, env: {} }).proxySource, 'none')
    // Credentialed proxy URLs are never treated as a user-facing layer.
    assert.equal(effectivePreferences({ stored: { proxy: 'http://alice:s3cr3t@host:1' }, config: {}, env: {} }).proxySource, 'none')
    assert.equal(effectivePreferences({ stored: {}, config: { proxy: 'http://alice:s3cr3t@host:1' }, env: {} }).proxySource, 'none')
  })

  it('persists overrides atomically with 0600 permissions and clears missing keys', async () => {
    const dir = await tempDir()
    const filePath = join(dir, 'preferences.json')
    const store = new PreferencesStore({ filePath })
    await store.load()
    await store.set({ proxy: 'http://127.0.0.1:7890', imageModel: 'img' })
    assert.deepEqual(store.get(), { proxy: 'http://127.0.0.1:7890', imageModel: 'img' })
    assert.equal((await stat(filePath)).mode & 0o777, 0o600)
    await store.set({ proxy: '' })
    assert.deepEqual(store.get(), {})
    const reloaded = new PreferencesStore({ filePath })
    await reloaded.load()
    assert.deepEqual(reloaded.get(), {})

    await writeFile(filePath, JSON.stringify({ proxy: 'http://alice:s3cr3t@host:1', imageModel: 'img' }), { mode: 0o600 })
    const sanitized = new PreferencesStore({ filePath })
    await sanitized.load()
    assert.deepEqual(sanitized.get(), { imageModel: 'img' })

    await writeFile(filePath, JSON.stringify({ proxy: 'ftp://bad', imageModel: 'img' }), { mode: 0o600 })
    const invalid = new PreferencesStore({ filePath })
    await invalid.load()
    assert.deepEqual(invalid.get(), { imageModel: 'img' })
  })
})

describe('state view', () => {
  const account = {
    email: 'user@example.com', name: 'User', tier: 'g1-pro-tier', tierLabel: 'Google AI Pro',
    project: 'proj-1', signedInAt: 1_700_000_000_000, expiresAt: 1_700_000_360_000,
  }
  const login = { pending: false, authorizeUrl: null, manualOnly: false, callbackPort: 51121, startedAt: null, expiresAt: null, error: null }
  const catalog = {
    chat: [
      { id: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro', contextWindow: 1_048_576, maxTokens: 65_536, efforts: ['low', 'high'], defaultEffort: 'high' },
    ],
    image: [
      { id: 'gemini-3.1-flash-image', name: 'Gemini 3.1 Flash Image' },
      { id: 'gemini-3-pro-image', name: 'Gemini 3 Pro Image' },
    ],
    fetchedAt: 1_700_000_000_000,
    source: 'live',
    stale: false,
  }
  const quota = {
    fetchedAt: 1_700_000_000_000,
    stale: false,
    groups: [{
      name: 'Gemini Models', description: '',
      buckets: [
        { id: 'weekly', name: 'Weekly limit', window: 'weekly', remaining: 0.85, usedPercent: 15, resetAt: 1_700_060_000_000, disabled: false },
        { id: 'five', name: '5h limit', window: '5h', remaining: 0, usedPercent: 100, resetAt: null, disabled: true },
      ],
    }],
  }
  const usage = {
    today: { requests: 2, textRequests: 1, imageRequests: 1, inputTokens: 10, outputTokens: 5, reasoningTokens: 0, images: 1 },
    last7Days: { requests: 2, textRequests: 1, imageRequests: 1, inputTokens: 10, outputTokens: 5, reasoningTokens: 0, images: 1 },
    last30Days: { requests: 2, textRequests: 1, imageRequests: 1, inputTokens: 10, outputTokens: 5, reasoningTokens: 0, images: 1 },
    total: { requests: 2, textRequests: 1, imageRequests: 1, inputTokens: 10, outputTokens: 5, reasoningTokens: 0, images: 1 },
    series: [],
  }
  const base = {
    auth: { safeState: () => ({ loggedIn: true, account, login }) },
    upstream: { getCatalog: async () => catalog, getQuota: async () => quota },
    usage: { snapshot: () => usage },
    preferencesStore: { get: () => ({}) },
    config: {},
    env: {},
    version: '1.0.0',
  }

  it('exposes quota/catalog/usage without any credential fields', async () => {
    const state = await buildState(base)
    assert.equal(state.loggedIn, true)
    assert.deepEqual(state.account, account)
    assert.equal(state.quota.available, true)
    assert.equal(state.quota.groups[0].buckets[0].usedPercent, 15)
    assert.equal(state.quota.groups[0].buckets[1].disabled, true)
    assert.equal(state.models.chat[0].efforts.join(','), 'low,high')
    assert.equal(state.models.imageModel, 'gemini-3.1-flash-image')
    assert.equal(state.models.imageModelSource, 'catalog')
    assert.equal(state.usage.today.requests, 2)
    const serialized = JSON.stringify(state)
    for (const forbidden of ['accessToken', 'refreshToken', 'clientSecret', 'ya29']) {
      assert.equal(serialized.includes(forbidden), false, `state must not contain ${forbidden}`)
    }
  })

  it('returns empty quota and default image model when signed out or quota fails', async () => {
    const signedOut = await buildState({
      ...base,
      auth: { safeState: () => ({ loggedIn: false, account: null, login: { ...login, error: { code: 'reauth_required', message: 'Sign in again' } } }) },
      upstream: { getCatalog: async () => catalog, getQuota: async () => { throw new Error('must not be called') } },
    })
    assert.equal(signedOut.loggedIn, false)
    assert.equal(signedOut.quota, null)
    assert.equal(signedOut.login.error.code, 'reauth_required')

    const quotaFailed = await buildState({
      ...base,
      upstream: {
        getCatalog: async () => catalog,
        getQuota: async () => { throw new Error('quota endpoint unavailable') },
      },
    })
    assert.equal(quotaFailed.quota.available, false)
    assert.equal(quotaFailed.quota.error, 'quota endpoint unavailable')
    assert.equal(quotaFailed.loggedIn, true)
  })

  it('honors a valid saved image model and falls back from an unavailable one', async () => {
    const saved = await buildState({ ...base, preferencesStore: { get: () => ({ imageModel: 'gemini-3-pro-image' }) } })
    assert.equal(saved.models.imageModel, 'gemini-3-pro-image')
    assert.equal(saved.models.imageModelSource, 'settings')
    const stale = await buildState({ ...base, preferencesStore: { get: () => ({ imageModel: 'gone-image' }) } })
    assert.equal(stale.models.imageModel, 'gemini-3.1-flash-image')
    assert.equal(stale.models.imageModelSource, 'catalog')
    assert.equal(selectImageModel(catalog, { imageModel: '', imageModelSource: 'fallback' }).id, 'gemini-3.1-flash-image')
  })

  it('never echoes proxy credentials from config or stored preferences', async () => {
    const state = await buildState({
      ...base,
      config: { proxy: 'http://alice:s3cr3t@proxy.example.com:8080' },
      preferencesStore: { get: () => ({ proxy: 'http://bob:hunter2@proxy.example.com:8080' }) },
    })
    const serialized = JSON.stringify(state)
    assert.equal(serialized.includes('alice'), false)
    assert.equal(serialized.includes('s3cr3t'), false)
    assert.equal(serialized.includes('bob'), false)
    assert.equal(serialized.includes('hunter2'), false)
    assert.equal(state.preferences.proxy, '')
    assert.equal(state.preferences.proxySource, 'none')
  })

  it('normalizes quota buckets defensively', () => {
    assert.equal(quotaView(null), null)
    const view = quotaView({ groups: [{ name: 'g', buckets: [{ remaining: 2 }, { remaining: -1 }, { remainingFraction: 0.5 }] }] })
    assert.equal(view.groups[0].buckets[0].remaining, 1)
    assert.equal(view.groups[0].buckets[0].usedPercent, 0)
    assert.equal(view.groups[0].buckets[1].remaining, 0)
    assert.equal(view.groups[0].buckets[1].usedPercent, 100)
    assert.equal(view.groups[0].buckets[2].usedPercent, null)
  })
})

describe('adapter', () => {
  const catalog = {
    chat: [{
      id: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro', contextWindow: 1_000_000, maxTokens: 65_536,
      inputModalities: ['text', 'image'], efforts: ['low', 'high'], defaultEffort: 'high',
      variants: { low: 'gemini-3.1-pro-low', high: 'gemini-3.1-pro-high' },
    }],
    image: [{ id: 'gemini-3.1-flash-image', name: 'Gemini 3.1 Flash Image' }],
    source: 'live',
    fetchedAt: 1,
  }
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('test-image')])

  function setup({ frames, authLoggedIn = true, streamError, catalogValue = catalog, attachments } = {}) {
    const sse = (frames ?? [
      { response: { candidates: [{ content: { role: 'model', parts: [{ text: 'Hel' }] } }] } },
      { response: { candidates: [{ content: { role: 'model', parts: [{ text: 'lo', thoughtSignature: 'SIG-TEXT' }] } }] } },
      { response: { candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'get_weather', args: { city: 'hz' } }, thoughtSignature: 'SIG-FC' }] } }] } },
      { response: { candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [] } }], usageMetadata: { promptTokenCount: 10, cachedContentTokenCount: 2, candidatesTokenCount: 5, thoughtsTokenCount: 3, totalTokenCount: 18 } } },
    ]).map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n'
    const calls = []
    const recorded = []
    const upstream = {
      async getCatalog() { return catalogValue },
      async streamChat(envelope, options) {
        calls.push({ envelope, options })
        if (streamError !== undefined) throw streamError
        return new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
      },
    }
    const auth = {
      isLoggedIn: () => authLoggedIn,
      getSession: () => ({ project: 'proj-1', account: { email: 'u@example.com' } }),
    }
    const adapter = new GeminiAdapter({
      upstream,
      auth,
      usage: { recordText: input => recorded.push(input) },
      resolveAttachments: () => attachments,
    })
    return { adapter, calls, recorded }
  }

  const request = (overrides = {}) => ({
    provider: 'gemini',
    model: 'gemini-3.1-pro',
    reasoningEffort: 'low',
    sessionId: 'session-1',
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'You are helpful.' }] },
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    ],
    ...overrides,
  })

  it('advertises catalog models and maps context, output, and reasoning metadata', async () => {
    const { adapter } = setup()
    assert.deepEqual(await adapter.listModels('gemini'), [{
      provider: 'gemini', id: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro', inputModalities: ['text', 'image'],
    }])
    const resolved = await adapter.resolveModel('gemini', 'gemini-3.1-pro')
    assert.equal(resolved.context.contextWindow, 1_000_000)
    assert.equal(resolved.defaultMaxTokens, 65_536)
    assert.equal(resolved.reasoning.defaultEffort, 'high')
    assert.deepEqual(resolved.reasoning.efforts.map(effort => effort.id), ['low', 'high'])
    assert.equal(resolved.reasoning.efforts[1].name, 'High')
    const unknown = await adapter.resolveModel('gemini', 'unlisted-model')
    assert.equal(unknown.context.contextWindow, 1_048_576)
    assert.equal(unknown.reasoning, undefined)
  })

  it('hides models in the picker while signed out', async () => {
    const signedOut = setup({ authLoggedIn: false })
    assert.deepEqual(await signedOut.adapter.listModels('gemini'), [])
    // Resolution stays available for an existing session until its request
    // explains how to sign in.
    const resolved = await signedOut.adapter.resolveModel('gemini', 'gemini-3.1-pro')
    assert.equal(resolved.id, 'gemini-3.1-pro')
  })

  it('streams text, tool calls, usage, and replay state through the real translator', async () => {
    const { adapter, calls, recorded } = setup()
    const chunks = []
    for await (const chunk of adapter.stream(request())) chunks.push(chunk)
    assert.deepEqual(chunks.map(chunk => chunk.type), [
      'block-start', 'text-delta', 'text-delta', 'block-end',
      'block-start', 'tool-call-delta', 'block-end', 'usage', 'finish',
    ])
    assert.equal(calls.length, 1)
    assert.equal(calls[0].envelope.model, 'gemini-3.1-pro-low')
    assert.equal(calls[0].envelope.request.systemInstruction.parts[0].text, 'You are helpful.')
    assert.equal(calls[0].envelope.request.sessionId, '-'.concat(calls[0].envelope.request.sessionId.slice(1)))
    assert.equal(calls[0].options.model, 'gemini-3.1-pro-low')
    assert.equal(chunks.find(chunk => chunk.type === 'finish').reason.kind, 'tool-calls')
    const finish = chunks.find(chunk => chunk.type === 'finish')
    assert.deepEqual(finish.replayState.blocks, [{ thoughtSignature: 'SIG-TEXT' }, { thoughtSignature: 'SIG-FC' }])
    assert.deepEqual(chunks.find(chunk => chunk.type === 'usage').usage, {
      inputTokens: 8, outputTokens: 8, cacheReadTokens: 2, reasoningTokens: 3, totalTokens: 18,
    })
    assert.equal(recorded.length, 1)
    assert.equal(recorded[0].usage.inputTokens, 8)
    assert.equal(recorded[0].usage.reasoningTokens, 3)
  })

  it('replays thought signatures and merges tool results into one user turn', async () => {
    const { adapter, calls } = setup()
    const messages = [
      { role: 'user', content: [{ type: 'text', text: 'weather?' }] },
      {
        role: 'assistant',
        source: {
          kind: 'model', provider: 'gemini', model: 'gemini-3.1-pro',
          replayState: {
            response: { kind: 'gemini-subscription', version: 1, model: 'gemini-3.1-pro-high' },
            blocks: [{}, { thoughtSignature: 'SIG-FC' }],
          },
        },
        content: [
          { type: 'text', text: 'Checking.' },
          { type: 'tool-call', id: 'call_1', name: 'get_weather', arguments: '{"city":"hz"}' },
        ],
      },
      { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: 'sunny 22C' }] },
      { role: 'tool', toolCallId: 'call_2', content: [{ type: 'text', text: 'failed' }], isError: true },
      { role: 'user', content: [{ type: 'text', text: 'thanks' }] },
    ]
    for await (const _chunk of adapter.stream(request({ messages, reasoningEffort: 'high' }))) { /* drain */ }
    const contents = calls[0].envelope.request.contents
    assert.deepEqual(contents.map(content => content.role), ['user', 'model', 'user', 'user'])
    const modelParts = contents[1].parts
    assert.equal(modelParts[0].text, 'Checking.')
    assert.equal(modelParts[1].functionCall.name, 'get_weather')
    assert.equal(modelParts[1].thoughtSignature, 'SIG-FC')
    const toolParts = contents[2].parts
    assert.equal(toolParts.length, 2)
    assert.deepEqual(toolParts[0], {
      functionResponse: { id: 'call_1', name: 'get_weather', response: { result: 'sunny 22C' } },
    })
    assert.deepEqual(toolParts[1].functionResponse.response, { error: 'failed' })
    assert.equal(contents[3].parts[0].text, 'thanks')

    // Switching effort mid-conversation changes the wire model, so the old
    // signature is not replayed; function calls fall back to the sentinel.
    const switched = setup()
    for await (const _chunk of switched.adapter.stream(request({ messages, reasoningEffort: 'low' }))) { /* drain */ }
    const switchedParts = switched.calls[0].envelope.request.contents[1].parts
    assert.equal(switchedParts[1].functionCall.name, 'get_weather')
    assert.equal(switchedParts[1].thoughtSignature, 'skip_thought_signature_validator')
  })

  it('sends resolved input images as inlineData', async () => {
    const attachments = {
      async readImage(ref) { return { data: png, ref: { ...ref, mediaType: 'image/png' } } },
    }
    const { adapter, calls } = setup({ attachments })
    const messages = [{
      role: 'user',
      content: [
        { type: 'text', text: 'look' },
        { type: 'image', attachment: { attachmentId: 'sha256:' + 'a'.repeat(64), mediaType: 'image/png', bytes: png.length, width: 1, height: 1 } },
      ],
    }]
    for await (const _chunk of adapter.stream(request({ messages }))) { /* drain */ }
    const parts = calls[0].envelope.request.contents[0].parts
    assert.deepEqual(parts[0], { text: 'look' })
    assert.equal(parts[1].inlineData.mimeType, 'image/png')
    assert.equal(parts[1].inlineData.data, png.toString('base64'))
  })

  it('asks DSH to offload images past the inline budget before calling Gemini', async () => {
    const requested = []
    const attachments = {
      async readImage() { throw new Error('stored bytes must not be read past the budget') },
      async readImageRequest(ref, target) {
        requested.push({ ref, target })
        return {
          attachment: ref,
          data: new Uint8Array([1, 2, 3]),
          mediaType: 'image/png',
          bytes: ref.bytes,
          width: ref.width,
          height: ref.height,
        }
      },
    }
    const { adapter, calls } = setup({ attachments })
    const refs = [0, 1, 2, 3].map(index => ({
      attachmentId: `sha256:${String(index).padStart(64, '0')}`,
      mediaType: 'image/png',
      bytes: 4_000_000,
      width: 100,
      height: 100,
    }))
    const messages = [{
      role: 'user',
      content: [{ type: 'text', text: 'compare' }, ...refs.map(attachment => ({ type: 'image', attachment }))],
    }]
    await assert.rejects(
      async () => { for await (const _ of adapter.stream(request({ messages }))) { /* drain */ } },
      error => error.code === 'IMAGE_OFFLOAD_REQUIRED' && error.failure.offloadImages >= 1,
    )
    assert.equal(calls.length, 0)
    assert.equal(requested.length, 4)
    assert.equal(requested[0].target.maxImageBytes, 4_000_000)
    assert.equal(requested[0].target.imageTargetBytes, 3_500_000)
  })

  it('maps missing sign-in, refusals, empty streams, truncation, and upstream failures to LlmError', async () => {
    const missing = setup({ authLoggedIn: false })
    await assert.rejects(async () => { for await (const _ of missing.adapter.stream(request())) { /* drain */ } }, error => error.code === 'MISSING_CREDENTIAL')

    const refusal = setup({ frames: [{ response: { candidates: [{ finishReason: 'SAFETY', content: { role: 'model', parts: [] } }] } }] })
    await assert.rejects(async () => { for await (const _ of refusal.adapter.stream(request())) { /* drain */ } }, error => error.code === 'CONTENT_REFUSED')

    const empty = setup({ frames: [{ response: { candidates: [{ finishReason: 'STOP', content: { role: 'model', parts: [] } }] } }] })
    await assert.rejects(async () => { for await (const _ of empty.adapter.stream(request())) { /* drain */ } }, error => error.code === 'EMPTY_RESPONSE')

    const truncated = setup({ frames: [{ response: { candidates: [{ content: { role: 'model', parts: [{ text: 'cut off' }] } }] } }] })
    await assert.rejects(async () => { for await (const _ of truncated.adapter.stream(request())) { /* drain */ } }, error => error.code === 'STREAM_CLOSED')

    const quota = setup({ streamError: new UpstreamError({ kind: 'quota', message: 'Quota exhausted', status: 429, retryAfterMs: 60_000 }) })
    await assert.rejects(async () => { for await (const _ of quota.adapter.stream(request())) { /* drain */ } },
      error => error.code === 'QUOTA' && error.failure?.providerRetryAfterMs === 60_000)
    assert.deepEqual(quota.adapter.providerRetryPolicy(), {
      mode: 'normal', maxRetries: 2, retryableCodes: ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'],
      initialDelayMs: 1000, maxDelayMs: 8000, jitterRatio: 0.2,
    })
  })
})

describe('generation timeouts', () => {
  it('bounds header and idle waits, and aborts in-flight streams on dispose', async () => {
    let mode = 'headers'
    const sockets = new Set()
    const server = createServer((req, res) => {
      if (mode === 'headers') return
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"hi"}]}}]}}\n\n')
      // Leave the stream open to exercise the idle watchdog.
    })
    server.on('connection', (socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}`
    const auth = { isLoggedIn: () => true, getSession: () => ({ project: 'p' }), getAccessToken: async () => 'token' }
    const version = { get: async () => '2.40.0' }
    const upstream = new GeminiUpstream({
      auth,
      fetch: globalThis.fetch,
      version,
      baseURLs: { prodBase: base, dailyBase: base },
      generationHeadersTimeoutMs: 80,
      generationIdleTimeoutMs: 80,
    })
    const envelope = { model: 'gemini-3.1-pro-high', requestType: 'agent', request: { sessionId: '-1', contents: [] } }
    try {
      await assert.rejects(
        upstream.streamChat(envelope, { model: 'gemini-3.1-pro-high' }),
        error => error instanceof UpstreamError && error.kind === 'transport' && /did not start responding/.test(error.message),
      )

      mode = 'idle'
      const stalled = await upstream.streamChat(envelope, { model: 'gemini-3.1-pro-high' })
      const reader = stalled.body.getReader()
      const first = await reader.read()
      assert.equal(first.done, false)
      await assert.rejects(
        reader.read(),
        error => error instanceof UpstreamError && error.kind === 'transport' && /stopped sending data/.test(error.message),
      )

      const disposing = await upstream.streamChat(envelope, { model: 'gemini-3.1-pro-high' })
      const disposeReader = disposing.body.getReader()
      const firstDisposing = await disposeReader.read()
      assert.equal(firstDisposing.done, false)
      upstream.dispose()
      await assert.rejects(disposeReader.read(), error => error instanceof UpstreamError && error.kind === 'aborted')
    } finally {
      upstream.dispose()
      for (const socket of sockets) socket.destroy()
      await new Promise(resolve => server.close(resolve))
    }
  })
})

describe('image_generate tool', () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('generated')])
  const ref = { attachmentId: 'sha256:' + 'b'.repeat(64), mediaType: 'image/png', bytes: 9, width: 2, height: 2 }

  async function setup({ generate, attachments = true, store: customStore } = {}) {
    const dir = await tempDir()
    const saved = []
    const usage = []
    const calls = []
    const upstream = {
      async getCatalog() {
        return { image: [{ id: 'gemini-3.1-flash-image', name: 'Gemini 3.1 Flash Image' }, { id: 'gemini-3-pro-image', name: 'Gemini 3 Pro Image' }], chat: [] }
      },
      async generateImages(args) {
        calls.push(args)
        if (generate !== undefined) return generate(args)
        return { images: [{ mediaType: 'image/png', dataBase64: png.toString('base64') }], texts: ['A cat'], model: args.model }
      },
    }
    const store = attachments === false ? undefined : (customStore ?? {
      imageLimits: { maxImagesPerMessage: 5, maxImageBytes: 10_000_000, maxMessageImageBytes: 20_000_000 },
      async readImage(input) { return { data: png, ref: { ...input, mediaType: 'image/png' } } },
      async saveImage(input) {
        saved.push(input)
        return { attachmentId: 'sha256:' + 'c'.repeat(64), mediaType: input.mediaType, bytes: input.data.length, width: 16, height: 16, name: input.name }
      },
    })
    const tool = createImageGenerateTool({
      auth: { isLoggedIn: () => true },
      upstream,
      usage: { recordImage: input => usage.push(input) },
      imagesDir: join(dir, 'images'),
      getImageModel: async () => 'gemini-3.1-flash-image',
      resolveAttachments: () => store,
    })
    return { tool, dir, calls, saved, usage }
  }

  const exec = () => ({ signal: new AbortController().signal, agent: { session: { id: 'sess-1' } } })

  it('generates, saves, attaches, and renders images', async () => {
    const { tool, calls, saved, usage } = await setup()
    const value = await tool.execute({ prompt: 'a cat', aspectRatio: '16:9', imageSize: '2K' }, exec())
    assert.equal(value.paths.length, 1)
    assert.equal(value.paths[0].endsWith('.png'), true)
    assert.equal(value.images.length, 1)
    assert.equal(value.images[0].width, 16)
    assert.equal(value.text, 'A cat')
    assert.equal(calls[0].model, 'gemini-3.1-flash-image')
    assert.equal(calls[0].aspectRatio, '16:9')
    assert.equal(calls[0].imageSize, '2K')
    assert.equal(calls[0].aspectRatio, '16:9')
    assert.equal(calls[0].sessionId.startsWith('-'), true)
    assert.equal(saved.length, 1)
    assert.equal(saved[0].mediaType, 'image/png')
    assert.deepEqual(usage, [{ images: 1 }])
    const content = tool.output.render({}, value)
    assert.deepEqual(content.map(block => block.type), ['text', 'image'])
    assert.match(content[0].text, /Saved 1 image/)
    assert.match(content[0].text, /Image references/)
    assert.equal(tool.presentCall({ prompt: 'a cat' }).title, 'image_generate: a cat')
  })

  it('sends reference images for editing and rejects invalid references before upstream work', async () => {
    const { tool, calls } = await setup()
    const value = await tool.execute({ prompt: 'make it blue', referenceImages: [ref] }, exec())
    assert.equal(value.images.length, 1)
    assert.equal(calls[0].referenceImages.length, 1)
    assert.equal(calls[0].referenceImages[0].mediaType, 'image/png')
    assert.equal(calls[0].referenceImages[0].dataBase64, png.toString('base64'))
    await assert.rejects(tool.execute({ prompt: 'x', referenceImages: [ref, ref] }, exec()), /duplicate/)
    await assert.rejects(tool.execute({ prompt: 'x', referenceImages: [{ ...ref, attachmentId: '' }] }, exec()), /invalid/)
    await assert.rejects(tool.execute({ prompt: 'x', referenceImages: [] }, exec()), /1–5/)
  })

  it('uses request-version reference images when the attachment store provides them', async () => {
    const targets = []
    const customStore = {
      imageLimits: { maxImagesPerMessage: 5, maxImageBytes: 10_000_000, maxMessageImageBytes: 20_000_000 },
      async readImage() { throw new Error('stored bytes must not be used') },
      async readImageRequest(input, target) {
        targets.push({ input, target })
        return { attachment: { ...input, mediaType: 'image/png' }, data: png, mediaType: 'image/png', bytes: png.length }
      },
      async saveImage(input) {
        return { attachmentId: 'sha256:' + 'd'.repeat(64), mediaType: input.mediaType, bytes: input.data.length, width: 16, height: 16 }
      },
    }
    const { tool, calls } = await setup({ store: customStore })
    const value = await tool.execute({ prompt: 'edit it', referenceImages: [ref] }, exec())
    assert.equal(value.images.length, 1)
    assert.equal(calls[0].referenceImages[0].dataBase64, png.toString('base64'))
    assert.equal(targets.length, 1)
    assert.equal(targets[0].target.maxImageBytes, 9)
  })

  it('reports validation URLs, quota waits, empty results, and unknown models', async () => {
    const validation = await setup({
      generate: async () => { throw new UpstreamError({ kind: 'validation', message: 'verify', validationUrl: 'https://accounts.google.com/signin/continue' }) },
    })
    await assert.rejects(validation.tool.execute({ prompt: 'x' }, exec()), /accounts\.google\.com\/signin\/continue/)
    const quota = await setup({
      generate: async () => { throw new UpstreamError({ kind: 'quota', message: 'quota', status: 429, retryAfterMs: 120_000 }) },
    })
    await assert.rejects(quota.tool.execute({ prompt: 'x' }, exec()), /about a minute|2 minutes/)
    const empty = await setup({ generate: async () => ({ images: [], texts: ['blocked'], model: 'm' }) })
    await assert.rejects(empty.tool.execute({ prompt: 'x' }, exec()), /without returning any image data/)
    const { tool } = await setup()
    await assert.rejects(tool.execute({ prompt: 'x', model: 'not-a-model' }, exec()), /unknown image model/)
  })

  it('degrades to saved paths when attachments are unavailable', async () => {
    const { tool } = await setup({ attachments: false })
    const value = await tool.execute({ prompt: 'a cat' }, exec())
    assert.equal(value.paths.length, 1)
    assert.equal(value.images, undefined)
    const content = tool.output.render({}, value)
    assert.deepEqual(content.map(block => block.type), ['text'])
  })
})

describe('browser routes', () => {
  const account = { email: 'user@example.com', tier: 'g1-pro-tier', tierLabel: 'Google AI Pro', project: 'p1' }
  function setup(overrides = {}) {
    let loggedIn = overrides.loggedIn ?? false
    let pending = false
    const calls = { start: 0, complete: 0, cancel: 0, logout: 0, quota: 0, catalog: 0, warm: 0, modelsChanged: 0, applied: 0 }
    let prefs = {}
    const auth = {
      isLoggedIn: () => loggedIn,
      safeState: () => ({
        loggedIn,
        account: loggedIn ? account : null,
        login: { pending, authorizeUrl: pending ? 'https://accounts.google.com/auth' : null, manualOnly: false, callbackPort: 51121, startedAt: null, expiresAt: null, error: overrides.authError ?? null },
      }),
      async startLogin() {
        calls.start++
        if (overrides.startError) throw overrides.startError
        pending = true
        return { authorizeUrl: 'https://accounts.google.com/auth', expiresAt: 123, manualOnly: false, callbackPort: 51121, redirectUri: 'http://localhost:51121/oauth-callback' }
      },
      async completeCallback() {
        calls.complete++
        if (overrides.completeError) throw overrides.completeError
        loggedIn = true
        pending = false
        return account
      },
      cancelLogin() { calls.cancel++; pending = false },
      async logout() { calls.logout++; loggedIn = false; return overrides.logoutResult ?? { revoked: true } },
    }
    const upstream = {
      async getCatalog() {
        calls.catalog++
        if (overrides.catalogError) throw overrides.catalogError
        return { chat: [{ id: 'gemini-3.1-pro', name: 'Gemini 3.1 Pro', contextWindow: 1000, maxTokens: 100, efforts: ['low', 'high'], defaultEffort: 'high' }], image: [{ id: 'gemini-3.1-flash-image', name: 'Flash' }], source: 'live', fetchedAt: 10 }
      },
      async getQuota() {
        calls.quota++
        if (overrides.quotaError) throw overrides.quotaError
        return { groups: [{ name: 'Gemini Models', buckets: [{ id: 'w', name: 'Weekly', window: 'weekly', remaining: 0.8, usedPercent: 20, resetAt: null, disabled: false }] }], fetchedAt: 20, source: 'summary' }
      },
    }
    const usage = { snapshot: () => ({ today: { requests: 1 }, series: [] }) }
    const preferencesStore = { get: () => ({ ...prefs }), async set(next) { prefs = next } }
    const routes = createGeminiRoutes({
      auth, upstream, usage, preferencesStore, config: {}, env: {}, version: '1.0.0',
      warmAfterLogin: async () => { calls.warm++ },
      onModelsChanged: () => { calls.modelsChanged++ },
      applyPreferences: async () => { calls.applied++ },
    })
    const byPath = Object.fromEntries(routes.map(route => [route.path, route]))
    async function call(path, body, headers = {}) {
      const route = byPath[path]
      assert.ok(route, `missing route ${path}`)
      const init = { method: route.methods[0], headers: { ...headers } }
      if (body !== undefined) {
        init.body = typeof body === 'string' ? body : JSON.stringify(body)
        init.headers['content-type'] = 'application/json'
      }
      const response = await route.fetch(new Request(`http://dsh.local${path}`, init))
      return { status: response.status, headers: response.headers, body: await response.json() }
    }
    return { call, calls, byPath, getLoggedIn: () => loggedIn }
  }

  it('registers all exact API paths with the expected methods', () => {
    const { byPath } = setup()
    assert.deepEqual(Object.keys(byPath).sort(), [
      '/api/gemini/login/cancel', '/api/gemini/login/complete', '/api/gemini/login/start',
      '/api/gemini/logout', '/api/gemini/models/refresh', '/api/gemini/preferences',
      '/api/gemini/quota/refresh', '/api/gemini/state',
    ])
    for (const route of Object.values(byPath)) {
      assert.equal(route.requestBody, 'buffered')
      assert.equal(typeof route.fetch, 'function')
    }
    assert.deepEqual(byPath['/api/gemini/state'].methods, ['GET'])
    assert.deepEqual(byPath['/api/gemini/login/start'].methods, ['POST'])
  })

  it('runs login start, completion, polling state, cancel, and logout', async () => {
    const { call, calls } = setup()
    assert.equal((await call('/api/gemini/state')).body.state.loggedIn, false)
    const started = await call('/api/gemini/login/start', { lang: 'zh' })
    assert.equal(started.status, 200)
    assert.equal(started.body.authorizeUrl, 'https://accounts.google.com/auth')
    assert.equal(started.body.manualOnly, false)
    assert.equal(calls.start, 1)
    const completed = await call('/api/gemini/login/complete', { callback: 'http://localhost:51121/oauth-callback?code=x&state=y' })
    assert.equal(completed.status, 200)
    assert.equal(completed.body.state.loggedIn, true)
    assert.equal(calls.complete, 1)
    assert.equal(calls.warm, 1)
    assert.equal((await call('/api/gemini/login/start', {})).status, 409)
    assert.equal((await call('/api/gemini/login/cancel', {})).status, 200)
    assert.equal(calls.cancel, 1)
    const out = await call('/api/gemini/logout', {})
    assert.equal(out.status, 200)
    assert.equal(out.body.ok, true)
    assert.equal(calls.logout, 1)
  })

  it('surfaces manual-callback errors and warm failures without leaking internals', async () => {
    const { call } = setup({ completeError: new AuthError('state_mismatch', 'The callback does not match the current sign-in attempt.') })
    const failed = await call('/api/gemini/login/complete', { callback: 'http://localhost:51121/oauth-callback?code=x&state=y' })
    assert.equal(failed.status, 400)
    assert.equal(failed.body.ok, false)
    assert.equal(failed.body.error.code, 'state_mismatch')
    assert.equal((await call('/api/gemini/login/complete', {})).body.error.code, 'invalid_callback')
    assert.equal((await call('/api/gemini/login/complete', 'not json')).body.error.code, 'invalid_json')
  })

  it('refreshes quota and models, and maps upstream failures with retry guidance', async () => {
    const { call, calls } = setup({ loggedIn: true })
    const quota = await call('/api/gemini/quota/refresh', {})
    assert.equal(quota.status, 200)
    assert.equal(quota.body.quota.groups.length, 1)
    const models = await call('/api/gemini/models/refresh', {})
    assert.equal(models.status, 200)
    assert.equal(models.body.models.chat[0].id, 'gemini-3.1-pro')
    assert.equal(calls.modelsChanged, 1)

    const noLogin = setup({ loggedIn: false })
    const denied = await noLogin.call('/api/gemini/quota/refresh', {})
    assert.equal(denied.status, 401)
    assert.equal(denied.body.error.code, 'not_logged_in')

    const failing = setup({ loggedIn: true, quotaError: new UpstreamError({ kind: 'quota', message: 'quota exhausted', status: 429, retryAfterMs: 120_000 }) })
    const limited = await failing.call('/api/gemini/quota/refresh', {})
    assert.equal(limited.status, 429)
    assert.equal(limited.headers.get('retry-after'), '120')
    assert.equal(limited.body.error.code, 'QUOTA')

    const badCatalog = setup({ loggedIn: true, catalogError: new UpstreamError({ kind: 'transport', message: 'offline' }) })
    const failed = await badCatalog.call('/api/gemini/models/refresh', {})
    assert.equal(failed.status, 502)
    assert.equal(failed.body.error.code, 'TRANSPORT')
  })

  it('validates and persists preferences, then rebuilds the HTTP layer', async () => {
    const { call, calls } = setup({ loggedIn: true })
    assert.equal((await call('/api/gemini/preferences', {})).status, 400)
    assert.equal((await call('/api/gemini/preferences', { proxy: 'ftp://x' })).body.error.code, 'invalid_proxy')
    assert.equal((await call('/api/gemini/preferences', { proxy: 'http://user:pass@127.0.0.1:7890/path' })).body.error.code, 'invalid_proxy')
    assert.equal((await call('/api/gemini/preferences', { proxy: 'http://user:pass@127.0.0.1:7890' })).body.error.code, 'invalid_proxy')
    assert.equal((await call('/api/gemini/preferences', { imageModel: 'nope' })).body.error.code, 'unknown_image_model')
    const saved = await call('/api/gemini/preferences', { proxy: 'http://127.0.0.1:7890', imageModel: 'gemini-3.1-flash-image' })
    assert.equal(saved.status, 200)
    assert.equal(saved.body.preferences.proxy, 'http://127.0.0.1:7890')
    assert.equal(saved.body.preferences.proxySource, 'settings')
    assert.equal(saved.body.preferences.imageModel, 'gemini-3.1-flash-image')
    assert.equal(calls.applied, 1)
    const cleared = await call('/api/gemini/preferences', { proxy: '' })
    assert.equal(cleared.status, 200)
    assert.equal(cleared.body.preferences.proxySource, 'none')
  })
})

describe('plugin entry', () => {
  it('wires the adapter, tool, routes, and state from a seeded profile home', async () => {
    const home = await tempDir()
    const dataDir = join(home, 'plugins', 'gemini')
    await mkdir(dataDir, { recursive: true })
    const now = Date.now()
    await writeFile(join(dataDir, 'auth.json'), JSON.stringify({
      accessToken: 'access-secret', refreshToken: 'refresh-secret', expiresAt: now + 3_600_000,
      email: 'user@example.com', name: 'User', project: 'proj-1', tier: 'g1-pro-tier', signedInAt: now - 1000,
    }), { mode: 0o600 })
    await writeFile(join(dataDir, 'cache.json'), JSON.stringify({
      version: 1,
      catalog: {
        fetchedAt: now,
        entries: [
          { id: 'gemini-3.1-pro-high', displayName: 'Gemini 3.1 Pro (High)', contextWindow: 1_000_000, maxOutputTokens: 65_536 },
          { id: 'gemini-3.1-pro-low', displayName: 'Gemini 3.1 Pro (Low)', contextWindow: 1_000_000, maxOutputTokens: 65_536 },
          { id: 'gemini-3.1-flash-image', displayName: 'Gemini 3.1 Flash Image' },
        ],
        unavailable: {},
      },
      quota: {
        fetchedAt: now,
        groups: [{ name: 'Gemini Models', description: '', buckets: [{ id: 'weekly', name: 'Weekly limit', window: 'weekly', remaining: 0.8, usedPercent: 20, resetAt: null, disabled: false }] }],
      },
    }), { mode: 0o600 })

    const previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    const disposers = []
    const adapters = []
    const tools = []
    const routes = []
    const events = []
    let replaceCalls = 0
    const ctx = {
      get: () => undefined,
      emit: (name, ...args) => { events.push({ name, args }) },
      effect: (fn) => {
        const dispose = fn()
        if (typeof dispose === 'function') disposers.push(dispose)
        return dispose
      },
      inject: (_names, callback) => callback(ctx),
      llm: {
        registerAdapter: (providers, adapter) => {
          adapters.push({ providers: [...providers], adapter })
          const handle = () => {}
          handle.replace = (next) => { replaceCalls++; handle.current = [...next] }
          return handle
        },
      },
      tools: {
        register: (tool) => { tools.push(tool); return () => {} },
      },
      connection: {
        fetch: {
          register: (route) => { routes.push(route); return async () => {} },
        },
      },
    }
    try {
      await apply(ctx, {})
      assert.equal(adapters.length, 1)
      assert.deepEqual(adapters[0].providers, ['gemini'])
      assert.equal(adapters[0].adapter.providerInfo('gemini').name, 'Gemini')
      assert.equal(tools.length, 1)
      assert.equal(tools[0].name, 'image_generate')
      assert.equal(tools[0].parameters.properties.prompt.type, 'string')
      assert.equal(routes.length, 8)

      const byPath = Object.fromEntries(routes.map(route => [route.path, route]))
      const stateResponse = await byPath['/api/gemini/state'].fetch(new Request('http://dsh.local/api/gemini/state'))
      assert.equal(stateResponse.status, 200)
      assert.equal(stateResponse.headers.get('cache-control'), 'no-store')
      const payload = await stateResponse.json()
      assert.equal(payload.ok, true)
      assert.equal(payload.state.loggedIn, true)
      assert.equal(payload.state.account.email, 'user@example.com')
      assert.equal(payload.state.account.tierLabel, 'Google AI Pro')
      assert.equal(payload.state.quota.groups[0].buckets[0].usedPercent, 20)
      assert.equal(payload.state.models.chat[0].id, 'gemini-3.1-pro')
      assert.deepEqual(payload.state.models.chat[0].efforts, ['low', 'high'])
      assert.equal(payload.state.models.imageModel, 'gemini-3.1-flash-image')
      const serialized = JSON.stringify(payload)
      assert.equal(serialized.includes('access-secret'), false)
      assert.equal(serialized.includes('refresh-secret'), false)

      const preferences = await byPath['/api/gemini/preferences'].fetch(new Request('http://dsh.local/api/gemini/preferences', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ proxy: 'http://127.0.0.1:7890', imageModel: 'gemini-3.1-flash-image' }),
      }))
      assert.equal(preferences.status, 200)
      const prefsBody = await preferences.json()
      assert.equal(prefsBody.preferences.proxy, 'http://127.0.0.1:7890')
      assert.equal((await stat(join(dataDir, 'preferences.json'))).mode & 0o777, 0o600)
      assert.equal(replaceCalls, 0)
    } finally {
      for (const dispose of disposers.reverse()) {
        try { await dispose() } catch { /* best-effort teardown */ }
      }
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
    }
  })

  it('declares optional config with inline defaults', () => {
    assert.equal(Config[Symbol.for('schemastery')], true)
    assert.deepEqual(Config({}), { proxy: '', imageModel: '', imageGenerate: true, clientVersion: '' })
    assert.equal(Config({ imageGenerate: false }).imageGenerate, false)
  })
})
