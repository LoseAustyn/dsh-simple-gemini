/**
 * Pure protocol helpers for the Simple Gemini plugin.
 *
 * Everything here is deterministic and network-free: model-catalog grouping,
 * Gemini payload construction and schema sanitization, SSE framing, stream
 * translation, image-part extraction and quota normalization. The only async
 * function is `resolveRequestMessages`, which reads DSH attachment bytes
 * through an injected attachments service.
 */

import { createHash, randomUUID } from 'node:crypto'

import {
  DEFAULT_CONTEXT_WINDOW, DEFAULT_IMAGE_MODEL, DEFAULT_MAX_OUTPUT_TOKENS,
  EFFORT_DEFAULT_ORDER, EFFORT_LEVELS, FALLBACK_CHAT_MODEL_IDS, FALLBACK_IMAGE_MODEL_IDS,
  MAX_REFERENCE_IMAGES, PROVIDER_ID, REPLAY_KIND, SKIP_THOUGHT_SIGNATURE,
} from './constants.js'
import { UpstreamError, classifyUpstreamError, isSafetyFinishReason } from './errors.js'

/** Effort suffix pattern accepted by Antigravity model ids. */
const EFFORT_SPLIT_RE = /^(.+)-(minimal|low|medium|high|xhigh|max)$/

/** Image-output model classification. */
const IMAGE_MODEL_RE = /image|imagen|nano-banana/i

/** Internal/non-published model prefixes. */
const INTERNAL_MODEL_RE = /^(?:chat|tab)_/i

/** Gemini schema keywords allowed through the function-declaration sanitizer. */
const GEMINI_SCHEMA_KEYS = new Set([
  'type', 'description', 'enum', 'items', 'properties', 'required',
  'anyOf', 'oneOf', 'propertyOrdering',
])

/** Maximum recursion depth while sanitizing/inlining tool schemas. */
const MAX_SCHEMA_DEPTH = 12
/** Maximum number of `$ref` expansions per root schema. */
const MAX_REF_EXPANSIONS = 24

/** Placeholder text for an offloaded image occurrence. */
const OFFLOADED_IMAGE_PLACEHOLDER = '[image omitted to fit request limits]'

// ---------------------------------------------------------------------------
// Model ids and catalog
// ---------------------------------------------------------------------------

/**
 * Split an effort-suffixed Antigravity model id into its base and effort.
 * @param {unknown} id - upstream model id.
 * @returns {{ baseId: string, effort: string } | null} split, or null when the id carries no effort suffix.
 */
export function splitEffortModelId(id) {
  if (typeof id !== 'string' || id === '') return null
  const match = EFFORT_SPLIT_RE.exec(id)
  if (!match) return null
  return { baseId: match[1], effort: match[2] }
}

/**
 * Whether a model id produces images rather than chat tokens.
 * @param {unknown} id - model id.
 * @returns {boolean} true for image/imagen/nano-banana models.
 */
export function isImageModelId(id) {
  return typeof id === 'string' && IMAGE_MODEL_RE.test(id)
}

/**
 * Whether an upstream model id may be published at all: non-empty and not an
 * internal `chat_*`/`tab_*` helper id.
 * @param {unknown} id - model id.
 * @returns {boolean} publishable.
 */
export function isPublishableModelId(id) {
  return typeof id === 'string' && id.trim() !== '' && !INTERNAL_MODEL_RE.test(id)
}

/**
 * Human-readable name derived from a Gemini model id.
 * @param {unknown} id - model id.
 * @returns {string} display name such as `Gemini 3.1 Pro`.
 */
export function prettyModelName(id) {
  if (typeof id !== 'string' || id.trim() === '') return ''
  const tokens = id.trim().split(/[-_\s]+/).filter(Boolean)
  return tokens.map((token) => {
    if (/^[0-9.]+$/.test(token)) return token
    if (token.toLowerCase() === 'ai') return 'AI'
    return token.charAt(0).toUpperCase() + token.slice(1)
  }).join(' ')
}

/**
 * @param {unknown} value - candidate number.
 * @returns {number | undefined} finite positive number.
 */
function positiveNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return undefined
}

/**
 * Pick the first finite positive numeric value among candidate keys.
 * @param {Record<string, unknown> | undefined} source - upstream model metadata.
 * @param {string[]} keys - candidate keys in priority order.
 * @returns {number | undefined} value.
 */
function firstPositiveNumber(source, keys) {
  if (!source || typeof source !== 'object') return undefined
  for (const key of keys) {
    const value = positiveNumber(source[key])
    if (value !== undefined) return value
  }
  return undefined
}

/**
 * Normalize one `fetchAvailableModels` entry.
 * @param {string} id - model id.
 * @param {unknown} meta - upstream metadata object.
 * @returns {object | null} normalized entry, or null when not publishable for this plugin.
 */
function normalizeModelEntry(id, meta) {
  if (!isPublishableModelId(id)) return null
  if (!/^gemini-/i.test(id)) return null
  const source = meta && typeof meta === 'object' && !Array.isArray(meta) ? /** @type {Record<string, unknown>} */ (meta) : {}
  const entry = { id }
  const displayName = typeof source.displayName === 'string' ? source.displayName.trim() : ''
  if (displayName !== '') entry.displayName = displayName
  const contextWindow = firstPositiveNumber(source, ['contextWindow', 'maxTokens', 'contextLength', 'context_length', 'maxContextTokens', 'inputTokenLimit'])
  if (contextWindow !== undefined) entry.contextWindow = contextWindow
  const maxOutputTokens = firstPositiveNumber(source, ['maxOutputTokens', 'maxCompletionTokens', 'max_output_tokens', 'max_completion_tokens', 'outputTokenLimit'])
  if (maxOutputTokens !== undefined) entry.maxOutputTokens = maxOutputTokens
  if (typeof source.supportsImages === 'boolean') entry.supportsImages = source.supportsImages
  else if (source.supportsImages === true) entry.supportsImages = true
  const disabled = source.disabled === true || source.available === false
  if (disabled) {
    const reason = typeof source.tagDescription === 'string' && source.tagDescription.trim() !== ''
      ? source.tagDescription.trim()
      : typeof source.tagTitle === 'string' && source.tagTitle.trim() !== ''
        ? source.tagTitle.trim()
        : typeof source.disabledReason === 'string' && source.disabledReason.trim() !== ''
          ? source.disabledReason.trim()
          : 'Not available for this account'
    entry.disabled = true
    entry.disabledReason = reason
  }
  return entry
}

/**
 * Parse a `fetchAvailableModels` response.
 *
 * Accepts `{ models: { id: meta } }`, `{ models: [...] }` and the wrapped
 * `{ response: { models } }` shape. Only publishable `gemini-*` ids survive;
 * disabled models are kept in `entries` with flags and listed in `unavailable`
 * so `buildCatalog` can explain why they are missing.
 * @param {unknown} json - parsed response body.
 * @returns {{ entries: Array<object>, unavailable: Record<string, string> }} normalized catalog input.
 */
export function parseAvailableModels(json) {
  const root = json && typeof json === 'object' && !Array.isArray(json) ? /** @type {Record<string, unknown>} */ (json) : {}
  const payload = root.response && typeof root.response === 'object' && !Array.isArray(root.response)
    ? /** @type {Record<string, unknown>} */ (root.response)
    : root
  const raw = payload.models
  let pairs = []
  if (Array.isArray(raw)) {
    pairs = raw.map((item) => {
      if (typeof item === 'string') return [item, null]
      if (item && typeof item === 'object') {
        const record = /** @type {Record<string, unknown>} */ (item)
        const id = typeof record.id === 'string' ? record.id : typeof record.name === 'string' ? record.name : ''
        return [id, record]
      }
      return ['', null]
    })
  } else if (raw && typeof raw === 'object') {
    pairs = Object.entries(raw)
  }
  const entries = []
  const unavailable = {}
  for (const [rawId, meta] of pairs) {
    const id = typeof rawId === 'string' ? rawId.trim() : ''
    if (id === '') continue
    const entry = normalizeModelEntry(id, meta)
    if (entry === null) continue
    entries.push(entry)
    if (entry.disabled === true) unavailable[id] = entry.disabledReason ?? 'Not available for this account'
  }
  return { entries, unavailable }
}

/**
 * Built-in catalog entries used before a live catalog fetch succeeds.
 * @returns {Array<{ id: string, displayName: string }>} fallback entries.
 */
export function fallbackEntries() {
  return [...FALLBACK_CHAT_MODEL_IDS, ...FALLBACK_IMAGE_MODEL_IDS].map(id => ({
    id,
    displayName: prettyModelName(id),
  }))
}

/**
 * @param {unknown} value - candidate numeric cap.
 * @returns {number} positive integer cap or 0.
 */
function capValue(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
}

/**
 * @param {unknown} entry - catalog entry.
 * @returns {{ contextWindow: number, maxTokens: number }} capacity with defaults.
 */
