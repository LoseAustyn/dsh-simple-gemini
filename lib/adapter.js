/**
 * Native DSH LLM adapter for the Simple Gemini subscription route.
 *
 * All upstream work lives in the core modules; this file only maps the DSH
 * request/stream vocabulary to them and normalizes failures to `LlmError`.
 */

import { LlmAdapter, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { requestImageBudgetFailure, uniqueRequestImageRefs } from '@deepseek-ai/dsh-llm/message'
import {
  PROVIDER_ID, PROVIDER_NAME, DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_OUTPUT_TOKENS,
  IMAGE_OFFLOAD_BYTE_QUANTUM, IMAGE_REQUEST_MAX_BYTES, IMAGE_REQUEST_TARGET_BYTES,
  MAX_INLINE_IMAGE_BYTES, MAX_INLINE_IMAGE_COUNT,
} from './constants.js'
import { classifyUpstreamError, toLlmFailure } from './errors.js'
import {
  buildChatEnvelope, parseSseStream, resolveRequestMessages, resolveUpstreamModelId,
  GeminiChatStreamTranslator, deriveSessionId, prettyModelName,
} from './protocol.js'

const EFFORT_LABELS = Object.freeze({
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
})

/**
 * @param {unknown} error - adapter or upstream failure.
 * @returns {LlmError} normalized DSH failure.
 */
export function toLlmError(error) {
  if (error instanceof LlmError) return error
  let failure
  if (error instanceof Error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')) {
    failure = { code: 'ABORTED', message: 'Gemini request cancelled' }
  } else {
    try {
      failure = toLlmFailure(error)
    } catch {
      failure = { code: 'UNKNOWN', message: 'Gemini request failed' }
    }
  }
  const options = { cause: error }
  if (Number.isInteger(failure?.status) && failure.status >= 100 && failure.status <= 599) options.status = failure.status
  if (typeof failure?.providerRetryAfterMs === 'number' && Number.isFinite(failure.providerRetryAfterMs) && failure.providerRetryAfterMs > 0) {
    options.providerRetryAfterMs = failure.providerRetryAfterMs
  }
  const message = typeof failure?.message === 'string' && failure.message !== '' ? failure.message : 'Gemini request failed'
  const code = typeof failure?.code === 'string' && failure.code !== '' ? failure.code : 'UNKNOWN'
  return new LlmError(message, code, options)
}

/**
 * Build the reasoning selector metadata from one grouped catalog entry.
 * @param {object | undefined} entry - catalog chat entry.
 * @returns {object | undefined} DSH reasoning metadata.
 */
function reasoningOf(entry) {
  if (!Array.isArray(entry?.efforts) || entry.efforts.length === 0) return undefined
  const effortIds = entry.efforts.map(id => ReasoningEffortId(id))
  const wanted = entry.defaultEffort !== undefined ? ReasoningEffortId(entry.defaultEffort) : undefined
  return {
    efforts: effortIds.map(id => ({ id, name: EFFORT_LABELS[id] ?? id })),
    ...(wanted !== undefined && entry.efforts.includes(entry.defaultEffort) ? { defaultEffort: wanted } : {}),
  }
}

export class GeminiAdapter extends LlmAdapter {
  /**
   * @param {{
   *   upstream: object,
   *   auth: object,
   *   usage?: { recordText: (input: object) => void },
   *   resolveAttachments?: () => object | undefined,
   * }} deps - plugin services.
   */
  constructor(deps) {
    super()
    this.upstream = deps.upstream
    this.auth = deps.auth
    this.usage = deps.usage
    this.resolveAttachments = deps.resolveAttachments
  }

  /** @param {string} provider - registered route. @returns {{ id: string, name: string }} provider metadata. */
  providerInfo(provider) {
    return { id: provider, name: PROVIDER_NAME }
  }

  /**
   * Bound each retained image's request encoding. Dimensions are preserved
   * (DSH has already normalized the stored image); oversized encodings are
   * compressed by the attachment store before inline base64 expansion.
   * @param {string} _provider - registered route.
   * @param {string} _model - exact model id.
   * @param {{ width: number, height: number, bytes: number }} image - normalized reference.
   * @returns {{ width: number, height: number, maxImageBytes: number, imageTargetBytes: number }} target.
   */
  imageRequestTarget(_provider, _model, image) {
    const maxImageBytes = Math.min(image.bytes, IMAGE_REQUEST_MAX_BYTES)
    return {
      width: image.width,
      height: image.height,
      maxImageBytes,
      imageTargetBytes: Math.min(maxImageBytes, IMAGE_REQUEST_TARGET_BYTES),
    }
  }

  /**
   * Bounded transient retries for the shared retry plugin. Auth refresh is
   * handled inside the upstream client; quota exhaustion and validation are
   * terminal and must not be retried.
   * @returns {object} resolved retry policy.
   */
  providerRetryPolicy() {
    return {
      mode: 'normal',
      maxRetries: 2,
      retryableCodes: ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT'],
      initialDelayMs: 1000,
      maxDelayMs: 8000,
      jitterRatio: 0.2,
    }
  }

  /**
   * Advertise the account catalog. Catalog failures degrade to the fallback
   * list rather than making the provider disappear from the model picker.
   * @param {string} provider - registered route.
   * @returns {Promise<object[]>} models.
   */
  async listModels(provider) {
    // A signed-out account has no usable models: returning fallback entries
    // here would let the picker select a route that can only fail with
    // MISSING_CREDENTIAL. Signing in re-announces the provider with the live
    // catalog; the Settings state keeps its fallback catalog for defaults.
    if (!this.auth.isLoggedIn()) return []
    const catalog = await this.upstream.getCatalog({})
    return (catalog.chat ?? []).map((entry) => ({
      provider,
      id: entry.id,
      name: entry.name ?? prettyModelName(entry.id),
      inputModalities: entry.inputModalities ?? ['text', 'image'],
      ...(typeof entry.description === 'string' && entry.description !== '' ? { description: entry.description } : {}),
    }))
  }

  /**
   * Resolve context, output cap and reasoning efforts for one exact route.
   * Unknown ids stay routable with conservative defaults.
   * @param {string} provider - registered route.
   * @param {string} model - DSH model id.
   * @param {AbortSignal} [_signal] - optional cancellation.
   * @returns {Promise<object>} resolved model metadata.
   */
  async resolveModel(provider, model, _signal) {
    const catalog = await this.upstream.getCatalog({})
    const entry = (catalog.chat ?? []).find(item => item.id === model)
    const reasoning = reasoningOf(entry)
    return {
      provider,
      id: model,
      name: entry?.name ?? prettyModelName(model),
      inputModalities: entry?.inputModalities ?? ['text', 'image'],
      context: { contextWindow: entry?.contextWindow ?? DEFAULT_CONTEXT_WINDOW },
      defaultMaxTokens: entry?.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
      ...(reasoning === undefined ? {} : { reasoning }),
      ...(typeof entry?.description === 'string' && entry.description !== '' ? { description: entry.description } : {}),
    }
  }

  /**
   * Stream one model call.
   * @param {object} options - DSH generate options.
   * @returns {AsyncGenerator<object>} DSH stream chunks.
   */
  async *stream(options) {
    const signal = options.signal ?? new AbortController().signal
    try {
      if (!this.auth.isLoggedIn()) {
        throw new LlmError('Sign in with Google in Settings → Gemini to use Gemini models.', 'MISSING_CREDENTIAL')
      }
      const catalog = await this.upstream.getCatalog({ signal })
      const entry = (catalog.chat ?? []).find(item => item.id === options.model)
      const upstreamModel = resolveUpstreamModelId(options.model, options.reasoningEffort, catalog)
      const session = this.auth.getSession()
      const provider = options.provider ?? PROVIDER_ID
      let attachments = this.resolveAttachments?.()
      // Prepare request-version images and report DSH's documented offload
      // failure before an oversized inline payload reaches Gemini.
      if (attachments !== undefined && typeof attachments.readImageRequest === 'function') {
        const refs = uniqueRequestImageRefs(options.messages)
        if (refs.length > 0) {
          try {
            const versions = new Map()
            for (const ref of refs) {
              if (signal.aborted) throw new LlmError('Gemini request cancelled.', 'ABORTED')
              const version = await attachments.readImageRequest(
                ref,
                this.imageRequestTarget(provider, options.model, ref),
                signal,
              )
              versions.set(ref.attachmentId, version)
            }
            const failure = requestImageBudgetFailure(options.messages, versions, {
              representation: 'base64',
              maxBytes: MAX_INLINE_IMAGE_BYTES,
              maxImages: MAX_INLINE_IMAGE_COUNT,
              byteQuantum: IMAGE_OFFLOAD_BYTE_QUANTUM,
              countQuantum: 1,
            }, 'Gemini inline request images exceed the route image budget')
            if (failure !== undefined) throw LlmError.fromFailure(failure)
            attachments = {
              readImage: async (ref, readSignal) => {
                const version = versions.get(ref.attachmentId)
                return version === undefined
                  ? this.resolveAttachments?.()?.readImage(ref, readSignal)
                  : { data: version.data, ref: version.attachment ?? ref }
              },
            }
          } catch (error) {
            if (error instanceof LlmError) throw error
            if (signal.aborted) throw error
            // A store without request-version support falls back to stored bytes.
            attachments = this.resolveAttachments?.()
          }
        }
      }
      const messages = await resolveRequestMessages(options.messages, { attachments, signal })
      const envelope = buildChatEnvelope({
        provider,
        model: options.model,
        upstreamModel,
        project: session?.project,
        messages,
        tools: options.tools,
        system: options.system,
        temperature: options.temperature,
        maxTokens: options.maxTokens,
        stop: options.stop,
        sessionId: options.sessionId === undefined
          ? undefined
          : deriveSessionId({ sessionId: options.sessionId }),
      })
      const response = await this.upstream.streamChat(envelope, { model: upstreamModel, signal })
      if (!response.body) {
        throw new LlmError('Gemini returned no response stream.', 'EMPTY_RESPONSE')
      }
      const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
      if (!contentType.includes('text/event-stream')) {
        const text = await response.text().catch(() => '')
        const payload = (() => { try { return JSON.parse(text) } catch { return undefined } })()
        if (payload && typeof payload === 'object' && (payload.error || payload.response?.error)) {
          throw classifyUpstreamError({ status: response.status, body: text, headers: response.headers, model: upstreamModel })
        }
        throw new LlmError('Gemini returned a non-streaming response.', 'MALFORMED_RESPONSE')
      }
      const translator = new GeminiChatStreamTranslator({ model: upstreamModel })
      for await (const frame of parseSseStream(response.body)) {
        const data = frame.data.trim()
        if (data === '' || data === '[DONE]') continue
        let payload
        try {
          payload = JSON.parse(data)
        } catch {
          if (frame.event === 'error') {
            throw classifyUpstreamError({ status: undefined, body: frame.data, model: upstreamModel })
          }
          throw new LlmError('Gemini returned a malformed stream event.', 'MALFORMED_RESPONSE')
        }
        for (const chunk of translator.push(payload)) yield chunk
      }
      if (!translator.completed) {
        throw new LlmError('Gemini stream ended before the response completed.', 'STREAM_CLOSED')
      }
      if (translator.blockCount === 0 && !translator.sawToolCall) {
        throw new LlmError('Gemini returned an empty response.', 'EMPTY_RESPONSE')
      }
      const finalChunks = translator.finish()
      if (this.usage !== undefined && typeof this.usage.recordText === 'function') {
        try {
          this.usage.recordText({ usage: translator.usage, model: upstreamModel })
        } catch {
          // Usage accounting is best-effort and must not fail a completed model call.
        }
      }
      for (const chunk of finalChunks) yield chunk
    } catch (error) {
      if (signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
        throw new LlmError('Gemini request cancelled.', 'ABORTED', { cause: error })
      }
      throw toLlmError(error)
    }
  }
}
