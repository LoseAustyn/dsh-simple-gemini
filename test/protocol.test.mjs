import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  DEFAULT_CONTEXT_WINDOW, DEFAULT_IMAGE_MODEL, DEFAULT_MAX_OUTPUT_TOKENS, EFFORT_LEVELS,
  FALLBACK_CHAT_MODEL_IDS, FALLBACK_IMAGE_MODEL_IDS, MAX_REFERENCE_IMAGES, REPLAY_KIND,
  SKIP_THOUGHT_SIGNATURE,
} from '../lib/constants.js'
import { UpstreamError } from '../lib/errors.js'
import {
  GeminiChatStreamTranslator, buildCatalog, buildChatEnvelope, buildImageEnvelope,
  defaultImageModel, deriveSessionId, extractImageParts, fallbackEntries, isImageModelId,
  isPublishableModelId, parseAvailableModels, parseModelQuota, parseQuotaSummary,
  parseSseStream, prettyModelName, resolveRequestMessages, resolveUpstreamModelId,
  sanitizeToolSchema, splitEffortModelId,
} from '../lib/protocol.js'

/** Build a web ReadableStream from string chunks. */
function textStream(chunks) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
      controller.close()
    },
  })
}

async function collect(iterable) {
  const out = []
  for await (const item of iterable) out.push(item)
  return out
}

describe('model id helpers', () => {
  it('splits effort suffixes', () => {
    assert.deepEqual(splitEffortModelId('gemini-3.1-pro-high'), { baseId: 'gemini-3.1-pro', effort: 'high' })
    assert.deepEqual(splitEffortModelId('gemini-3.1-pro-xhigh'), { baseId: 'gemini-3.1-pro', effort: 'xhigh' })
    assert.equal(splitEffortModelId('gemini-3-flash'), null)
    assert.equal(splitEffortModelId('gemini-3.1-flash-image'), null)
    assert.equal(splitEffortModelId(''), null)
    assert.equal(splitEffortModelId(undefined), null)
  })

  it('classifies image, publishable and display names', () => {
    assert.equal(isImageModelId('gemini-3.1-flash-image'), true)
    assert.equal(isImageModelId('gemini-3-pro-image'), true)
    assert.equal(isImageModelId('imagen-4'), true)
    assert.equal(isImageModelId('nano-banana-pro'), true)
    assert.equal(isImageModelId('gemini-3.1-pro'), false)
    assert.equal(isPublishableModelId('gemini-3.1-pro'), true)
    assert.equal(isPublishableModelId('claude-sonnet-4-6'), true)
    assert.equal(isPublishableModelId('chat_internal'), false)
    assert.equal(isPublishableModelId('tab_complete'), false)
    assert.equal(isPublishableModelId(''), false)
    assert.equal(isPublishableModelId('   '), false)
    assert.equal(prettyModelName('gemini-3.1-pro'), 'Gemini 3.1 Pro')
    assert.equal(prettyModelName('gemini-3.1-flash-image'), 'Gemini 3.1 Flash Image')
    assert.equal(prettyModelName('gemini-3-flash'), 'Gemini 3 Flash')
    assert.equal(prettyModelName(''), '')
  })
})