function capacitiesOf(entry) {
  return {
    contextWindow: capValue(entry?.contextWindow) || DEFAULT_CONTEXT_WINDOW,
    maxTokens: capValue(entry?.maxOutputTokens) || DEFAULT_MAX_OUTPUT_TOKENS,
  }
}

/**
 * Group a flat entry list into DSH catalog entries.
 *
 * Multi-variant families (`<base>-<effort>` with >=2 advertised efforts and no
 * advertised `<base>`) collapse into one entry carrying `efforts`, `variants`
 * and `defaultEffort`; single ids stay exact. Image models are listed
 * separately. The fallback catalog is used when no usable entries remain.
 * @param {unknown[]} entries - normalized entries (from `parseAvailableModels` or `fallbackEntries`).
 * @returns {{ chat: Array<object>, image: Array<object>, unavailable: Record<string, string> }} catalog.
 */
export function buildCatalog(entries) {
  const list = Array.isArray(entries) ? entries : []
  const unavailable = {}
  const usable = []
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue
    const record = /** @type {Record<string, unknown>} */ (entry)
    const id = typeof record.id === 'string' ? record.id.trim() : ''
    if (id === '') continue
    if (!isPublishableModelId(id) || !/^gemini-/i.test(id)) continue
    if (record.disabled === true) {
      unavailable[id] = typeof record.disabledReason === 'string' && record.disabledReason !== ''
        ? record.disabledReason
        : 'Not available for this account'
      continue
    }
    usable.push(record)
  }

  const buildFrom = (sourceList) => {
    const images = []
    const seenImages = new Set()
    const chatEntries = []
    for (const entry of sourceList) {
      const id = String(entry.id)
      if (isImageModelId(id)) {
        if (seenImages.has(id)) continue
        seenImages.add(id)
        images.push({
          id,
          name: typeof entry.displayName === 'string' && entry.displayName !== '' ? entry.displayName : prettyModelName(id),
        })
      } else {
        chatEntries.push(entry)
      }
    }

    const exactIds = new Set(chatEntries.map(entry => entry.id))
    /** @type {Map<string, { efforts: Map<string, object>, firstIndex: number }>} */
    const families = new Map()
    chatEntries.forEach((entry, index) => {
      const split = splitEffortModelId(entry.id)
      if (split === null || exactIds.has(split.baseId)) return
      let family = families.get(split.baseId)
      if (family === undefined) {
        family = { efforts: new Map(), firstIndex: index }
        families.set(split.baseId, family)
      }
      if (!family.efforts.has(split.effort)) family.efforts.set(split.effort, { entry, index })
    })

    const collapsedIds = new Set()
    const combined = []
    for (const [baseId, family] of families.entries()) {
      if (family.efforts.size < 2) continue
      const efforts = EFFORT_LEVELS.filter(level => family.efforts.has(level))
      const variants = {}
      let contextWindow = 0
      let maxTokens = 0
      for (const level of efforts) {
        const item = family.efforts.get(level)
        collapsedIds.add(item.entry.id)
        variants[level] = item.entry.id
        const caps = capacitiesOf(item.entry)
        contextWindow = Math.max(contextWindow, caps.contextWindow)
        maxTokens = Math.max(maxTokens, caps.maxTokens)
      }
      const defaultEffort = EFFORT_DEFAULT_ORDER.find(level => efforts.includes(level)) ?? efforts[0]
      combined.push({
        index: family.firstIndex,
        entry: {
          id: baseId,
          name: prettyModelName(baseId),
          inputModalities: ['text', 'image'],
          contextWindow: contextWindow || DEFAULT_CONTEXT_WINDOW,
          maxTokens: maxTokens || DEFAULT_MAX_OUTPUT_TOKENS,
          efforts,
          variants,
          defaultEffort,
        },
      })
    }

    chatEntries.forEach((entry, index) => {
      if (collapsedIds.has(entry.id)) return
      const caps = capacitiesOf(entry)
      combined.push({
        index,
        entry: {
          id: entry.id,
          name: typeof entry.displayName === 'string' && entry.displayName !== '' ? entry.displayName : prettyModelName(entry.id),
          inputModalities: ['text', 'image'],
          contextWindow: caps.contextWindow,
          maxTokens: caps.maxTokens,
        },
      })
    })
    combined.sort((a, b) => a.index - b.index)
    return { chat: combined.map(item => item.entry), image: images }
  }

  let result = buildFrom(usable)
  if (result.chat.length === 0 && result.image.length === 0) {
    const fallbackUsable = fallbackEntries().filter(entry => entry.disabled !== true)
    result = buildFrom(fallbackUsable)
  }
  return { chat: result.chat, image: result.image, unavailable }
}

/**
 * Preferred default image model for a catalog: the known flash image default
 * when offered, otherwise the first listed image model.
 * @param {{ image?: Array<{ id: string }> } | undefined} catalog - built catalog.
 * @returns {string | undefined} image model id.
 */
export function defaultImageModel(catalog) {
  const images = Array.isArray(catalog?.image) ? catalog.image.filter(item => item && typeof item.id === 'string') : []
  if (images.length === 0) return undefined
  if (images.some(item => item.id === DEFAULT_IMAGE_MODEL)) return DEFAULT_IMAGE_MODEL
  return images[0].id
}

/**
 * Resolve the concrete upstream model id for a DSH model id and reasoning effort.
 *
 * Known exact ids win unchanged. A grouped catalog entry maps the requested
 * effort through `variants` (unknown/missing effort → default). Unknown ids
 * with a known effort suffix are tried as `<base>-<effort>`.
 * @param {unknown} model - DSH model id.
 * @param {unknown} effort - requested reasoning effort.
 * @param {{ chat?: Array<object>, image?: Array<object> } | object | undefined} catalogOrEntry - catalog or one entry.
 * @returns {string} upstream wire model id.
 */
export function resolveUpstreamModelId(model, effort, catalogOrEntry) {
  if (typeof model !== 'string' || model === '') return typeof model === 'string' ? model : ''
  const normalizedEffort = typeof effort === 'string' ? effort.trim().toLowerCase() : ''

  let entry
  if (Array.isArray(catalogOrEntry)) {
    entry = catalogOrEntry.find(item => item && item.id === model)
  } else if (catalogOrEntry && typeof catalogOrEntry === 'object') {
    const record = /** @type {Record<string, unknown>} */ (catalogOrEntry)
    if (Array.isArray(record.chat)) {
      entry = record.chat.find(item => item && item.id === model)
      if (entry === undefined && Array.isArray(record.image) && record.image.some(item => item && item.id === model)) return model
    } else if (record.id === model || (record.variants && typeof record.variants === 'object')) {
      entry = record
    }
  }

  const variants = entry && typeof entry === 'object' && entry.variants && typeof entry.variants === 'object'
    ? /** @type {Record<string, string>} */ (entry.variants)
    : undefined
  if (variants !== undefined) {
    if (normalizedEffort !== '' && typeof variants[normalizedEffort] === 'string' && variants[normalizedEffort] !== '') {
      return variants[normalizedEffort]
    }
    const defaultEffort = typeof entry.defaultEffort === 'string' ? entry.defaultEffort : ''
    if (defaultEffort !== '' && typeof variants[defaultEffort] === 'string' && variants[defaultEffort] !== '') {
      return variants[defaultEffort]
    }
    for (const level of EFFORT_DEFAULT_ORDER) {
      if (typeof variants[level] === 'string' && variants[level] !== '') return variants[level]
    }
    for (const level of EFFORT_LEVELS) {
      if (typeof variants[level] === 'string' && variants[level] !== '') return variants[level]
    }
    return model
  }

  if (entry !== undefined) return model
  if (normalizedEffort !== '' && EFFORT_LEVELS.includes(normalizedEffort)) {
    const split = splitEffortModelId(model)
    return `${split ? split.baseId : model}-${normalizedEffort}`
  }
  return model
}

// ---------------------------------------------------------------------------
// Session id derivation
// ---------------------------------------------------------------------------

/**
 * @param {string} seed - hash input.
 * @returns {string} deterministic negative decimal id derived from SHA-256.
 */
function decimalSessionHash(seed) {
  const hex = createHash('sha256').update(seed).digest('hex')
  const value = BigInt(`0x${hex.slice(0, 16)}`) % 9_000_000_000_000_000_000n
  return `-${value.toString()}`
}

/**
 * @returns {string} random decimal session id used only when no stable seed exists.
 */
function randomSessionId() {
  const value = BigInt(`0x${createHash('sha256').update(randomUUID()).digest('hex').slice(0, 16)}`) % 9_000_000_000_000_000_000n
  return `-${value.toString()}`
}

/**
 * Derive a stable numeric session id for cache affinity.
 *
 * Uses `sessionId` when provided; otherwise hashes the first user text plus the
 * account identity; falls back to a random numeric id when neither exists.
 * @param {{ sessionId?: unknown, account?: unknown, messages?: unknown[] }} input - stable seeds.
 * @returns {string} decimal session id string.
 */
export function deriveSessionId({ sessionId, account, messages } = {}) {
  if ((typeof sessionId === 'string' && sessionId.trim() !== '') || typeof sessionId === 'number') {
    return decimalSessionHash(`session:${String(sessionId)}`)
  }
  const list = Array.isArray(messages) ? messages : []
  let firstText = ''
  let firstImage = ''
  for (const message of list) {
    if (!message || typeof message !== 'object' || message.role !== 'user') continue
    const content = Array.isArray(message.content) ? message.content : []
    const texts = []
    let imageId = ''
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text' && typeof block.text === 'string' && block.text !== '') texts.push(block.text)
      if (block.type === 'image' && imageId === '') {
        imageId = block.attachmentId ?? block.attachment?.attachmentId ?? ''
      }
    }
    if (texts.length > 0) {
      firstText = texts.join('\n')
      break
    }
    if (imageId !== '' && firstImage === '') firstImage = String(imageId)
    if (firstImage !== '') break
  }
  const firstUserText = firstText !== '' ? firstText : firstImage
  if (firstUserText === '') return randomSessionId()
  let accountKey = ''
  if (typeof account === 'string') accountKey = account
  else if (account && typeof account === 'object') {
    const record = /** @type {Record<string, unknown>} */ (account)
    accountKey = [record.email, record.project, record.id, record.name].filter(value => typeof value === 'string' && value !== '').join('|')
  }
  return decimalSessionHash(`conversation:${firstUserText}\u0000${accountKey}`)
}

// ---------------------------------------------------------------------------
// Tool schema sanitization
// ---------------------------------------------------------------------------

/**
 * Resolve one JSON-pointer local `$ref` (`#/$defs/X`, `#/definitions/X`, ...).
 * @param {unknown} root - root schema document.
 * @param {string} ref - reference string.
 * @returns {unknown} resolved value, or undefined.
 */
function resolveLocalRef(root, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return undefined
  const parts = ref.slice(2).split('/').map(part => part.replace(/~1/g, '/').replace(/~0/g, '~'))
  let current = root
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object') return undefined
    if (Array.isArray(current)) {
      const index = Number(part)
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined
      current = current[index]
    } else {
      if (!Object.hasOwn(current, part)) return undefined
      current = /** @type {Record<string, unknown>} */ (current)[part]
    }
  }
  return current
}

/**
 * @param {unknown} value - enum/const value.
 * @returns {string} stringified proto enum value.
 */
function schemaEnumValue(value) {
  if (typeof value === 'string') return value
  try {
    const encoded = JSON.stringify(value)
    return encoded === undefined ? String(value) : encoded
  } catch {
    return String(value)
  }
}

/**
 * Sanitize a JSON Schema for Gemini's function-declaration proto.
 *
 * Keeps only the keys the proto understands, inlines bounded local `$ref`s,
 * rewrites `const` to a single-value `enum`, drops unsupported keywords
 * (`$schema`, `additionalProperties`, `title`, `format`, `default`, numeric
 * bounds, `allOf`, `not`, ...), and guarantees an object shape at the root.
 * @param {unknown} schema - JSON Schema candidate.
 * @returns {Record<string, unknown>} sanitized schema.
 */
export function sanitizeToolSchema(schema) {
  if (schema === null || schema === undefined) return { type: 'object', properties: {} }
  const refState = { expansions: 0, stack: [] }
  const result = sanitizeSchemaNode(schema, 0, { root: schema, refState })
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return { type: 'object', properties: {} }
  return result
}

/**
 * @param {unknown} schema - schema node.
 * @param {number} depth - recursion depth.
 * @param {{ root: unknown, refState: { expansions: number, stack: string[] } }} context - ref resolution context.
 * @returns {Record<string, unknown>} sanitized node.
 */
function sanitizeSchemaNode(schema, depth, context) {
  if (depth > MAX_SCHEMA_DEPTH) return {}
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    return depth === 0 ? { type: 'object', properties: {} } : {}
  }
  let source = /** @type {Record<string, unknown>} */ (schema)

  if (typeof source.$ref === 'string') {
    const ref = source.$ref
    const target = context.refState.expansions < MAX_REF_EXPANSIONS && !context.refState.stack.includes(ref)
      ? resolveLocalRef(context.root, ref)
      : undefined
    if (target && typeof target === 'object' && !Array.isArray(target)) {
      context.refState.expansions += 1
      context.refState.stack.push(ref)
      try {
        const { $ref: _ref, $defs: _defs, definitions: _definitions, ...siblings } = source
        const merged = { .../** @type {Record<string, unknown>} */ (target), ...siblings }
        return sanitizeSchemaNode(merged, depth, context)
      } finally {
        context.refState.stack.pop()
      }
    }
    const { $ref: _ref, ...siblings } = source
    source = siblings
  }

  const out = {}
  const rawType = Array.isArray(source.type)
    ? source.type.find(value => typeof value === 'string' && value !== 'null') ?? source.type.find(value => typeof value === 'string')
    : source.type
  if (typeof rawType === 'string' && rawType !== '') out.type = rawType

  for (const [key, value] of Object.entries(source)) {
    if (key === 'type' || !GEMINI_SCHEMA_KEYS.has(key)) continue
    if (key === 'properties') {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        const properties = {}
        for (const [name, sub] of Object.entries(value)) {
          if (sub && typeof sub === 'object' && !Array.isArray(sub)) {
            properties[name] = sanitizeSchemaNode(sub, depth + 1, context)
          } else {
            properties[name] = {}
          }
        }
        out.properties = properties
      }
    } else if (key === 'items') {
      if (Array.isArray(value)) {
        const first = value.find(item => item && typeof item === 'object' && !Array.isArray(item))
        out.items = first ? sanitizeSchemaNode(first, depth + 1, context) : {}
      } else if (value && typeof value === 'object') {
        out.items = sanitizeSchemaNode(value, depth + 1, context)
      } else {
        out.items = {}
      }
    } else if (key === 'anyOf' || key === 'oneOf') {
      if (Array.isArray(value)) {
        const branches = value
          .filter(item => item && typeof item === 'object' && !Array.isArray(item))
          .map(item => sanitizeSchemaNode(item, depth + 1, context))
          .filter(branch => branch && typeof branch === 'object' && Object.keys(branch).length > 0)
        if (branches.length > 0) out[key] = branches
      }
    } else if (key === 'required' || key === 'propertyOrdering') {
      if (Array.isArray(value)) {
        const strings = value.filter(item => typeof item === 'string' && item !== '')
        if (strings.length > 0) out[key] = strings
      }
    } else if (key === 'description') {
      if (typeof value === 'string' && value !== '') out.description = value
    } else if (key === 'enum') {
      // Gemini's proto enum is `repeated string`: keep enums where the declared
      // type can carry them, and drop non-string enums on typed scalar fields.
      if (Array.isArray(value) && (out.type === 'string' || out.type === undefined)) {
        const values = value.filter(item => item !== undefined).map(schemaEnumValue)
        if (values.length > 0) out.enum = values
      }
    }
  }

  // `const` is a single-value enum; the upstream rejects the keyword itself.
  if (source.const !== undefined && out.enum === undefined) {
    out.enum = [schemaEnumValue(source.const)]
  }

  if (out.type === undefined && out.properties !== undefined) out.type = 'object'
  if (depth === 0) {
    const hasShape = out.type !== undefined || out.properties !== undefined || out.items !== undefined
      || out.enum !== undefined || out.anyOf !== undefined || out.oneOf !== undefined
    if (!hasShape) return { ...out, type: 'object', properties: {} }
  }
  return out
}

// ---------------------------------------------------------------------------
// Message image resolution
// ---------------------------------------------------------------------------

/**
 * @param {unknown} attachment - DSH image attachment reference.
 * @returns {string} placeholder text naming the omitted attachment.
 */
function offloadedImageText(attachment) {
  const record = attachment && typeof attachment === 'object' ? /** @type {Record<string, unknown>} */ (attachment) : {}
  const id = typeof record.attachmentId === 'string' && record.attachmentId !== '' ? record.attachmentId : 'unknown'
  return `${OFFLOADED_IMAGE_PLACEHOLDER} (attachment ${id})`
}

/**
 * Resolve retained DSH image blocks into inline base64 payloads.
 *
 * Returns new messages; input objects are never mutated. Offloaded image
 * blocks become text placeholders, and tool-result content images are resolved
 * the same way as user images.
 * @param {unknown[]} messages - DSH-style messages.
 * @param {{ attachments?: { readImage?: (ref: object, signal?: AbortSignal) => Promise<{ data?: Uint8Array | ArrayBuffer | string, ref?: object }> }, signal?: AbortSignal }} [options] - attachment reader and cancellation.
 * @returns {Promise<object[]>} message copies with resolved image blocks.
 */