describe('model catalog', () => {
  const raw = {
    models: {
      'gemini-3.1-pro-high': { displayName: 'Gemini 3.1 Pro (High)', maxTokens: 1_048_576, maxOutputTokens: 65_536, supportsImages: true },
      'gemini-3.1-pro-low': { maxTokens: 1_000_000, maxOutputTokens: 32_000 },
      'gemini-3.1-flash-image': { displayName: 'Gemini 3.1 Flash Image', maxTokens: 65_536, maxOutputTokens: 8_192 },
      'chat_internal': {},
      'tab_complete': {},
      'claude-sonnet-4-6': {},
      'gemini-4-argon-disabled': { disabled: true, tagDescription: 'Available to Ultra and paid Pro' },
      '': {},
    },
  }

  it('parses map and array shapes and filters non-Gemini/internal/disabled ids', () => {
    const parsed = parseAvailableModels(raw)
    assert.deepEqual(parsed.entries.map(entry => entry.id), [
      'gemini-3.1-pro-high', 'gemini-3.1-pro-low', 'gemini-3.1-flash-image', 'gemini-4-argon-disabled',
    ])
    assert.equal(parsed.entries[0].contextWindow, 1_048_576)
    assert.equal(parsed.entries[0].maxOutputTokens, 65_536)
    assert.equal(parsed.entries[0].supportsImages, true)
    assert.equal(parsed.entries[3].disabled, true)
    assert.equal(parsed.entries[3].disabledReason, 'Available to Ultra and paid Pro')
    assert.deepEqual(parsed.unavailable, { 'gemini-4-argon-disabled': 'Available to Ultra and paid Pro' })

    const list = parseAvailableModels({ response: { models: [{ id: 'gemini-3-flash', maxTokens: 1_000_000, maxCompletionTokens: 12_000 }, { id: 'chat_x' }, 'gemini-3.1-flash-image'] } })
    assert.deepEqual(list.entries.map(entry => entry.id), ['gemini-3-flash', 'gemini-3.1-flash-image'])
    assert.equal(list.entries[0].contextWindow, 1_000_000)
    assert.equal(list.entries[0].maxOutputTokens, 12_000)
    assert.deepEqual(parseAvailableModels({}), { entries: [], unavailable: {} })
  })

  it('builds a grouped catalog with efforts, images and defaults', () => {
    const parsed = parseAvailableModels(raw)
    const catalog = buildCatalog(parsed.entries)
    assert.deepEqual(catalog.chat.map(entry => entry.id), ['gemini-3.1-pro'])
    const pro = catalog.chat[0]
    assert.equal(pro.name, 'Gemini 3.1 Pro')
    assert.equal(pro.inputModalities.join(','), 'text,image')
    assert.equal(pro.contextWindow, 1_048_576)
    assert.equal(pro.maxTokens, 65_536)
    assert.deepEqual(pro.efforts, ['low', 'high'])
    assert.deepEqual(pro.variants, { low: 'gemini-3.1-pro-low', high: 'gemini-3.1-pro-high' })
    assert.equal(pro.defaultEffort, 'high')
    assert.deepEqual(EFFORT_LEVELS.filter(level => pro.efforts.includes(level)), pro.efforts)
    assert.deepEqual(catalog.image, [{ id: 'gemini-3.1-flash-image', name: 'Gemini 3.1 Flash Image' }])
    assert.deepEqual(catalog.unavailable, { 'gemini-4-argon-disabled': 'Available to Ultra and paid Pro' })
  })

  it('keeps exact ids separate and defaults capacities', () => {
    const catalog = buildCatalog([
      { id: 'gemini-3-flash', displayName: 'Gemini 3 Flash' },
      { id: 'gemini-3-pro-image' },
    ])
    assert.deepEqual(catalog.chat.map(entry => entry.id), ['gemini-3-flash'])
    const chat = catalog.chat[0]
    assert.equal(chat.efforts, undefined)
    assert.equal(chat.variants, undefined)
    assert.equal(chat.defaultEffort, undefined)
    assert.equal(chat.contextWindow, DEFAULT_CONTEXT_WINDOW)
    assert.equal(chat.maxTokens, DEFAULT_MAX_OUTPUT_TOKENS)
    assert.deepEqual(catalog.image, [{ id: 'gemini-3-pro-image', name: 'Gemini 3 Pro Image' }])
  })

  it('does not collapse a family when the base id is itself advertised', () => {
    const catalog = buildCatalog([
      { id: 'gemini-4-argon' },
      { id: 'gemini-4-argon-high' },
      { id: 'gemini-4-argon-low' },
    ])
    assert.deepEqual(catalog.chat.map(entry => entry.id), ['gemini-4-argon', 'gemini-4-argon-high', 'gemini-4-argon-low'])
    assert.equal(catalog.chat.every(entry => entry.variants === undefined), true)
  })

  it('falls back to the built-in catalog when no usable entries remain', () => {
    const empty = buildCatalog([])
    assert.deepEqual(fallbackEntries().map(entry => entry.id), [...FALLBACK_CHAT_MODEL_IDS, ...FALLBACK_IMAGE_MODEL_IDS])
    assert.deepEqual(empty.chat.map(entry => entry.id), ['gemini-3.1-pro', 'gemini-3.7-flash-high', 'gemini-3-flash'])
    assert.deepEqual(empty.image.map(entry => entry.id), [...FALLBACK_IMAGE_MODEL_IDS])
    assert.deepEqual(empty.chat[0].efforts, ['low', 'high'])
    assert.equal(empty.chat[0].defaultEffort, 'high')
    assert.equal(empty.chat[1].variants, undefined)

    const disabledOnly = buildCatalog([{ id: 'gemini-4-argon-disabled', disabled: true, disabledReason: 'Needs Ultra' }])
    assert.equal(disabledOnly.chat.length > 0, true)
    assert.deepEqual(disabledOnly.unavailable, { 'gemini-4-argon-disabled': 'Needs Ultra' })
  })

  it('chooses a default image model', () => {
    assert.equal(defaultImageModel({ image: [{ id: 'gemini-3-pro-image' }, { id: DEFAULT_IMAGE_MODEL }] }), DEFAULT_IMAGE_MODEL)
    assert.equal(defaultImageModel({ image: [{ id: 'gemini-3-pro-image' }] }), 'gemini-3-pro-image')
    assert.equal(defaultImageModel({ image: [] }), undefined)
    assert.equal(defaultImageModel(undefined), undefined)
  })

  it('resolves DSH model + effort to upstream ids', () => {
    const catalog = buildCatalog(parseAvailableModels(raw).entries)
    assert.equal(resolveUpstreamModelId('gemini-3.1-pro', 'low', catalog), 'gemini-3.1-pro-low')
    assert.equal(resolveUpstreamModelId('gemini-3.1-pro', 'high', catalog), 'gemini-3.1-pro-high')
    assert.equal(resolveUpstreamModelId('gemini-3.1-pro', 'bogus', catalog), 'gemini-3.1-pro-high')
    assert.equal(resolveUpstreamModelId('gemini-3.1-pro', undefined, catalog), 'gemini-3.1-pro-high')
    assert.equal(resolveUpstreamModelId('gemini-3.1-flash-image', 'low', catalog), 'gemini-3.1-flash-image')
    assert.equal(resolveUpstreamModelId('gemini-4-nova', 'low', catalog), 'gemini-4-nova-low')
    assert.equal(resolveUpstreamModelId('gemini-4-nova', undefined, catalog), 'gemini-4-nova')
    assert.equal(resolveUpstreamModelId('gemini-3.1-pro-high', 'low', { chat: [{ id: 'gemini-3.1-pro-high' }] }), 'gemini-3.1-pro-high')
    assert.equal(resolveUpstreamModelId('gemini-3.1-pro-high', 'low', catalog), 'gemini-3.1-pro-low')
    assert.equal(resolveUpstreamModelId('gemini-3.1-pro', 'low', { id: 'gemini-3.1-pro', variants: { low: 'v-low', high: 'v-high' }, defaultEffort: 'high' }), 'v-low')
    assert.equal(resolveUpstreamModelId('gemini-3.1-pro', 'max', { id: 'gemini-3.1-pro', variants: { low: 'v-low', high: 'v-high' }, defaultEffort: 'high' }), 'v-high')
    assert.equal(resolveUpstreamModelId('gemini-3-flash', 'high', [{ id: 'gemini-3-flash' }]), 'gemini-3-flash')
  })
})

describe('session id derivation', () => {
  it('is stable from sessionId or first user text + account, and random otherwise', () => {
    const a = deriveSessionId({ sessionId: 'session-abc' })
    assert.match(a, /^-\d+$/)
    assert.equal(deriveSessionId({ sessionId: 'session-abc' }), a)
    assert.notEqual(deriveSessionId({ sessionId: 'session-xyz' }), a)

    const messages = [
      { role: 'system', content: [{ type: 'text', text: 'system prompt' }] },
      { role: 'user', content: [{ type: 'text', text: 'first question' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
    ]
    const b = deriveSessionId({ messages, account: 'user@example.com' })
    const c = deriveSessionId({ messages, account: { email: 'user@example.com', project: 'p1' } })
    assert.match(b, /^-\d+$/)
    assert.equal(deriveSessionId({ messages, account: 'user@example.com' }), b)
    assert.notEqual(deriveSessionId({ messages, account: 'other@example.com' }), b)
    assert.notEqual(b, c)
    assert.notEqual(deriveSessionId({ messages: [{ role: 'user', content: [{ type: 'text', text: 'different' }] }], account: 'user@example.com' }), b)

    const imageOnly = [{ role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'sha256:img' } }] }]
    assert.match(deriveSessionId({ messages: imageOnly, account: 'a@b' }), /^-\d+$/)
    assert.equal(deriveSessionId({ messages: imageOnly, account: 'a@b' }), deriveSessionId({ messages: imageOnly, account: 'a@b' }))
    assert.match(deriveSessionId({ messages: [] }), /^-\d+$/)
    assert.match(deriveSessionId({}), /^-\d+$/)
  })
})