export async function resolveRequestMessages(messages, { attachments, signal } = {}) {
  const list = Array.isArray(messages) ? messages : []
  const reader = attachments && typeof attachments.readImage === 'function' ? attachments : undefined

  /**
   * Resolve one block, recursing into legacy `tool-result` content.
   * @param {unknown} block - candidate block.
   * @returns {Promise<unknown>} resolved copy.
   */
  const resolveBlock = async (block) => {
    if (!block || typeof block !== 'object') return block
    if (block.type === 'tool-result' && Array.isArray(block.content)) {
      const nested = []
      for (const child of block.content) nested.push(await resolveBlock(child))
      return { ...block, content: nested }
    }
    if (block.type !== 'image') return { ...block }
    const ref = block.attachment && typeof block.attachment === 'object'
      ? block.attachment
      : (typeof block.attachmentId === 'string' ? { attachmentId: block.attachmentId, mediaType: block.mediaType } : undefined)
    if (block.offloaded === true) {
      return { type: 'text', text: offloadedImageText(ref ?? block) }
    }
    if (typeof block.dataBase64 === 'string' && typeof block.mediaType === 'string' && block.mediaType !== '') {
      // Already resolved by a caller; keep the payload untouched.
      return { type: 'image', mediaType: block.mediaType, dataBase64: block.dataBase64 }
    }
    if (ref === undefined || reader === undefined) {
      throw new UpstreamError({
        kind: 'invalid',
        message: 'The DSH attachments service is unavailable, so attached images cannot be sent to Gemini. Attach the image again or remove it.',
      })
    }
    if (signal?.aborted) {
      const error = new Error('The operation was aborted')
      error.name = 'AbortError'
      throw error
    }
    let stored
    try {
      stored = await reader.readImage(ref, signal)
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error
      throw new UpstreamError({
        kind: 'invalid',
        message: 'An attached image could not be read. Attach it again and retry.',
        cause: error,
      })
    }
    const raw = stored && typeof stored === 'object' ? stored.data : undefined
    let dataBase64 = ''
    if (raw instanceof Uint8Array) dataBase64 = Buffer.from(raw).toString('base64')
    else if (raw instanceof ArrayBuffer) dataBase64 = Buffer.from(new Uint8Array(raw)).toString('base64')
    else if (typeof raw === 'string') dataBase64 = raw
    const mediaType = (stored?.ref && typeof stored.ref.mediaType === 'string' && stored.ref.mediaType !== '' ? stored.ref.mediaType : undefined)
      ?? (typeof ref.mediaType === 'string' && ref.mediaType !== '' ? ref.mediaType : undefined)
      ?? (typeof block.mediaType === 'string' && block.mediaType !== '' ? block.mediaType : undefined)
      ?? 'image/png'
    if (dataBase64 === '') {
      throw new UpstreamError({
        kind: 'invalid',
        message: 'An attached image could not be read. Attach it again and retry.',
      })
    }
    return { type: 'image', mediaType, dataBase64 }
  }

  const out = []
  for (const message of list) {
    if (!message || typeof message !== 'object') {
      out.push(message)
      continue
    }
    const content = Array.isArray(message.content) ? message.content : undefined
    if (content === undefined) {
      out.push({ ...message })
      continue
    }
    const nextContent = []
    for (const block of content) nextContent.push(await resolveBlock(block))
    out.push({ ...message, content: nextContent })
  }
  return out
}


// ---------------------------------------------------------------------------
// Gemini payload construction
// ---------------------------------------------------------------------------

/**
 * Stable text handle for one DSH file block (files never reach Gemini natively).
 * @param {Record<string, unknown>} block - DSH file block.
 * @returns {string} model-facing handle text.
 */
function fileHandleText(block) {
  const ref = block.attachment && typeof block.attachment === 'object' ? /** @type {Record<string, unknown>} */ (block.attachment) : {}
  const name = typeof ref.name === 'string' && ref.name !== '' ? ref.name : 'file'
  const id = typeof ref.attachmentId === 'string' && ref.attachmentId !== '' ? ref.attachmentId : 'unknown'
  const bytes = Number.isFinite(ref.bytes) ? `, ${ref.bytes} bytes` : ''
  return `[file ${name} (attachment ${id}${bytes}); file contents are not attached. Ask the user to read it with a file tool if needed.]`
}

/**
 * Convert a DSH image block into a Gemini inlineData part when resolved.
 * @param {Record<string, unknown>} block - image block.
 * @returns {{ inlineData?: { mimeType: string, data: string }, text?: string }} Gemini part or placeholder.
 */
function imageBlockPart(block) {
  const mediaType = typeof block.mediaType === 'string' && block.mediaType !== ''
    ? block.mediaType
    : typeof block.mimeType === 'string' && block.mimeType !== ''
      ? block.mimeType
      : undefined
  const data = typeof block.dataBase64 === 'string'
    ? block.dataBase64
    : typeof block.data === 'string' ? block.data : undefined
  if (mediaType !== undefined && typeof data === 'string' && data !== '') {
    return { inlineData: { mimeType: mediaType, data } }
  }
  return { text: offloadedImageText(block.attachment ?? block) }
}

/**
 * @param {unknown} value - candidate tool-call arguments.
 * @returns {Record<string, unknown>} parsed JSON object, or `{}`.
 */