describe('tool schema sanitization', () => {
  it('allows only proto keys, rewrites const and inlines local refs', () => {
    const schema = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      title: 'Args',
      additionalProperties: false,
      properties: {
        path: { type: ['string', 'null'], description: 'File path', format: 'uri', minLength: 1, default: 'x' },
        mode: { type: 'string', const: 'fast' },
        count: { type: 'integer', minimum: 1, maximum: 10, enum: [1, 2] },
        numericConst: { type: 'number', const: 5 },
        kind: { type: 'string', enum: ['a', 'b'] },
        nested: { type: 'object', properties: { flag: { type: 'boolean' } }, required: ['flag', 3, ''], propertyOrdering: ['flag', 2] },
        list: { type: 'array', items: { type: 'string', enum: ['x', 'y'] } },
        choice: { anyOf: [{ type: 'string' }, { type: 'object', properties: { id: { type: 'string' } } }, { not: {} }] },
        file: { $ref: '#/$defs/File', description: 'A file' },
      },
      required: ['path', 'mode', 5, ''],
      $defs: {
        File: { type: 'object', title: 'File', properties: { name: { type: 'string', const: 'n' } }, required: ['name'] },
      },
    }
    const out = sanitizeToolSchema(schema)
    assert.equal(out.$schema, undefined)
    assert.equal(out.additionalProperties, undefined)
    assert.equal(out.title, undefined)
    assert.equal(out.type, 'object')
    assert.deepEqual(out.required, ['path', 'mode'])
    assert.deepEqual(out.properties.path, { type: 'string', description: 'File path' })
    assert.deepEqual(out.properties.mode, { type: 'string', enum: ['fast'] })
    assert.deepEqual(out.properties.count, { type: 'integer' })
    assert.deepEqual(out.properties.numericConst, { type: 'number', enum: ['5'] })
    assert.deepEqual(out.properties.kind, { type: 'string', enum: ['a', 'b'] })
    assert.deepEqual(out.properties.nested, {
      type: 'object',
      properties: { flag: { type: 'boolean' } },
      required: ['flag'],
      propertyOrdering: ['flag'],
    })
    assert.deepEqual(out.properties.list, { type: 'array', items: { type: 'string', enum: ['x', 'y'] } })
    assert.deepEqual(out.properties.choice.anyOf, [
      { type: 'string' },
      { type: 'object', properties: { id: { type: 'string' } } },
    ])
    assert.deepEqual(out.properties.file, {
      type: 'object',
      description: 'A file',
      properties: { name: { type: 'string', enum: ['n'] } },
      required: ['name'],
    })
    assert.equal(JSON.stringify(out).includes('const'), false)
    assert.equal(JSON.stringify(out).includes('not'), false)
  })

  it('handles cyclic refs, deep nesting and non-object roots safely', () => {
    const cyclic = sanitizeToolSchema({ $defs: { A: { $ref: '#/$defs/A' } }, $ref: '#/$defs/A' })
    assert.deepEqual(cyclic, { type: 'object', properties: {} })
    let deep = { type: 'string' }
    for (let index = 0; index < 20; index += 1) deep = { type: 'object', properties: { child: deep } }
    const deepOut = sanitizeToolSchema(deep)
    assert.equal(deepOut.type, 'object')
    assert.equal(JSON.stringify(deepOut).length < 5_000, true)
    assert.deepEqual(sanitizeToolSchema(null), { type: 'object', properties: {} })
    assert.deepEqual(sanitizeToolSchema('nope'), { type: 'object', properties: {} })
    assert.deepEqual(sanitizeToolSchema({}), { type: 'object', properties: {} })
    assert.deepEqual(sanitizeToolSchema({ description: 'only text' }), { description: 'only text', type: 'object', properties: {} })
  })
})

describe('resolveRequestMessages', () => {
  const imageRef = { attachmentId: 'sha256:abc', mediaType: 'image/png', bytes: 3, width: 1, height: 1 }
  const offloadedRef = { attachmentId: 'sha256:off', mediaType: 'image/png', bytes: 3, width: 1, height: 1 }
  const toolRef = { attachmentId: 'sha256:tool', mediaType: 'image/jpeg', bytes: 2, width: 1, height: 1 }

  it('resolves retained images and replaces offloaded images without mutating input', async () => {
    const calls = []
    const attachments = {
      async readImage(ref, signal) {
        calls.push({ ref, signal })
        return { ref, data: new Uint8Array([1, 2, 3]) }
      },
    }
    const signal = new AbortController().signal
    const input = [
      {
        id: 'm1', role: 'user', source: { kind: 'user' },
        content: [
          { type: 'text', text: 'look' },
          { type: 'image', attachment: imageRef },
          { type: 'image', attachment: offloadedRef, offloaded: true },
        ],
      },
      {
        id: 'm2', role: 'tool', toolCallId: 'c1', isError: false, source: { kind: 'tool', callId: 'c1' },
        content: [{ type: 'image', attachment: toolRef }, { type: 'text', text: 'ok' }],
      },
    ]
    const snapshot = structuredClone(input)
    const out = await resolveRequestMessages(input, { attachments, signal })
    assert.deepEqual(input, snapshot)
    assert.equal(out[0].id, 'm1')
    assert.deepEqual(out[0].content[0], { type: 'text', text: 'look' })
    assert.deepEqual(out[0].content[1], { type: 'image', mediaType: 'image/png', dataBase64: Buffer.from([1, 2, 3]).toString('base64') })
    assert.equal(out[0].content[2].type, 'text')
    assert.match(out[0].content[2].text, /^\[image omitted to fit request limits\]/)
    assert.match(out[0].content[2].text, /sha256:off/)
    assert.deepEqual(out[1].content[0], { type: 'image', mediaType: 'image/jpeg', dataBase64: Buffer.from([1, 2, 3]).toString('base64') })
    assert.equal(out[1].toolCallId, 'c1')
    assert.equal(calls.length, 2)
    assert.equal(calls[0].signal, signal)
    assert.equal(calls[0].ref.attachmentId, 'sha256:abc')
  })

  it('throws an invalid UpstreamError when attachments are missing or reads fail', async () => {
    const messages = [{ role: 'user', content: [{ type: 'image', attachment: imageRef }] }]
    await assert.rejects(
      resolveRequestMessages(messages, {}),
      error => error instanceof UpstreamError && error.kind === 'invalid' && /attachments/i.test(error.message),
    )
    await assert.rejects(
      resolveRequestMessages(messages, { attachments: { readImage: async () => { throw new Error('boom') } } }),
      error => error instanceof UpstreamError && error.kind === 'invalid',
    )
    const aborted = new AbortController()
    aborted.abort()
    await assert.rejects(
      resolveRequestMessages(messages, { attachments: { readImage: async () => ({ data: new Uint8Array() }) }, signal: aborted.signal }),
      error => error.name === 'AbortError',
    )
  })

  it('resolves images nested inside legacy tool-result content', async () => {
    const attachments = {
      async readImage(ref) { return { ref, data: new Uint8Array([9, 8, 7]) } },
    }
    const input = [{
      id: 'm1',
      role: 'user',
      content: [
        { type: 'tool-result', toolCallId: 'c1', isError: false, content: [{ type: 'image', attachment: toolRef }, { type: 'text', text: 'done' }] },
      ],
    }]
    const snapshot = structuredClone(input)
    const out = await resolveRequestMessages(input, { attachments })
    assert.deepEqual(input, snapshot)
    assert.deepEqual(out[0].content[0].content[0], {
      type: 'image', mediaType: 'image/jpeg', dataBase64: Buffer.from([9, 8, 7]).toString('base64'),
    })
    assert.equal(out[0].content[0].content[1].text, 'done')
  })
})

describe('buildChatEnvelope', () => {
  it('builds system, user content, generationConfig and envelope fields', () => {
    const envelope = buildChatEnvelope({
      provider: 'gemini',
      model: 'gemini-3.1-pro',
      upstreamModel: 'gemini-3.1-pro-high',
      project: 'proj-1',
      system: 'Explicit system',
      messages: [
        { id: 's1', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'System A' }, { type: 'text', text: '  ' }] },
        {
          id: 'u1', role: 'user', source: { kind: 'user' },
          content: [
            { type: 'text', text: 'Hello' },
            { type: 'image', mediaType: 'image/png', dataBase64: 'AAAA' },
            { type: 'file', attachment: { attachmentId: 'sha256:f', name: 'notes.txt', bytes: 12 } },
          ],
        },
        { id: 'd1', role: 'developer', content: [{ type: 'tool-addition', toolName: 'x' }, { type: 'text', text: 'Dev note' }] },
      ],
      temperature: 0.7,
      maxTokens: 4096,
      stop: ['END', ''],
      sessionId: 'sess-1',
    })
    assert.equal(envelope.model, 'gemini-3.1-pro-high')
    assert.equal(envelope.project, 'proj-1')
    assert.equal(envelope.requestType, 'agent')
    assert.match(envelope.requestId, /^agent-[0-9a-f-]{36}$/)
    assert.equal(envelope.userAgent, 'antigravity')
    assert.equal(envelope.request.sessionId, 'sess-1')
    assert.equal(envelope.request.systemInstruction.role, 'user')
    assert.equal(envelope.request.systemInstruction.parts[0].text, 'Explicit system\n\nSystem A\n\nDev note')
    assert.equal(envelope.request.contents.length, 1)
    const parts = envelope.request.contents[0].parts
    assert.deepEqual(parts[0], { text: 'Hello' })
    assert.deepEqual(parts[1], { inlineData: { mimeType: 'image/png', data: 'AAAA' } })
    assert.match(parts[2].text, /notes\.txt/)
    assert.match(parts[2].text, /sha256:f/)
    assert.equal(envelope.request.generationConfig.temperature, 0.7)
    assert.equal(envelope.request.generationConfig.maxOutputTokens, undefined)
    assert.deepEqual(envelope.request.generationConfig.stopSequences, ['END'])
    assert.equal(envelope.request.tools, undefined)
  })

  it('sends maxOutputTokens only for non-Gemini-3/4 models', () => {
    const older = buildChatEnvelope({ model: 'gemini-2.5-flash', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], maxTokens: 2048 })
    assert.equal(older.request.generationConfig.maxOutputTokens, 2048)
    assert.equal('temperature' in older.request.generationConfig, false)
    const four = buildChatEnvelope({ model: 'gemini-4-argon', upstreamModel: 'gemini-4-argon-high', messages: [], maxTokens: 2048 })
    assert.equal(four.request.generationConfig, undefined)
    const three = buildChatEnvelope({ model: 'gemini-3.5-pro', messages: [], maxTokens: 2048 })
    assert.equal(three.request.generationConfig, undefined)
  })

  it('replays thought signatures aligned by block index only for the matching provider/model and replay kind', () => {
    const replayState = {
      response: { kind: REPLAY_KIND, version: 1, model: 'gemini-3.1-pro-high' },
      blocks: [{ thoughtSignature: 'sig-r' }, { thoughtSignature: 'sig-t' }, {}],
    }
    const messages = [
      {
        id: 'a1', role: 'assistant', source: { kind: 'model', provider: 'gemini', model: 'gemini-3.1-pro', replayState },
        content: [
          { type: 'reasoning', text: 'think' },
          { type: 'text', text: 'answer' },
          { type: 'tool-call', id: 'call_1', name: 'read_file', arguments: '{"path":"a"}' },
        ],
      },
      {
        id: 't1', role: 'tool', toolCallId: 'call_1', source: { kind: 'tool', callId: 'call_1' },
        content: [{ type: 'text', text: 'file body' }],
      },
    ]
    const envelope = buildChatEnvelope({ model: 'gemini-3.1-pro', upstreamModel: 'gemini-3.1-pro-high', messages })
    assert.deepEqual(envelope.request.contents[0], { role: 'user', parts: [{ text: '.' }] })
    const model = envelope.request.contents[1]
    assert.equal(model.role, 'model')
    assert.deepEqual(model.parts[0], { text: 'think', thought: true, thoughtSignature: 'sig-r' })
    assert.deepEqual(model.parts[1], { text: 'answer', thoughtSignature: 'sig-t' })
    assert.deepEqual(model.parts[2], {
      functionCall: { name: 'read_file', args: { path: 'a' }, id: 'call_1' },
      thoughtSignature: SKIP_THOUGHT_SIGNATURE,
    })
    assert.deepEqual(envelope.request.contents[2], {
      role: 'user',
      parts: [{ functionResponse: { id: 'call_1', name: 'read_file', response: { result: 'file body' } } }],
    })

    // Provider mismatch: signatures are not trusted, so function calls use the sentinel.
    const wrongProvider = buildChatEnvelope({
      model: 'gemini-3.1-pro',
      upstreamModel: 'gemini-3.1-pro-high',
      messages: [{ ...messages[0], source: { ...messages[0].source, provider: 'other' } }],
    })
    assert.equal(wrongProvider.request.contents[1].parts[2].thoughtSignature, SKIP_THOUGHT_SIGNATURE)
    assert.equal(wrongProvider.request.contents[1].parts[0].thoughtSignature, undefined)

    // Wrong model / wrong replay kind also skip signatures.
    const wrongModel = buildChatEnvelope({
      model: 'gemini-3.1-pro',
      upstreamModel: 'gemini-3.1-pro-high',
      messages: [{ ...messages[0], source: { ...messages[0].source, model: 'gemini-3.1-pro-high' } }],
    })
    assert.equal(wrongModel.request.contents[1].parts[2].thoughtSignature, SKIP_THOUGHT_SIGNATURE)
    const wrongKind = buildChatEnvelope({
      model: 'gemini-3.1-pro',
      upstreamModel: 'gemini-3.1-pro-high',
      messages: [{ ...messages[0], source: { ...messages[0].source, replayState: { response: { kind: 'other' }, blocks: [{ thoughtSignature: 'x' }] } } }],
    })
    assert.equal(wrongKind.request.contents[1].parts[2].thoughtSignature, SKIP_THOUGHT_SIGNATURE)
    assert.equal(wrongKind.request.contents[1].parts[0].thoughtSignature, undefined)
  })

  it('includes empty reasoning with signature, parses args, and handles malformed tool calls', () => {
    const envelope = buildChatEnvelope({
      model: 'gemini-3.1-pro',
      upstreamModel: 'gemini-3.1-pro-high',
      messages: [
        {
          role: 'assistant',
          source: {
            kind: 'model',
            provider: 'gemini',
            model: 'gemini-3.1-pro',
            replayState: {
              response: { kind: REPLAY_KIND, version: 1, model: 'gemini-3.1-pro-high' },
              blocks: [{ thoughtSignature: 'sig-empty' }, {}, { thoughtSignature: 'sig-c1' }],
            },
          },
          content: [
            { type: 'reasoning', text: '' },
            { type: 'text', text: '' },
            { type: 'tool-call', id: 'c1', name: 't1', arguments: 'not-json' },
            { type: 'tool-call', name: 't2', arguments: '[1,2]' },
            { type: 'image', mediaType: 'image/png', dataBase64: 'IGNORED' },
            { type: 'file', attachment: { attachmentId: 'sha256:file', name: 'x.bin' } },
          ],
        },
        { role: 'tool', source: { kind: 'tool', callId: 'c1' }, toolCallId: 'c1', content: [{ type: 'text', text: 'result' }] },
      ],
    })
    assert.deepEqual(envelope.request.contents[0], { role: 'user', parts: [{ text: '.' }] })
    const model = envelope.request.contents[1]
    assert.deepEqual(model.parts[0], { text: '', thought: true, thoughtSignature: 'sig-empty' })
    const toolParts = model.parts.filter(part => part.functionCall)
    assert.deepEqual(toolParts[0].functionCall, { name: 't1', args: {}, id: 'c1' })
    assert.equal(toolParts[0].thoughtSignature, 'sig-c1')
    assert.deepEqual(toolParts[1].functionCall, { name: 't2', args: {} })
    assert.equal(toolParts[1].functionCall.id, undefined)
    assert.equal(toolParts[1].thoughtSignature, SKIP_THOUGHT_SIGNATURE)
    assert.equal(model.parts.some(part => part.inlineData), false)
    assert.equal(model.parts.some(part => typeof part.text === 'string' && part.text.includes('x.bin')), true)
    assert.equal(envelope.request.contents[2].parts[0].functionResponse.name, 't1')
  })

  it('merges consecutive tool results into one user content with trailing images', () => {
    const envelope = buildChatEnvelope({
      model: 'gemini-3.1-pro',
      messages: [
        {
          role: 'assistant', source: { kind: 'model', provider: 'gemini', model: 'gemini-3.1-pro' },
          content: [
            { type: 'tool-call', id: 'c1', name: 'first_tool', arguments: '{}' },
            { type: 'tool-call', id: 'c2', name: 'second_tool', arguments: '{}' },
          ],
        },
        {
          role: 'tool', toolCallId: 'c1', source: { kind: 'tool', callId: 'c1' },
          content: [{ type: 'text', text: 'one' }, { type: 'image', mediaType: 'image/png', dataBase64: 'IMG1' }],
        },
        {
          role: 'tool', toolCallId: 'c2', isError: true, source: { kind: 'tool', callId: 'c2' },
          content: [{ type: 'text', text: '' }],
        },
        { role: 'user', content: [{ type: 'text', text: 'next' }] },
        {
          role: 'tool', toolCallId: 'unknown', source: { kind: 'tool', callId: 'unknown' },
          content: [{ type: 'image', mediaType: 'image/png', dataBase64: 'IMG2' }],
        },
      ],
    })
    const contents = envelope.request.contents
    assert.equal(contents[0].role, 'user')
    assert.equal(contents[1].role, 'model')
    assert.deepEqual(contents[2], {
      role: 'user',
      parts: [
        { functionResponse: { id: 'c1', name: 'first_tool', response: { result: 'one' } } },
        { functionResponse: { id: 'c2', name: 'second_tool', response: { error: 'Tool failed' } } },
        { inlineData: { mimeType: 'image/png', data: 'IMG1' } },
      ],
    })
    assert.deepEqual(contents[3], { role: 'user', parts: [{ text: 'next' }] })
    assert.deepEqual(contents[4], {
      role: 'user',
      parts: [
        { functionResponse: { id: 'unknown', name: 'tool', response: { result: 'Image attached' } } },
        { inlineData: { mimeType: 'image/png', data: 'IMG2' } },
      ],
    })
  })

  it('supports legacy tool-result blocks and skips empty messages', () => {
    const envelope = buildChatEnvelope({
      model: 'gemini-3-flash',
      messages: [
        { role: 'user', content: [] },
        {
          role: 'user', content: [
            { type: 'tool-result', toolCallId: 'c9', name: 'lookup', content: [{ type: 'text', text: 'result' }, { type: 'image', mediaType: 'image/png', dataBase64: 'T' }] },
            { type: 'text', text: 'after' },
            { type: 'tool-addition', toolName: 'ignored' },
          ],
        },
        { role: 'assistant', content: [{ type: 'text', text: '' }] },
      ],
    })
    assert.equal(envelope.request.contents.length, 1)
    assert.deepEqual(envelope.request.contents[0].parts, [
      { functionResponse: { id: 'c9', name: 'lookup', response: { result: 'result' } } },
      { text: 'after' },
      { inlineData: { mimeType: 'image/png', data: 'T' } },
    ])
    const empty = buildChatEnvelope({ model: 'gemini-3-flash', messages: [{ role: 'user', content: [] }, { role: 'assistant', content: [{ type: 'text', text: '' }] }] })
    assert.deepEqual(empty.request.contents, [])
    assert.equal(empty.request.systemInstruction, undefined)
    assert.equal(empty.request.generationConfig, undefined)
    assert.match(empty.request.sessionId, /^-\d+$/)
  })

  it('sanitizes tool declarations', () => {
    const envelope = buildChatEnvelope({
      model: 'gemini-3-flash',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      tools: [
        {
          name: 'image_generate',
          description: 'Generate an image',
          parameters: {
            type: 'object',
            $schema: 'x',
            additionalProperties: false,
            properties: { prompt: { type: 'string' }, mode: { type: 'string', const: 'fast' } },
            required: ['prompt'],
          },
        },
        { type: 'function', function: { name: 'legacy_tool', description: 'Legacy tool', parameters: { type: 'object', properties: { x: { type: 'string' } } } } },
        { name: '', description: 'no name' },
        { name: 'no_params', description: 'No parameters' },
      ],
    })
    const declarations = envelope.request.tools[0].functionDeclarations
    assert.deepEqual(declarations.map(item => item.name), ['image_generate', 'legacy_tool', 'no_params'])
    assert.deepEqual(declarations[0].parameters.properties.mode, { type: 'string', enum: ['fast'] })
    assert.equal(declarations[0].parameters.additionalProperties, undefined)
    assert.equal(declarations[0].parameters.$schema, undefined)
    assert.equal(declarations[0].description, 'Generate an image')
    assert.deepEqual(declarations[1].parameters, { type: 'object', properties: { x: { type: 'string' } } })
    assert.deepEqual(declarations[2].parameters, { type: 'object', properties: {} })
    assert.equal(buildChatEnvelope({ model: 'gemini-3-flash', messages: [], tools: [] }).request.tools, undefined)
  })
})