function parseToolArguments(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return /** @type {Record<string, unknown>} */ (value)
  if (typeof value === 'string' && value.trim() !== '') {
    try {
      const parsed = JSON.parse(value)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {
      // Malformed tool-call arguments fall back to an empty object.
    }
  }
  return {}
}

/**
 * @param {unknown} text - candidate text.
 * @returns {string} text when non-empty, else empty string.
 */
function textOrEmpty(text) {
  return typeof text === 'string' ? text : ''
}

/**
 * @param {unknown} value - candidate non-empty string.
 * @returns {string | undefined} trimmed non-empty string.
 */
function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/**
 * Extract a legacy `tool-result` block into functionResponse facts.
 * @param {Record<string, unknown>} block - legacy block.
 * @param {Map<string, string>} toolNameByCallId - known tool names.
 * @returns {{ callId?: string, name: string, isError: boolean, text: string, images: object[] }} facts.
 */
function readLegacyToolResult(block, toolNameByCallId) {
  const callId = nonEmptyString(block.toolCallId) ?? nonEmptyString(block.callId) ?? nonEmptyString(block.id)
  const name = nonEmptyString(block.name) ?? (callId !== undefined ? toolNameByCallId.get(callId) : undefined) ?? 'tool'
  const isError = block.isError === true
  const texts = []
  const images = []
  const content = block.content
  if (typeof content === 'string') {
    if (content !== '') texts.push(content)
  } else if (Array.isArray(content)) {
    for (const item of content) {
      if (!item || typeof item !== 'object') continue
      if (item.type === 'text' && typeof item.text === 'string' && item.text !== '') texts.push(item.text)
      else if (item.type === 'image') {
        const part = imageBlockPart(item)
        if (part.inlineData) images.push({ inlineData: part.inlineData })
      } else if (item.type === 'file') texts.push(fileHandleText(item))
    }
  } else if (typeof block.text === 'string' && block.text !== '') {
    texts.push(block.text)
  } else if (typeof block.result === 'string' && block.result !== '') {
    texts.push(block.result)
  } else if (typeof block.output === 'string' && block.output !== '') {
    texts.push(block.output)
  }
  return { callId, name, isError, text: texts.join('\n'), images }
}

/**
 * Build the Gemini request envelope for one chat turn.
 *
 * `model` is the DSH model id matched against `source.model` for thought
 * signature replay; `upstreamModel` (default `model`) is written to the wire.
 * System/developer text joins into `systemInstruction`; assistant blocks replay
 * per-block `thoughtSignature`s from DSH replay state; consecutive tool results
 * merge into one user content with their images appended last.
 * @param {{
 *   model: string, upstreamModel?: string, provider?: string, project?: string,
 *   messages?: unknown[], tools?: unknown[], system?: string, temperature?: number,
 *   maxTokens?: number, stop?: string[], sessionId?: string,
 * }} input - request facts.
 * @returns {object} Antigravity chat envelope.
 */
export function buildChatEnvelope({
  model,
  upstreamModel,
  provider = PROVIDER_ID,
  project,
  messages,
  tools,
  system,
  temperature,
  maxTokens,
  stop,
  sessionId,
} = {}) {
  const sourceModel = typeof model === 'string' ? model : ''
  const wireModel = typeof upstreamModel === 'string' && upstreamModel !== '' ? upstreamModel : sourceModel
  const replayProvider = typeof provider === 'string' && provider !== '' ? provider : PROVIDER_ID
  const list = Array.isArray(messages) ? messages : []

  const systemTexts = []
  if (typeof system === 'string' && system.trim() !== '') systemTexts.push(system)
  const contents = []
  const toolNameByCallId = new Map()

  /** @type {{ content: { role: string, parts: object[] }, images: object[] } | null} */
  let toolGroup = null
  const flushToolGroup = () => {
    if (toolGroup === null) return
    toolGroup.content.parts.push(...toolGroup.images)
    if (toolGroup.content.parts.length > 0) contents.push(toolGroup.content)
    toolGroup = null
  }

  /** @type {string[]} */
  let pendingSystemTexts = []
  const collectSystemText = (blocks) => {
    if (!Array.isArray(blocks)) return
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue
      if (block.type !== 'text') continue
      if (typeof block.text === 'string' && block.text.trim() !== '') pendingSystemTexts.push(block.text)
    }
  }

  // First pass: collect system/developer text anywhere in the conversation so
  // it always lands in systemInstruction regardless of position.
  for (const message of list) {
    if (!message || typeof message !== 'object') continue
    if (message.role !== 'system' && message.role !== 'developer') continue
    if (message.role === 'system') collectSystemText(message.content)
    else {
      // Developer messages may carry tool-addition/removal blocks; only text joins the system prompt.
      collectSystemText(Array.isArray(message.content) ? message.content.filter(block => block?.type === 'text') : [])
    }
  }
  // Preserve conversation order for message system/developer text.
  // (The pass above already collected them in order; prepend the explicit `system` option.)
  for (const text of pendingSystemTexts) systemTexts.push(text)
  pendingSystemTexts = []

  for (const message of list) {
    if (!message || typeof message !== 'object') continue
    const role = message.role
    if (role === 'system' || role === 'developer') continue

    if (role === 'tool') {
      const content = Array.isArray(message.content) ? message.content : []
      const texts = []
      const images = []
      for (const block of content) {
        if (!block || typeof block !== 'object') continue
        if (block.type === 'text' && typeof block.text === 'string' && block.text !== '') texts.push(block.text)
        else if (block.type === 'image') {
          const part = imageBlockPart(block)
          if (part.inlineData) images.push({ inlineData: part.inlineData })
          else if (typeof part.text === 'string' && part.text !== '') texts.push(part.text)
        } else if (block.type === 'file') {
          texts.push(fileHandleText(block))
        }
      }
      const callId = nonEmptyString(message.toolCallId) ?? nonEmptyString(message.source?.callId) ?? nonEmptyString(message.callId)
      const name = (callId !== undefined ? toolNameByCallId.get(callId) : undefined) ?? 'tool'
      const isError = message.isError === true
      const text = texts.join('\n')
      const functionResponse = callId !== undefined
        ? { id: callId, name, response: isError ? { error: text !== '' ? text : 'Tool failed' } : { result: text !== '' ? text : 'Image attached' } }
        : { name, response: isError ? { error: text !== '' ? text : 'Tool failed' } : { result: text !== '' ? text : 'Image attached' } }
      if (toolGroup === null) toolGroup = { content: { role: 'user', parts: [] }, images: [] }
      toolGroup.content.parts.push({ functionResponse })
      toolGroup.images.push(...images)
      continue
    }

    flushToolGroup()

    if (role === 'assistant' || role === 'model') {
      const blocks = Array.isArray(message.content) ? message.content : []
      const source = message.source && typeof message.source === 'object' ? message.source : undefined
      const useReplay = source?.kind === 'model' && source?.provider === replayProvider && source?.model === sourceModel
      const replay = useReplay && source?.replayState && typeof source.replayState === 'object'
        ? source.replayState
        : undefined
      const replayCandidate = replay && replay.response && typeof replay.response === 'object' && replay.response.kind === REPLAY_KIND
        ? replay
        : undefined
      // A signature is bound to the model variant that produced it. When the
      // user changes reasoning effort, the wire model changes; replaying the
      // old signature can fail validation, while the documented function-call
      // sentinel lets the call proceed safely without it.
      const replayModel = typeof replayCandidate?.response?.model === 'string' ? replayCandidate.response.model : ''
      const replayMeta = replayCandidate !== undefined && (replayModel === '' || replayModel === wireModel)
        ? replayCandidate
        : undefined
      const replayBlocks = replayMeta !== undefined && Array.isArray(replayMeta.blocks) ? replayMeta.blocks : []
      const signatureAt = (index) => {
        const meta = replayBlocks[index]
        return meta && typeof meta === 'object' && typeof meta.thoughtSignature === 'string' && meta.thoughtSignature !== ''
          ? meta.thoughtSignature
          : undefined
      }
      const parts = []
      for (const [index, block] of blocks.entries()) {
        if (!block || typeof block !== 'object') continue
        const signature = signatureAt(index)
        if (block.type === 'text') {
          const text = textOrEmpty(block.text)
          if (text === '' && signature === undefined) continue
          const part = { text }
          if (signature !== undefined) part.thoughtSignature = signature
          parts.push(part)
        } else if (block.type === 'reasoning') {
          const text = textOrEmpty(block.text)
          if (text === '' && signature === undefined) continue
          const part = { text, thought: true }
          if (signature !== undefined) part.thoughtSignature = signature
          parts.push(part)
        } else if (block.type === 'tool-call') {
          const callId = nonEmptyString(block.id)
          const name = nonEmptyString(block.name) ?? 'tool'
          if (callId !== undefined) toolNameByCallId.set(callId, name)
          const args = parseToolArguments(block.arguments)
          const functionCall = { name, args }
          if (callId !== undefined) functionCall.id = callId
          parts.push({
            functionCall,
            thoughtSignature: signature ?? SKIP_THOUGHT_SIGNATURE,
          })
        } else if (block.type === 'file') {
          parts.push({ text: fileHandleText(block) })
        } else {
          // Images, legacy tool results, and tool update blocks are not replayed
          // as model content.
          continue
        }
      }
      if (parts.length > 0) contents.push({ role: 'model', parts })
      continue
    }

    if (role !== 'user') continue
    const blocks = Array.isArray(message.content) ? message.content : []
    const parts = []
    const trailingImages = []
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text') {
        const text = textOrEmpty(block.text)
        if (text !== '') parts.push({ text })
      } else if (block.type === 'image') {
        const part = imageBlockPart(block)
        if (part.inlineData) parts.push(part)
        else if (typeof part.text === 'string' && part.text !== '') parts.push({ text: part.text })
      } else if (block.type === 'file') {
        parts.push({ text: fileHandleText(block) })
      } else if (block.type === 'tool-result') {
        const facts = readLegacyToolResult(block, toolNameByCallId)
        const functionResponse = facts.callId !== undefined
          ? {
              id: facts.callId,
              name: facts.name,
              response: facts.isError
                ? { error: facts.text !== '' ? facts.text : 'Tool failed' }
                : { result: facts.text !== '' ? facts.text : 'Image attached' },
            }
          : {
              name: facts.name,
              response: facts.isError
                ? { error: facts.text !== '' ? facts.text : 'Tool failed' }
                : { result: facts.text !== '' ? facts.text : 'Image attached' },
            }
        parts.push({ functionResponse })
        trailingImages.push(...facts.images)
      }
      // tool-addition / tool-removal blocks are ignored.
    }
    parts.push(...trailingImages)
    if (parts.length > 0) contents.push({ role: 'user', parts })
  }
  flushToolGroup()

  if (contents.length > 0 && contents[0].role === 'model') {
    contents.unshift({ role: 'user', parts: [{ text: '.' }] })
  }

  const request = { contents }
  if (systemTexts.length > 0) {
    request.systemInstruction = { role: 'user', parts: [{ text: systemTexts.join('\n\n') }] }
  }

  const generationConfig = {}
  if (typeof temperature === 'number' && Number.isFinite(temperature)) generationConfig.temperature = temperature
  const isGemini3Or4 = /^gemini-(3|4)/i.test(wireModel)
  if (typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 0 && !isGemini3Or4) {
    generationConfig.maxOutputTokens = Math.round(maxTokens)
  }
  const stopSequences = Array.isArray(stop)
    ? stop.map(value => (typeof value === 'string' ? value : String(value))).filter(value => value !== '')
    : typeof stop === 'string' && stop !== '' ? [stop] : []
  if (stopSequences.length > 0) generationConfig.stopSequences = stopSequences
  if (Object.keys(generationConfig).length > 0) request.generationConfig = generationConfig

  if (Array.isArray(tools) && tools.length > 0) {
    const declarations = []
    for (const tool of tools) {
      if (!tool || typeof tool !== 'object') continue
      const fn = tool.function && typeof tool.function === 'object' ? tool.function : tool
      const name = nonEmptyString(fn.name)
      if (name === undefined) continue
      const description = typeof fn.description === 'string' ? fn.description : ''
      const parameters = fn.parameters && typeof fn.parameters === 'object' && !Array.isArray(fn.parameters)
        ? fn.parameters
        : {}
      const sanitized = sanitizeToolSchema(parameters)
      if (sanitized.type === undefined) sanitized.type = 'object'
      if (sanitized.properties === undefined && sanitized.type === 'object') sanitized.properties = {}
      declarations.push({ name, description, parameters: sanitized })
    }
    if (declarations.length > 0) request.tools = [{ functionDeclarations: declarations }]
  }

  const resolvedSessionId = typeof sessionId === 'string' && sessionId !== ''
    ? sessionId
    : deriveSessionId({ messages: list })
  request.sessionId = resolvedSessionId

  const envelope = {
    model: wireModel,
    ...(typeof project === 'string' && project !== '' ? { project } : {}),
    requestType: 'agent',
    requestId: `agent-${randomUUID()}`,
    userAgent: 'antigravity',
    request,
  }
  return envelope
}