describe('buildImageEnvelope', () => {
  it('builds an image_gen envelope with requestId and imageConfig', () => {
    const envelope = buildImageEnvelope({
      model: 'gemini-3-pro-image',
      project: 'proj-1',
      prompt: 'A cat',
      referenceImages: [
        { mediaType: 'image/png', dataBase64: 'AAA' },
        { mimeType: 'image/jpeg', data: 'BBB' },
        { bad: true },
      ],
      aspectRatio: '16:9',
      imageSize: '2K',
      sessionId: 'sess-img',
      now: 1_700_000_000_000,
    })
    assert.equal(envelope.model, 'gemini-3-pro-image')
    assert.equal(envelope.project, 'proj-1')
    assert.equal(envelope.requestType, 'image_gen')
    assert.equal(envelope.userAgent, 'antigravity')
    assert.match(envelope.requestId, /^image_gen\/1700000000000\/[0-9a-f-]{36}\/0$/)
    assert.equal(envelope.request.sessionId, 'sess-img')
    assert.equal(envelope.request.contents.length, 1)
    assert.equal(envelope.request.contents[0].role, 'user')
    assert.deepEqual(envelope.request.contents[0].parts, [
      { text: 'A cat' },
      { inlineData: { mimeType: 'image/png', data: 'AAA' } },
      { inlineData: { mimeType: 'image/jpeg', data: 'BBB' } },
    ])
    assert.deepEqual(envelope.request.generationConfig, {
      responseModalities: ['TEXT', 'IMAGE'],
      imageConfig: { aspectRatio: '16:9', imageSize: '2K' },
    })
  })

  it('supports custom requestId, now functions, no imageConfig and the reference limit', () => {
    const refs = Array.from({ length: MAX_REFERENCE_IMAGES + 2 }, (_, index) => ({ mediaType: 'image/png', dataBase64: `IMG${index}` }))
    const envelope = buildImageEnvelope({
      model: 'gemini-3.1-flash-image',
      prompt: 'edit',
      referenceImages: refs,
      sessionId: 's',
      now: () => 1234,
      requestId: 'custom-id',
    })
    assert.equal(envelope.requestId, 'custom-id')
    assert.equal(envelope.project, undefined)
    assert.equal(envelope.request.contents[0].parts.length, 1 + MAX_REFERENCE_IMAGES)
    assert.equal(envelope.request.contents[0].parts[1].inlineData.data, 'IMG0')
    assert.deepEqual(envelope.request.generationConfig, { responseModalities: ['TEXT', 'IMAGE'] })
    const defaulted = buildImageEnvelope({ prompt: 'x' })
    assert.equal(defaulted.model, DEFAULT_IMAGE_MODEL)
    assert.match(defaulted.requestId, /^image_gen\/\d+\/[0-9a-f-]{36}\/0$/)
    assert.match(defaulted.request.sessionId, /^-\d+$/)
  })
})

describe('parseSseStream', () => {
  it('frames events across chunks, multi-line data, comments and CRLF', async () => {
    const events = await collect(parseSseStream(textStream([
      'data: {"a":',
      '1}\n\ndata: {"b":2}\n\nevent: message\ndata: line1\ndata: line2\n\n',
      ': keepalive\nid: 1\nretry: 1000\ndata: x\r\n\r\n',
    ]), () => {}))
    assert.deepEqual(events.slice(0, 2), [{ data: '{"a":1}' }, { data: '{"b":2}' }])
    assert.deepEqual(events[2], { event: 'message', data: 'line1\nline2' })
    assert.deepEqual(events[3], { data: 'x' })
  })

  it('flushes a trailing event without a blank line and ignores event-only frames', async () => {
    assert.deepEqual(await collect(parseSseStream(textStream(['data: tail']))), [{ data: 'tail' }])
    assert.deepEqual(await collect(parseSseStream(textStream(['data: last\n']))), [{ data: 'last' }])
    assert.deepEqual(await collect(parseSseStream(textStream(['event: ping\n\n', 'data: z\n\n']))), [{ data: 'z' }])
    assert.deepEqual(await collect(parseSseStream('data: str\n\n')), [{ data: 'str' }])
    assert.deepEqual(await collect(parseSseStream(null)), [])
  })

  it('cancels the reader when the consumer stops early and reports activity', async () => {
    let cancelled = false
    let activity = 0
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: one\n\n'))
        controller.enqueue(new TextEncoder().encode('data: two\n\n'))
      },
      cancel() {
        cancelled = true
      },
    })
    for await (const event of parseSseStream(stream, () => { activity += 1 })) {
      assert.equal(event.data, 'one')
      break
    }
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(cancelled, true)
    assert.equal(activity >= 1, true)
  })
})