/**
 * Build the Antigravity image-generation envelope.
 * @param {{
 *   model?: string, project?: string, prompt?: string, referenceImages?: unknown[],
 *   aspectRatio?: string, imageSize?: string, sessionId?: string,
 *   now?: number | (() => number), requestId?: string,
 * }} input - image request facts.
 * @returns {object} image-generation envelope.
 */
export function buildImageEnvelope({
  model,
  project,
  prompt,
  referenceImages,
  aspectRatio,
  imageSize,
  sessionId,
  now,
  requestId,
} = {}) {
  const wireModel = nonEmptyString(model) ?? DEFAULT_IMAGE_MODEL
  const timestamp = typeof now === 'function' ? now() : typeof now === 'number' && Number.isFinite(now) ? now : Date.now()
  const resolvedRequestId = nonEmptyString(requestId) ?? `image_gen/${timestamp}/${randomUUID()}/0`
  const parts = [{ text: typeof prompt === 'string' ? prompt : '' }]
  if (Array.isArray(referenceImages)) {
    for (const image of referenceImages.slice(0, MAX_REFERENCE_IMAGES)) {
      if (!image || typeof image !== 'object') continue
      const mediaType = nonEmptyString(image.mediaType) ?? nonEmptyString(image.mimeType) ?? nonEmptyString(image.mime_type)
      const data = typeof image.dataBase64 === 'string' ? image.dataBase64
        : typeof image.data === 'string' ? image.data : undefined
      if (mediaType === undefined || data === undefined || data === '') continue
      parts.push({ inlineData: { mimeType: mediaType, data } })
    }
  }
  const generationConfig = { responseModalities: ['TEXT', 'IMAGE'] }
  const ratio = nonEmptyString(aspectRatio)
  const size = nonEmptyString(imageSize)
  if (ratio !== undefined || size !== undefined) {
    generationConfig.imageConfig = {
      ...(ratio !== undefined ? { aspectRatio: ratio } : {}),
      ...(size !== undefined ? { imageSize: size } : {}),
    }
  }
  const resolvedSessionId = nonEmptyString(sessionId) ?? deriveSessionId({
    messages: [{ role: 'user', content: [{ type: 'text', text: typeof prompt === 'string' ? prompt : '' }] }],
  })
  const envelope = {
    model: wireModel,
    ...(typeof project === 'string' && project !== '' ? { project } : {}),
    requestType: 'image_gen',
    requestId: resolvedRequestId,
    userAgent: 'antigravity',
    request: {
      contents: [{ role: 'user', parts }],
      generationConfig,
      sessionId: resolvedSessionId,
    },
  }
  return envelope
}

// ---------------------------------------------------------------------------
// SSE parsing
// ---------------------------------------------------------------------------

/**
 * Parse an SSE byte/text stream into `{ event, data }` records.
 *
 * Handles CRLF/LF lines, multi-line `data:` joining, comments, non-data
 * fields, and a final event without a trailing blank line. Cancelling the
 * generator cancels the underlying reader.
 * @param {ReadableStream<Uint8Array> | AsyncIterable<Uint8Array | string> | string | null | undefined} stream - SSE body.
 * @param {() => void} [onActivity] - called for every received chunk (inactivity tracking).
 * @returns {AsyncGenerator<{ event?: string, data: string }>} parsed events.
 */