describe('GeminiChatStreamTranslator', () => {
  it('merges text, maps usage and finishes with replay state', () => {
    const translator = new GeminiChatStreamTranslator({ model: 'gemini-3.1-pro-high' })
    assert.equal(translator.replayState, undefined)
    const first = translator.push({ response: { candidates: [{ content: { parts: [{ text: 'Hel' }, { text: 'lo' }] } }] } })
    assert.deepEqual(first, [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'Hel' },
      { type: 'text-delta', index: 0, text: 'lo' },
    ])
    assert.equal(translator.completed, false)
    const second = translator.push({
      response: {
        candidates: [{ content: { parts: [{ text: '!' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 10, cachedContentTokenCount: 4, candidatesTokenCount: 5, thoughtsTokenCount: 2, totalTokenCount: 17 },
      },
    })
    assert.deepEqual(second, [{ type: 'text-delta', index: 0, text: '!' }])
    assert.equal(translator.completed, true)
    assert.equal(translator.blockCount, 1)
    assert.deepEqual(translator.usage, { inputTokens: 6, outputTokens: 7, cacheReadTokens: 4, reasoningTokens: 2, totalTokens: 17 })
    const finalChunks = translator.finish()
    assert.deepEqual(finalChunks[0], { type: 'block-end', index: 0, block: { type: 'text', text: 'Hello!' } })
    assert.deepEqual(finalChunks[1], { type: 'usage', usage: { inputTokens: 6, outputTokens: 7, cacheReadTokens: 4, reasoningTokens: 2, totalTokens: 17 } })
    const finish = finalChunks[2]
    assert.deepEqual(finish.reason, { kind: 'stop' })
    assert.deepEqual(finish.replayState, {
      response: { kind: REPLAY_KIND, version: 1, model: 'gemini-3.1-pro-high' },
      blocks: [{}],
    })
    assert.deepEqual(translator.replayState, finish.replayState)
    assert.deepEqual(translator.finish(), [])
  })

  it('separates reasoning and text blocks and records signatures per block', () => {
    const translator = new GeminiChatStreamTranslator({ model: 'gemini-3.1-pro-high' })
    const chunks = translator.push({
      candidates: [{
        content: { parts: [{ text: 'thinking', thought: true, thoughtSignature: 'sig-r' }, { text: 'out', thoughtSignature: 'sig-t' }, { text: 'more' }] },
        finishReason: 'STOP',
      }],
    })
    assert.deepEqual(chunks, [
      { type: 'block-start', index: 0, blockType: 'reasoning' },
      { type: 'reasoning-delta', index: 0, text: 'thinking' },
      { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'thinking' } },
      { type: 'block-start', index: 1, blockType: 'text' },
      { type: 'text-delta', index: 1, text: 'out' },
      { type: 'text-delta', index: 1, text: 'more' },
    ])
    const finalChunks = translator.finish()
    assert.deepEqual(finalChunks[0], { type: 'block-end', index: 1, block: { type: 'text', text: 'outmore' } })
    assert.deepEqual(finalChunks[1].replayState.blocks, [{ thoughtSignature: 'sig-r' }, { thoughtSignature: 'sig-t' }])
    assert.equal(translator.blockCount, 2)
  })

  it('emits each functionCall as a tool-call block and finishes with tool-calls', () => {
    const translator = new GeminiChatStreamTranslator({ model: 'gemini-3.1-pro-high' })
    const chunks = translator.push({
      candidates: [{
        content: {
          parts: [
            { functionCall: { name: 'read_file', args: { path: 'a' } }, thoughtSignature: 'sig-call' },
            { functionCall: { id: 'fn-2', name: 'list', args: undefined } },
          ],
        },
        finishReason: 'STOP',
      }],
    })
    assert.equal(chunks.length, 6)
    assert.deepEqual(chunks[0], { type: 'block-start', index: 0, blockType: 'tool-call' })
    assert.equal(chunks[1].type, 'tool-call-delta')
    assert.equal(chunks[1].index, 0)
    assert.match(chunks[1].id, /^call_[0-9a-f-]{36}$/)
    assert.equal(chunks[1].name, 'read_file')
    assert.equal(chunks[1].argumentsDelta, '{"path":"a"}')
    assert.deepEqual(chunks[2], {
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: chunks[1].id, name: 'read_file', arguments: '{"path":"a"}' },
    })
    assert.deepEqual(chunks[3], { type: 'block-start', index: 1, blockType: 'tool-call' })
    assert.equal(chunks[4].id, 'fn-2')
    assert.equal(chunks[4].argumentsDelta, '{}')
    assert.equal(chunks[5].block.id, 'fn-2')
    assert.equal(translator.sawToolCall, true)
    assert.equal(translator.completed, true)
    const finalChunks = translator.finish()
    assert.deepEqual(finalChunks.map(chunk => chunk.type), ['finish'])
    assert.deepEqual(finalChunks[0].reason, { kind: 'tool-calls' })
    assert.deepEqual(finalChunks[0].replayState.blocks, [{ thoughtSignature: 'sig-call' }, {}])

    // Replayed without a stored signature, the tool calls get the skip sentinel.
    const envelope = buildChatEnvelope({
      model: 'gemini-3.1-pro',
      upstreamModel: 'gemini-3.1-pro-high',
      messages: [
        {
          role: 'assistant',
          source: { kind: 'model', provider: 'gemini', model: 'gemini-3.1-pro', replayState: finalChunks[0].replayState },
          content: [
            { type: 'tool-call', id: 'a', name: 'read_file', arguments: '{}' },
            { type: 'tool-call', id: 'fn-2', name: 'list', arguments: '{}' },
          ],
        },
      ],
    })
    assert.equal(envelope.request.contents[1].parts[0].thoughtSignature, 'sig-call')
    assert.equal(envelope.request.contents[1].parts[1].thoughtSignature, SKIP_THOUGHT_SIGNATURE)
  })

  it('handles MAX_TOKENS, empty reasoning signatures and repeated metadata chunks', () => {
    const translator = new GeminiChatStreamTranslator({ model: 'gemini-3.1-pro-high' })
    const chunks = translator.push({
      candidates: [{ content: { parts: [{ text: '', thought: true, thoughtSignature: 'sig-empty' }, { text: 'cut' }] }, finishReason: 'MAX_TOKENS' }],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3 },
    })
    assert.equal(chunks[0].blockType, 'reasoning')
    assert.equal(translator.push({ usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 4 }, candidates: [{ finishReason: 'MAX_TOKENS' }] }).length, 0)
    const finalChunks = translator.finish()
    assert.deepEqual(finalChunks[0], { type: 'block-end', index: 1, block: { type: 'text', text: 'cut' } })
    assert.equal(finalChunks[1].type, 'usage')
    assert.deepEqual(finalChunks[1].usage, { inputTokens: 5, outputTokens: 4 })
    assert.deepEqual(finalChunks[2].reason, { kind: 'max-tokens' })
    assert.deepEqual(finalChunks[2].replayState.blocks, [{ thoughtSignature: 'sig-empty' }, {}])
  })

  it('throws content errors for safety refusals without content and stops when content exists', () => {
    const refusal = new GeminiChatStreamTranslator({ model: 'gemini-3.1-pro-high' })
    assert.throws(
      () => refusal.push({ candidates: [{ finishReason: 'SAFETY' }] }),
      error => error instanceof UpstreamError && error.kind === 'content' && /^Gemini refused the request/.test(error.message),
    )
    const promptRefusal = new GeminiChatStreamTranslator({ model: 'gemini-3.1-pro-high' })
    assert.throws(
      () => promptRefusal.push({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }),
      error => error instanceof UpstreamError && error.kind === 'content',
    )
    const withContent = new GeminiChatStreamTranslator({ model: 'gemini-3.1-pro-high' })
    withContent.push({ candidates: [{ content: { parts: [{ text: 'partial' }] }, finishReason: 'SAFETY' }] })
    const finalChunks = withContent.finish()
    assert.deepEqual(finalChunks[0], { type: 'block-end', index: 0, block: { type: 'text', text: 'partial' } })
    assert.deepEqual(finalChunks[1].reason, { kind: 'stop' })

    const blockFinish = new GeminiChatStreamTranslator({ model: 'gemini-3.1-pro-high' })
    blockFinish.push({ candidates: [{ content: { parts: [{ text: 'x' }] }, finishReason: 'BLOCKLIST' }] })
    assert.deepEqual(blockFinish.finish().at(-1).reason, { kind: 'stop' })
  })

  it('classifies in-band error payloads without an HTTP status', () => {
    const validation = new GeminiChatStreamTranslator({ model: 'gemini-3-pro-image' })
    assert.throws(
      () => validation.push({
        error: {
          code: 403,
          status: 'PERMISSION_DENIED',
          message: 'Validation required',
          details: [{ reason: 'VALIDATION_REQUIRED', metadata: { validation_url: 'https://accounts.google.com/signin/continue?x=1' } }],
        },
      }),
      error => error instanceof UpstreamError
        && error.kind === 'validation'
        && error.validationUrl === 'https://accounts.google.com/signin/continue?x=1'
        && error.message.includes('Verify your Google account at https://accounts.google.com/signin/continue?x=1')
        && error.message.includes('gemini-3.1-flash-image'),
    )
    const quota = new GeminiChatStreamTranslator({ model: 'gemini-3.1-pro-high' })
    assert.throws(
      () => quota.push({ response: { error: { code: 429, message: 'Quota exceeded for the weekly limit' } } }),
      error => error instanceof UpstreamError && error.kind === 'quota' && error.status === 429,
    )
    const rate = new GeminiChatStreamTranslator({ model: 'gemini-3.1-pro-high' })
    assert.throws(
      () => rate.push({ error: { code: 'RESOURCE_EXHAUSTED', message: 'Too many requests, slow down' } }),
      error => error instanceof UpstreamError && error.kind === 'rate',
    )
  })

  it('ignores inlineData in chat, tolerates incomplete streams and empty output', () => {
    const inline = new GeminiChatStreamTranslator({ model: 'gemini-3.1-pro-high' })
    assert.deepEqual(inline.push({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'AAAA' } }] }, finishReason: 'STOP' }] }), [])
    assert.equal(inline.blockCount, 0)
    assert.equal(inline.completed, true)
    assert.deepEqual(inline.finish().map(chunk => chunk.type), ['finish'])
    assert.deepEqual(inline.finish().length, 0)

    const incomplete = new GeminiChatStreamTranslator({ model: 'gemini-3.1-pro-high' })
    incomplete.push({ candidates: [{ content: { parts: [{ text: 'half' }] } }] })
    assert.equal(incomplete.completed, false)
    const finalChunks = incomplete.finish()
    assert.equal(finalChunks[0].type, 'block-end')
    assert.equal(finalChunks.at(-1).type, 'finish')
    assert.equal(incomplete.completed, false)
    assert.match(incomplete.replayState.response.model, /gemini/)

    const empty = new GeminiChatStreamTranslator({ model: 'gemini-3.1-pro-high' })
    const emptyFinal = empty.finish()
    assert.equal(empty.blockCount, 0)
    assert.equal(emptyFinal.at(-1).type, 'finish')
    assert.deepEqual(emptyFinal.at(-1).replayState.blocks, [])
  })
})