export async function* parseSseStream(stream, onActivity) {
  const notify = () => {
    if (typeof onActivity === 'function') {
      try {
        onActivity()
      } catch {
        // Activity hooks must never break stream consumption.
      }
    }
  }
  if (stream === null || stream === undefined) return

  const source = stream && typeof stream === 'object' && typeof stream.getReader !== 'function' && stream.body && typeof stream.body.getReader === 'function'
    ? stream.body
    : stream

  let reader
  let iterator
  if (source && typeof source.getReader === 'function') {
    reader = source.getReader()
  } else if (source && typeof source[Symbol.asyncIterator] === 'function') {
    iterator = source[Symbol.asyncIterator]()
  } else if (typeof source === 'string') {
    iterator = (async function* () {
      yield source
    })()
  } else {
    return
  }

  const decoder = new TextDecoder()
  let buffer = ''
  let eventName
  let dataLines = []
  let finished = false
  let cancelled = false

  const dispatch = (out) => {
    if (dataLines.length === 0) {
      eventName = undefined
      return
    }
    const data = dataLines.join('\n')
    const event = eventName
    dataLines = []
    eventName = undefined
    if (data !== '') out.push(event === undefined ? { data } : { event, data })
  }

  const processLine = (rawLine, out) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === '') {
      dispatch(out)
      return
    }
    if (line.startsWith(':')) return
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') {
      eventName = value
      return
    }
    if (field !== 'data') return
    dataLines.push(value)
  }

  const processBuffer = (flush, out) => {
    let index = 0
    for (;;) {
      const newline = buffer.indexOf('\n', index)
      if (newline === -1) break
      const line = buffer.slice(index, newline)
      index = newline + 1
      processLine(line, out)
    }
    if (index > 0) buffer = buffer.slice(index)
    if (flush && buffer !== '') {
      processLine(buffer, out)
      buffer = ''
    }
  }

  try {
    for (;;) {
      let chunk
      if (reader !== undefined) {
        const result = await reader.read()
        if (result.done) {
          finished = true
          break
        }
        chunk = result.value
      } else {
        const result = await iterator.next()
        if (result.done) {
          finished = true
          break
        }
        chunk = result.value
      }
      notify()
      if (typeof chunk === 'string') buffer += chunk
      else if (chunk instanceof Uint8Array) buffer += decoder.decode(chunk, { stream: true })
      else if (chunk instanceof ArrayBuffer) buffer += decoder.decode(new Uint8Array(chunk), { stream: true })
      else if (chunk !== undefined && chunk !== null) buffer += decoder.decode(chunk, { stream: true })
      const out = []
      processBuffer(false, out)
      for (const item of out) yield item
    }
    if (reader !== undefined) buffer += decoder.decode()
    const out = []
    processBuffer(true, out)
    if (dataLines.length > 0 || eventName !== undefined) dispatch(out)
    for (const item of out) yield item
  } catch (error) {
    if (cancelled) return
    throw error
  } finally {
    if (reader !== undefined) {
      try {
        if (!finished) {
          cancelled = true
          await reader.cancel()
        }
      } catch {
        // Cancelling an already-errored stream is best-effort.
      }
      try {
        reader.releaseLock()
      } catch {
        // Ignore lock-release errors on unusual stream implementations.
      }
    } else if (iterator !== undefined && !finished && typeof iterator.return === 'function') {
      try {
        await iterator.return()
      } catch {
        // Best-effort iterator cleanup.
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Stream translation
// ---------------------------------------------------------------------------

/**
 * Map Gemini `usageMetadata` into DSH `TokenUsage`.
 * @param {unknown} metadata - upstream usage metadata.
 * @returns {{ inputTokens: number, outputTokens: number, cacheReadTokens?: number, reasoningTokens?: number, totalTokens?: number } | undefined} usage.
 */
function mapUsageMetadata(metadata) {
  if (!metadata || typeof metadata !== 'object') return undefined
  const record = /** @type {Record<string, unknown>} */ (metadata)
  const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
  const prompt = finite(record.promptTokenCount)
  const cached = finite(record.cachedContentTokenCount)
  const candidates = finite(record.candidatesTokenCount)
  const thoughts = finite(record.thoughtsTokenCount)
  const total = finite(record.totalTokenCount)
  if (prompt === undefined && cached === undefined && candidates === undefined && thoughts === undefined && total === undefined) return undefined
  const inputTokens = Math.max(0, (prompt ?? 0) - (cached ?? 0))
  const outputTokens = (candidates ?? 0) + (thoughts ?? 0)
  const usage = { inputTokens, outputTokens }
  if (cached !== undefined) usage.cacheReadTokens = cached
  if (thoughts !== undefined) usage.reasoningTokens = thoughts
  if (total !== undefined) usage.totalTokens = total
  return usage
}

/**
 * @param {unknown} args - Gemini functionCall args.
 * @returns {string} JSON string for DSH tool-call arguments.
 */
function toolArgumentsJson(args) {
  if (args === undefined || args === null) return '{}'
  if (typeof args === 'string') {
    try {
      const parsed = JSON.parse(args)
      if (parsed === null || parsed === undefined) return '{}'
      return JSON.stringify(parsed)
    } catch {
      return '{}'
    }
  }
  try {
    return JSON.stringify(args) ?? '{}'
  } catch {
    return '{}'
  }
}

/**
 * Translate Gemini streaming GenerateContentResponse payloads into DSH
 * `StreamChunk`s and per-block thought-signature replay metadata.
 */
export class GeminiChatStreamTranslator {
  /**
   * @param {{ model?: string, replayKind?: string }} input - wire model and replay kind.
   */
  constructor({ model, replayKind } = {}) {
    this.model = typeof model === 'string' ? model : ''
    this.replayKind = typeof replayKind === 'string' && replayKind !== '' ? replayKind : REPLAY_KIND
    this._nextIndex = 0
    this._open = null
    this._replayBlocks = []
    this._completed = false
    this._sawToolCall = false
    this._usage = undefined
    this._finishReason = undefined
    this._promptBlockReason = undefined
    this._sawCandidates = false
    this._finished = false
    this._refusal = undefined
  }

  /** @returns {boolean} whether a finishReason or prompt block reason was observed. */
  get completed() {
    return this._completed
  }

  /** @returns {boolean} whether at least one functionCall part was emitted. */
  get sawToolCall() {
    return this._sawToolCall
  }

  /** @returns {number} number of blocks started (one replay entry each). */
  get blockCount() {
    return this._nextIndex
  }

  /** @returns {object | undefined} latest mapped token usage. */
  get usage() {
    return this._usage === undefined ? undefined : { ...this._usage }
  }

  /** @returns {{ response: object, blocks: object[] } | undefined} replay envelope so far. */
  get replayState() {
    if (this._nextIndex === 0 && !this._completed) return undefined
    return {
      response: { kind: this.replayKind, version: 1, model: this.model },
      blocks: this._replayBlocks.map(block => ({ ...block })),
    }
  }

  /**
   * @param {string} reason - raw safety/refusal reason.
   * @returns {UpstreamError} content failure.
   */
  _refusalError(reason) {
    const label = typeof reason === 'string' && reason !== '' ? ` (${reason})` : ''
    return new UpstreamError({
      kind: 'content',
      message: `Gemini refused the request${label}. Try rephrasing the prompt or removing content that may be flagged.`,
      ...(typeof reason === 'string' && reason !== '' ? { upstreamReason: reason } : {}),
      ...(this.model !== '' ? { model: this.model } : {}),
    })
  }

  /**
   * @returns {object[]} chunks closing the currently open text/reasoning block.
   */
  _closeOpen() {
    const open = this._open
    if (open === null) return []
    this._open = null
    return [{
      type: 'block-end',
      index: open.index,
      block: { type: open.kind, text: open.text },
    }]
  }

  /**
   * @param {string} kind - `text` or `reasoning`.
   * @param {string} text - delta text.
   * @param {string | undefined} signature - part thoughtSignature.
   * @param {object[]} chunks - output accumulator.
   */
  _emitText(kind, text, signature, chunks) {
    const deltaType = kind === 'reasoning' ? 'reasoning-delta' : 'text-delta'
    if (this._open !== null && this._open.kind === kind) {
      if (text !== '') {
        this._open.text += text
        chunks.push({ type: deltaType, index: this._open.index, text })
      }
      if (signature !== undefined && this._open.meta.thoughtSignature === undefined) {
        this._open.meta.thoughtSignature = signature
      }
      return
    }
    chunks.push(...this._closeOpen())
    const index = this._nextIndex++
    const meta = {}
    if (signature !== undefined) meta.thoughtSignature = signature
    this._replayBlocks.push(meta)
    this._open = { kind, index, text: '', meta }
    chunks.push({ type: 'block-start', index, blockType: kind })
    if (text !== '') {
      this._open.text = text
      chunks.push({ type: deltaType, index, text })
    }
  }

  /**
   * @param {Record<string, unknown>} functionCall - Gemini functionCall part.
   * @param {string | undefined} signature - part thoughtSignature.
   * @param {object[]} chunks - output accumulator.
   */
  _emitToolCall(functionCall, signature, chunks) {
    chunks.push(...this._closeOpen())
    const index = this._nextIndex++
    const id = typeof functionCall.id === 'string' && functionCall.id !== '' ? functionCall.id : `call_${randomUUID()}`
    const name = typeof functionCall.name === 'string' ? functionCall.name : ''
    const argsJson = toolArgumentsJson(functionCall.args)
    const meta = signature !== undefined ? { thoughtSignature: signature } : {}
    this._replayBlocks.push(meta)
    this._sawToolCall = true
    chunks.push({ type: 'block-start', index, blockType: 'tool-call' })
    chunks.push({
      type: 'tool-call-delta',
      index,
      id,
      ...(name !== '' ? { name } : {}),
      argumentsDelta: argsJson,
    })
    chunks.push({
      type: 'block-end',
      index,
      block: { type: 'tool-call', id, name, arguments: argsJson },
    })
  }

  /**
   * Consume one parsed SSE payload.
   * @param {unknown} payload - parsed JSON frame (`{response}`, bare response or `{error}`).
   * @returns {object[]} DSH stream chunks in order.
   */
  push(payload) {
    if (Array.isArray(payload)) {
      const chunks = []
      for (const item of payload) chunks.push(...this.push(item))
      return chunks
    }
    if (typeof payload === 'string') {
      try {
        payload = JSON.parse(payload)
      } catch {
        return []
      }
    }
    if (!payload || typeof payload !== 'object') return []

    const record = /** @type {Record<string, unknown>} */ (payload)
    const wrapped = record.response && typeof record.response === 'object' && !Array.isArray(record.response)
      ? /** @type {Record<string, unknown>} */ (record.response)
      : undefined
    const errorPresent = (record.error !== undefined && record.error !== null)
      || (wrapped !== undefined && wrapped.error !== undefined && wrapped.error !== null)
    if (errorPresent) {
      throw classifyUpstreamError({ body: payload, ...(this.model !== '' ? { model: this.model } : {}) })
    }

    const gem = wrapped ?? record
    const chunks = []

    if (gem.usageMetadata && typeof gem.usageMetadata === 'object') {
      const usage = mapUsageMetadata(gem.usageMetadata)
      if (usage !== undefined) this._usage = usage
    }

    const candidates = Array.isArray(gem.candidates) ? gem.candidates : []
    if (candidates.length > 0) this._sawCandidates = true
    const candidate = candidates.length > 0 && candidates[0] && typeof candidates[0] === 'object'
      ? /** @type {Record<string, unknown>} */ (candidates[0])
      : undefined

    if (gem.promptFeedback && typeof gem.promptFeedback === 'object') {
      const blockReason = /** @type {Record<string, unknown>} */ (gem.promptFeedback).blockReason
      if (typeof blockReason === 'string' && blockReason !== '') {
        this._promptBlockReason = blockReason
        this._completed = true
      }
    }

    const content = candidate && candidate.content && typeof candidate.content === 'object'
      ? /** @type {Record<string, unknown>} */ (candidate.content)
      : undefined
    const parts = content && Array.isArray(content.parts) ? content.parts : []
    for (const rawPart of parts) {
      if (!rawPart || typeof rawPart !== 'object') continue
      const part = /** @type {Record<string, unknown>} */ (rawPart)
      const signature = typeof part.thoughtSignature === 'string' && part.thoughtSignature !== ''
        ? part.thoughtSignature
        : undefined
      if (part.functionCall && typeof part.functionCall === 'object') {
        this._emitToolCall(/** @type {Record<string, unknown>} */ (part.functionCall), signature, chunks)
        continue
      }
      if (typeof part.text === 'string') {
        if (part.text === '' && signature === undefined) continue
        const kind = part.thought === true ? 'reasoning' : 'text'
        this._emitText(kind, part.text, signature, chunks)
        continue
      }
      // inlineData (images) and unknown parts are ignored in chat streams, but
      // a signature carried on one still belongs to the open block when present.
      if (signature !== undefined && this._open !== null && this._open.meta.thoughtSignature === undefined) {
        this._open.meta.thoughtSignature = signature
      }
    }

    const finishReason = typeof candidate?.finishReason === 'string' && candidate.finishReason !== ''
      ? candidate.finishReason
      : undefined
    if (finishReason !== undefined) {
      this._finishReason = finishReason
      this._completed = true
    }

    if (this._promptBlockReason !== undefined && !this._sawCandidates) {
      this._refusal = this._promptBlockReason
      throw this._refusalError(this._promptBlockReason)
    }
    if (finishReason !== undefined && isSafetyFinishReason(finishReason) && this._nextIndex === 0 && !this._sawToolCall) {
      this._refusal = finishReason
      throw this._refusalError(finishReason)
    }
    return chunks
  }

  /**
   * Close open blocks and emit usage plus the terminal finish chunk.
   * @returns {object[]} final DSH stream chunks.
   */
  finish() {
    if (this._finished) return []
    this._finished = true
    const chunks = this._closeOpen()

    if (this._promptBlockReason !== undefined && this._nextIndex === 0) {
      this._refusal = this._promptBlockReason
      throw this._refusalError(this._promptBlockReason)
    }
    if (this._finishReason !== undefined && isSafetyFinishReason(this._finishReason) && this._nextIndex === 0 && !this._sawToolCall) {
      this._refusal = this._finishReason
      throw this._refusalError(this._finishReason)
    }

    let reason
    if (this._sawToolCall) reason = { kind: 'tool-calls' }
    else if (this._finishReason === 'MAX_TOKENS') reason = { kind: 'max-tokens' }
    else reason = { kind: 'stop' }

    const replayState = {
      response: { kind: this.replayKind, version: 1, model: this.model },
      blocks: this._replayBlocks.map(block => ({ ...block })),
    }
    if (this._usage !== undefined) chunks.push({ type: 'usage', usage: { ...this._usage } })
    chunks.push({ type: 'finish', reason, replayState })
    return chunks
  }
}

// ---------------------------------------------------------------------------
// Image part extraction
// ---------------------------------------------------------------------------

/**
 * Extract generated images, text parts and refusal reasons from a Gemini
 * image-generation payload (wrapped or bare, single or array).
 * @param {unknown} payload - parsed response payload.
 * @returns {{ images: Array<{ mediaType: string, dataBase64: string }>, texts: string[], blockedReason?: string }} extracted parts.
 */
export function extractImageParts(payload) {
  const images = []
  const texts = []
  const seen = new Set()
  let blockedReason

  const visit = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (!value || typeof value !== 'object') return
    const record = /** @type {Record<string, unknown>} */ (value)
    const response = record.response && typeof record.response === 'object' && !Array.isArray(record.response)
      ? /** @type {Record<string, unknown>} */ (record.response)
      : record

    if (response.promptFeedback && typeof response.promptFeedback === 'object') {
      const blockReason = /** @type {Record<string, unknown>} */ (response.promptFeedback).blockReason
      if (blockedReason === undefined && typeof blockReason === 'string' && blockReason !== '') blockedReason = blockReason
    }
    const candidates = Array.isArray(response.candidates) ? response.candidates : []
    const candidate = candidates.length > 0 && candidates[0] && typeof candidates[0] === 'object'
      ? /** @type {Record<string, unknown>} */ (candidates[0])
      : undefined
    if (candidate !== undefined) {
      const finishReason = candidate.finishReason
      if (blockedReason === undefined && isSafetyFinishReason(finishReason)) blockedReason = finishReason
      const content = candidate.content && typeof candidate.content === 'object'
        ? /** @type {Record<string, unknown>} */ (candidate.content)
        : undefined
      const parts = content && Array.isArray(content.parts) ? content.parts : []
      for (const rawPart of parts) {
        if (!rawPart || typeof rawPart !== 'object') continue
        const part = /** @type {Record<string, unknown>} */ (rawPart)
        if (part.thought === true) continue
        const inline = part.inlineData && typeof part.inlineData === 'object'
          ? /** @type {Record<string, unknown>} */ (part.inlineData)
          : part.inline_data && typeof part.inline_data === 'object'
            ? /** @type {Record<string, unknown>} */ (part.inline_data)
            : undefined
        if (inline !== undefined) {
          const mediaType = typeof inline.mimeType === 'string' && inline.mimeType !== ''
            ? inline.mimeType
            : typeof inline.mime_type === 'string' && inline.mime_type !== ''
              ? inline.mime_type
              : ''
          const data = typeof inline.data === 'string' ? inline.data : ''
          if (mediaType !== '' && data !== '' && /^image\//i.test(mediaType)) {
            const key = `${mediaType}\u0000${data}`
            if (!seen.has(key)) {
              seen.add(key)
              images.push({ mediaType, dataBase64: data })
            }
          }
          continue
        }
        if (typeof part.text === 'string' && part.text !== '') texts.push(part.text)
      }
    }
  }

  visit(payload)
  const out = { images, texts }
  if (blockedReason !== undefined) out.blockedReason = blockedReason
  return out
}

// ---------------------------------------------------------------------------
// Quota normalization
// ---------------------------------------------------------------------------

/**
 * Round to two decimal places.
 * @param {number} value - number.
 * @returns {number} rounded number.
 */
function round2(value) {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

/**
 * Normalize a quota reset timestamp.
 * @param {unknown} value - ISO string, epoch number, or numeric string.
 * @returns {number | null} epoch milliseconds, or null when unknown/placeholder.
 */
function parseResetTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 86_400_000 ? value : null
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return null
    if (/^\d+$/.test(trimmed)) {
      const numeric = Number(trimmed)
      return numeric > 86_400_000 ? numeric : null
    }
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) && parsed > 86_400_000 ? parsed : null
  }
  return null
}

/**
 * Derive clamped remaining fraction and used percent from a bucket.
 * @param {Record<string, unknown>} bucket - raw bucket.
 * @param {number | null} resetAt - normalized reset time.
 * @returns {{ remaining: number | null, usedPercent: number | null }} normalized quota numbers.
 */
function quotaNumbers(bucket, resetAt) {
  let remaining = null
  if (typeof bucket.remainingFraction === 'number' && Number.isFinite(bucket.remainingFraction)) {
    remaining = Math.min(1, Math.max(0, bucket.remainingFraction))
  } else if ((bucket.remainingAmount === undefined || bucket.remainingAmount === null) && resetAt !== null) {
    // A spent bucket may omit remainingFraction and keep only resetTime.
    remaining = 0
  }
  const usedPercent = remaining === null ? null : round2((1 - remaining) * 100)
  return { remaining, usedPercent }
}

/**
 * @param {unknown} json - quota payload.
 * @returns {Record<string, unknown> | undefined} unwrapped payload.
 */
function unwrapQuotaPayload(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return undefined
  const record = /** @type {Record<string, unknown>} */ (json)
  for (const key of ['response', 'quotaSummary']) {
    const nested = record[key]
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const inner = /** @type {Record<string, unknown>} */ (nested)
      if (Array.isArray(inner.groups) || Array.isArray(inner.buckets)) return inner
    }
  }
  return record
}

/**
 * Parse a `retrieveUserQuotaSummary` response.
 *
 * `remainingFraction` is what is LEFT, so `usedPercent` is computed from it;
 * a bucket reporting only a reset time is treated as exhausted; epoch
 * placeholder reset times become null. Groups with no usable buckets are
 * dropped and an empty payload returns null so the caller can fall back to
 * per-model quota.
 * @param {unknown} json - parsed response body.
 * @returns {{ groups: Array<{ name: string, description: string, buckets: Array<object> }>, description?: string } | null} normalized quota, or null.
 */
export function parseQuotaSummary(json) {
  const payload = unwrapQuotaPayload(json)
  if (payload === undefined) return null
  const rawGroups = Array.isArray(payload.groups) ? payload.groups : null
  if (rawGroups === null || rawGroups.length === 0) return null

  const groups = []
  for (const rawGroup of rawGroups) {
    if (!rawGroup || typeof rawGroup !== 'object') continue
    const group = /** @type {Record<string, unknown>} */ (rawGroup)
    const buckets = []
    for (const rawBucket of Array.isArray(group.buckets) ? group.buckets : []) {
      if (!rawBucket || typeof rawBucket !== 'object') continue
      const bucket = /** @type {Record<string, unknown>} */ (rawBucket)
      const resetAt = parseResetTime(bucket.resetTime)
      const { remaining, usedPercent } = quotaNumbers(bucket, resetAt)
      buckets.push({
        id: typeof bucket.bucketId === 'string' ? bucket.bucketId : typeof bucket.id === 'string' ? bucket.id : '',
        name: typeof bucket.displayName === 'string' ? bucket.displayName : typeof bucket.name === 'string' ? bucket.name : '',
        description: typeof bucket.description === 'string' ? bucket.description : '',
        window: typeof bucket.window === 'string' ? bucket.window : '',
        remaining,
        usedPercent,
        resetAt,
        disabled: bucket.disabled === true,
      })
    }
    if (buckets.length === 0) continue
    groups.push({
      name: typeof group.displayName === 'string' ? group.displayName : typeof group.name === 'string' ? group.name : '',
      description: typeof group.description === 'string' ? group.description : '',
      buckets,
    })
  }
  if (groups.length === 0) return null
  const result = { groups }
  if (typeof payload.description === 'string' && payload.description !== '') result.description = payload.description
  return result
}

/**
 * Parse a `retrieveUserQuota` (per-model) fallback response into one synthetic
 * `Gemini Models` group with one bucket per model id.
 * @param {unknown} json - parsed response body.
 * @returns {{ groups: Array<{ name: string, description: string, buckets: Array<object> }> } | null} normalized quota, or null.
 */
export function parseModelQuota(json) {
  const payload = unwrapQuotaPayload(json)
  if (payload === undefined) return null
  const rawBuckets = Array.isArray(payload.buckets) ? payload.buckets : null
  if (rawBuckets === null || rawBuckets.length === 0) return null

  const buckets = []
  const seen = new Set()
  for (const rawBucket of rawBuckets) {
    if (!rawBucket || typeof rawBucket !== 'object') continue
    const bucket = /** @type {Record<string, unknown>} */ (rawBucket)
    const modelId = typeof bucket.modelId === 'string' ? bucket.modelId.trim()
      : typeof bucket.model_id === 'string' ? bucket.model_id.trim() : ''
    if (modelId === '' || seen.has(modelId)) continue
    seen.add(modelId)
    const resetAt = parseResetTime(bucket.resetTime)
    const { remaining, usedPercent } = quotaNumbers(bucket, resetAt)
    buckets.push({
      id: modelId,
      name: modelId,
      description: '',
      window: 'model',
      remaining,
      usedPercent,
      resetAt,
      disabled: false,
    })
  }
  if (buckets.length === 0) return null
  return {
    groups: [{ name: 'Gemini Models', description: '', buckets }],
  }
}