describe('extractImageParts', () => {
  it('extracts non-thought images and texts, deduplicates data and detects refusals', () => {
    const payload = {
      response: {
        candidates: [{
          content: {
            parts: [
              { inlineData: { mimeType: 'image/png', data: 'AAA' } },
              { thought: true, inlineData: { mimeType: 'image/png', data: 'THOUGHT' } },
              { text: 'caption' },
              { text: 'hidden', thought: true },
              { inline_data: { mime_type: 'image/jpeg', data: 'BBB' } },
              { inlineData: { mimeType: 'image/png', data: 'AAA' } },
              { inlineData: { mimeType: 'image/png', data: '' } },
              { inlineData: {} },
              null,
            ],
          },
        }],
      },
    }
    const parts = extractImageParts(payload)
    assert.deepEqual(parts.images, [
      { mediaType: 'image/png', dataBase64: 'AAA' },
      { mediaType: 'image/jpeg', dataBase64: 'BBB' },
    ])
    assert.deepEqual(parts.texts, ['caption'])
    assert.equal(parts.blockedReason, undefined)

    assert.equal(extractImageParts({ promptFeedback: { blockReason: 'SAFETY' } }).blockedReason, 'SAFETY')
    assert.equal(extractImageParts({ candidates: [{ finishReason: 'IMAGE_SAFETY', content: { parts: [] } }] }).blockedReason, 'IMAGE_SAFETY')
    const merged = extractImageParts([
      { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'ONE' } }] } }] },
      { response: { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'ONE' } }, { text: 'two' }] } }] } },
    ])
    assert.deepEqual(merged.images, [{ mediaType: 'image/png', dataBase64: 'ONE' }])
    assert.deepEqual(merged.texts, ['two'])
    assert.deepEqual(extractImageParts(null), { images: [], texts: [] })
  })
})

describe('quota parsers', () => {
  it('normalizes summary groups, computes usedPercent from remaining and handles wrappers', () => {
    const resetWeekly = '2026-12-26T00:00:00Z'
    const parsed = parseQuotaSummary({
      description: 'Quota overview',
      groups: [
        {
          displayName: 'Gemini Models',
          description: 'Gemini',
          buckets: [
            { bucketId: 'gemini-weekly', displayName: 'Weekly limit', description: 'Weekly', window: 'weekly', remainingFraction: 0.85, resetTime: resetWeekly },
            { bucketId: 'gemini-5h', displayName: '5-hour limit', window: '5h', remainingFraction: 1.234, resetTime: '1970-01-01T00:00:00Z' },
            { bucketId: 'spent', displayName: 'Spent', window: 'weekly', resetTime: resetWeekly },
            { bucketId: 'amount-only', displayName: 'Amount', window: 'weekly', remainingAmount: '5', resetTime: resetWeekly },
            { bucketId: 'disabled', displayName: 'Off', window: '5h', remainingFraction: 0, disabled: true },
            { bucketId: 'rounding', window: 'weekly', remainingFraction: 0.3333 },
          ],
        },
        { displayName: 'Empty', buckets: [] },
      ],
    })
    assert.equal(parsed.description, 'Quota overview')
    assert.equal(parsed.groups.length, 1)
    const group = parsed.groups[0]
    assert.equal(group.name, 'Gemini Models')
    assert.equal(group.description, 'Gemini')
    const byId = Object.fromEntries(group.buckets.map(bucket => [bucket.id, bucket]))
    assert.deepEqual(byId['gemini-weekly'], {
      id: 'gemini-weekly', name: 'Weekly limit', description: 'Weekly', window: 'weekly',
      remaining: 0.85, usedPercent: 15, resetAt: Date.parse(resetWeekly), disabled: false,
    })
    assert.equal(byId['gemini-5h'].remaining, 1)
    assert.equal(byId['gemini-5h'].usedPercent, 0)
    assert.equal(byId['gemini-5h'].resetAt, null)
    assert.equal(byId.spent.remaining, 0)
    assert.equal(byId.spent.usedPercent, 100)
    assert.equal(byId.spent.resetAt, Date.parse(resetWeekly))
    assert.equal(byId['amount-only'].remaining, null)
    assert.equal(byId['amount-only'].usedPercent, null)
    assert.equal(byId.disabled.disabled, true)
    assert.equal(byId.disabled.usedPercent, 100)
    assert.equal(byId.rounding.remaining, 0.3333)
    assert.equal(byId.rounding.usedPercent, 66.67)

    const wrapped = parseQuotaSummary({ response: { groups: [{ displayName: 'G', buckets: [{ bucketId: 'b', remainingFraction: 0.5 }] }] } })
    assert.equal(wrapped.groups[0].buckets[0].usedPercent, 50)
    assert.equal(wrapped.groups[0].buckets[0].resetAt, null)
    assert.equal(parseQuotaSummary({ groups: [] }), null)
    assert.equal(parseQuotaSummary({ groups: [{ displayName: 'x', buckets: [] }] }), null)
    assert.equal(parseQuotaSummary({}), null)
    assert.equal(parseQuotaSummary(null), null)
    assert.equal(parseQuotaSummary('nope'), null)

    const numericReset = parseQuotaSummary({ groups: [{ displayName: 'G', buckets: [
      { bucketId: 'a', remainingFraction: 0.2, resetTime: 1_700_000_000_000 },
      { bucketId: 'b', remainingFraction: 0.2, resetTime: 86_400_000 },
    ] }] })
    assert.equal(numericReset.groups[0].buckets[0].resetAt, 1_700_000_000_000)
    assert.equal(numericReset.groups[0].buckets[1].resetAt, null)
  })

  it('synthesizes the per-model fallback group and deduplicates model ids', () => {
    const reset = '2026-12-26T00:00:00Z'
    const parsed = parseModelQuota({
      response: {
        buckets: [
          { modelId: 'gemini-3.1-pro', remainingFraction: 0.5, resetTime: reset, tokenType: 'gemini' },
          { modelId: 'gemini-3.1-pro', remainingFraction: 0.1 },
          { modelId: 'gemini-3-flash', remainingFraction: 0.2 },
          { modelId: 'gemini-3.1-flash-image', remainingFraction: 0.9, resetTime: 1_700_000_000_000 },
          { modelId: 'gemini-3-spent', resetTime: reset },
          { modelId: '' },
        ],
      },
    })
    assert.equal(parsed.groups.length, 1)
    const group = parsed.groups[0]
    assert.equal(group.name, 'Gemini Models')
    assert.equal(group.description, '')
    assert.deepEqual(group.buckets, [
      { id: 'gemini-3.1-pro', name: 'gemini-3.1-pro', description: '', window: 'model', remaining: 0.5, usedPercent: 50, resetAt: Date.parse(reset), disabled: false },
      { id: 'gemini-3-flash', name: 'gemini-3-flash', description: '', window: 'model', remaining: 0.2, usedPercent: 80, resetAt: null, disabled: false },
      { id: 'gemini-3.1-flash-image', name: 'gemini-3.1-flash-image', description: '', window: 'model', remaining: 0.9, usedPercent: 10, resetAt: 1_700_000_000_000, disabled: false },
      { id: 'gemini-3-spent', name: 'gemini-3-spent', description: '', window: 'model', remaining: 0, usedPercent: 100, resetAt: Date.parse(reset), disabled: false },
    ])
    assert.equal(parseModelQuota({ buckets: [] }), null)
    assert.equal(parseModelQuota({}), null)
    assert.equal(parseModelQuota(null), null)
    assert.equal(parseModelQuota({ buckets: [{ remainingFraction: 1 }] }), null)
  })
})
