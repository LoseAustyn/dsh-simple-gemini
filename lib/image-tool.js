/**
 * `image_generate`: subscription-funded Gemini image generation and editing.
 *
 * The tool accepts optional DSH image references (for editing), saves every
 * returned image under `$DSH_HOME/plugins/gemini/images/`, commits the bytes
 * as durable attachments for inline display/model context, and reports the
 * saved paths plus reusable attachment references.
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  DEFAULT_IMAGE_MODEL, FALLBACK_IMAGE_MODEL_IDS, IMAGE_ASPECT_RATIOS, IMAGE_SIZES,
  IMAGE_REQUEST_MAX_BYTES, IMAGE_REQUEST_TARGET_BYTES, IMAGE_TOOL_NAME,
  MAX_REFERENCE_IMAGES, MAX_REFERENCE_IMAGE_TOTAL_BYTES,
} from './constants.js'
import { AuthError, UpstreamError } from './errors.js'
import { deriveSessionId } from './protocol.js'

/** Media types DSH attachments accept. */
const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
/** File extension per accepted media type. */
const MEDIA_EXTENSIONS = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

/**
 * @param {string} text - user/model prompt.
 * @param {number} [max] - maximum characters.
 * @returns {string} single-line bounded prompt.
 */
function truncate(text, max = 60) {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`
}

/**
 * @param {number} ms - wait duration.
 * @returns {string} compact human duration.
 */
function formatWait(ms) {
  const minutes = Math.ceil(ms / 60_000)
  if (minutes <= 1) return 'about a minute'
  if (minutes < 60) return `${minutes} minutes`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours} hours` : `${hours}h ${rest}m`
}

/**
 * Sniff an image media type from magic bytes.
 * @param {Buffer} data - image bytes.
 * @returns {'image/png'|'image/jpeg'|'image/webp'|'image/gif'|undefined} detected type.
 */
export function sniffImageMediaType(data) {
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png'
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.length >= 12 && data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  if (data.length >= 6 && (data.toString('latin1', 0, 6) === 'GIF87a' || data.toString('latin1', 0, 6) === 'GIF89a')) return 'image/gif'
  return undefined
}

/**
 * Normalize the upstream media type to one DSH accepts.
 * @param {unknown} value - upstream mime type.
 * @param {Buffer} data - actual bytes.
 * @returns {'image/png'|'image/jpeg'|'image/webp'|'image/gif'} final media type.
 */
function resolveMediaType(value, data) {
  const declared = typeof value === 'string' ? value.toLowerCase().trim().replace('image/jpg', 'image/jpeg') : ''
  const sniffed = sniffImageMediaType(data)
  if (sniffed !== undefined) return sniffed
  if (IMAGE_MEDIA_TYPES.includes(declared)) return declared
  return 'image/png'
}

/**
 * @param {number} index - image index.
 * @param {string} mediaType - accepted media type.
 * @returns {string} collision-safe filename.
 */
function imageFileName(index, mediaType) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return `image-${stamp}-${Math.random().toString(36).slice(2, 8)}-${index}.${MEDIA_EXTENSIONS[mediaType] ?? 'png'}`
}

/**
 * Validate one reference image value before reading it.
 * @param {unknown} value - candidate reference.
 * @param {number} index - position for messages.
 * @returns {{ attachmentId: string, mediaType: string, bytes: number, width: number, height: number, name?: string }} shape-checked reference.
 */
function checkReference(value, index) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`image_generate: referenceImages[${index}] is not a complete image reference`)
  }
  const ref = /** @type {Record<string, unknown>} */ (value)
  const { attachmentId, mediaType, bytes, width, height, name } = ref
  if (typeof attachmentId !== 'string' || attachmentId.trim() === ''
    || !IMAGE_MEDIA_TYPES.includes(mediaType)
    || !Number.isSafeInteger(bytes) || bytes <= 0
    || !Number.isSafeInteger(width) || width <= 0
    || !Number.isSafeInteger(height) || height <= 0
    || (name !== undefined && typeof name !== 'string')) {
    throw new Error(`image_generate: referenceImages[${index}] is invalid; copy a complete image reference from read_image.image or image_generate.images`)
  }
  return {
    attachmentId,
    mediaType,
    bytes,
    width,
    height,
    ...(name === undefined ? {} : { name }),
  }
}

/**
 * Read and validate ordered reference images from DSH attachments.
 * @param {unknown} input - referenceImages argument.
 * @param {object | undefined} attachments - attachment store.
 * @param {AbortSignal} signal - cancellation.
 * @returns {Promise<Array<{ mediaType: string, dataBase64: string }>>} inline images.
 */
async function resolveReferenceImages(input, attachments, signal) {
  if (input === undefined) return []
  if (!Array.isArray(input) || input.length < 1 || input.length > MAX_REFERENCE_IMAGES) {
    throw new Error(`image_generate: referenceImages must contain 1–${MAX_REFERENCE_IMAGES} complete image references; omit it only for a new image`)
  }
  if (attachments === undefined) {
    throw new Error('image_generate: editing or referencing existing images requires the DSH attachments service')
  }
  const refs = input.map((value, index) => checkReference(value, index))
  const seen = new Set()
  let declaredBytes = 0
  for (const ref of refs) {
    if (seen.has(ref.attachmentId)) throw new Error('image_generate: referenceImages contains duplicate images')
    seen.add(ref.attachmentId)
    declaredBytes += ref.bytes
  }
  const limits = attachments.imageLimits
  if (limits !== undefined) {
    if (refs.length > limits.maxImagesPerMessage) {
      throw new Error(`image_generate: referenceImages exceeds the ${limits.maxImagesPerMessage}-image limit`)
    }
    if (refs.some(ref => ref.bytes > limits.maxImageBytes) || declaredBytes > limits.maxMessageImageBytes) {
      throw new Error('image_generate: referenceImages exceed DSH image size limits')
    }
  }
  const images = []
  let totalBytes = 0
  let totalBase64 = 0
  for (const ref of refs) {
    signal.throwIfAborted()
    let stored
    const fullRef = { ...ref, attachmentId: ref.attachmentId }
    try {
      if (typeof attachments.readImageRequest === 'function') {
        const maxBytes = Math.min(ref.bytes, IMAGE_REQUEST_MAX_BYTES)
        const target = {
          width: ref.width,
          height: ref.height,
          maxImageBytes: maxBytes,
          imageTargetBytes: Math.min(maxBytes, IMAGE_REQUEST_TARGET_BYTES),
        }
        try {
          stored = await attachments.readImageRequest(fullRef, target, signal)
        } catch (error) {
          if (signal.aborted) throw error
          stored = await attachments.readImage(fullRef, signal)
        }
      } else {
        stored = await attachments.readImage(fullRef, signal)
      }
    } catch (error) {
      if (signal.aborted) throw error
      throw new Error(`image_generate: could not read reference image ${ref.name ?? ref.attachmentId}; call read_image again for a local file`)
    }
    const data = stored.data
    const mediaType = stored.ref?.mediaType ?? stored.attachment?.mediaType ?? stored.mediaType ?? ref.mediaType
    totalBytes += data.byteLength
    totalBase64 += Math.ceil(data.byteLength / 3) * 4
    if (limits !== undefined && totalBytes > limits.maxMessageImageBytes) {
      throw new Error('image_generate: referenceImages exceed DSH image size limits')
    }
    if (totalBase64 > MAX_REFERENCE_IMAGE_TOTAL_BYTES) {
      throw new Error('image_generate: referenceImages are too large for one Gemini request; use fewer or smaller images')
    }
    images.push({
      mediaType,
      dataBase64: Buffer.from(data).toString('base64'),
    })
  }
  return images
}

/**
 * @param {unknown} error - upstream or validation failure.
 * @returns {Error} actionable tool failure.
 */
function toolFailure(error) {
  if (error instanceof AuthError) {
    if (error.code === 'reauth_required' || error.code === 'not_logged_in') {
      return new Error('Gemini sign-in expired or is missing. Sign in with Google in Settings → Gemini, then try again.')
    }
    return new Error(error.message)
  }
  if (error instanceof UpstreamError) {
    if (error.kind === 'validation') {
      const link = error.validationUrl ? ` Open ${error.validationUrl} to verify the account.` : ''
      return new Error(`Google requires account verification before this image model can be used.${link} You can also choose another image model in Settings → Gemini (for example gemini-3.1-flash-image).`)
    }
    if (error.kind === 'quota' || error.kind === 'rate') {
      const wait = typeof error.retryAfterMs === 'number' && error.retryAfterMs > 0 ? ` Try again in ${formatWait(error.retryAfterMs)}.` : ' Try again later.'
      return new Error(`Gemini image quota or rate limit reached.${wait}`)
    }
    if (error.kind === 'auth' || error.kind === 'reauth') {
      return new Error('Gemini sign-in expired. Sign in with Google again in Settings → Gemini, then retry.')
    }
    if (error.kind === 'model') {
      return new Error(`This Gemini image model is unavailable for the signed-in account. Choose another image model in Settings → Gemini.${error.message ? ` (${error.message})` : ''}`)
    }
    if (error.kind === 'content') {
      return new Error(`Gemini did not return an image. The prompt may have been blocked by safety filters.${error.message ? ` ${error.message}` : ''}`)
    }
    if (error.kind === 'empty') {
      return new Error('Gemini finished without returning any image data. Try a different prompt or image model.')
    }
    if (error.kind === 'transport' || error.kind === 'server') {
      return new Error(`Could not reach the Gemini image service: ${error.message}`)
    }
    return new Error(error.message || 'Gemini image generation failed')
  }
  return error instanceof Error ? error : new Error(String(error))
}

/**
 * Build the `image_generate` tool.
 * @param {{
 *   auth: object, upstream: object, usage?: { recordImage: (input: object) => void },
 *   imagesDir: string, getImageModel: () => Promise<string> | string,
 *   resolveAttachments?: () => object | undefined,
 * }} deps - plugin services.
 * @returns {object} DSH tool definition.
 */
export function createImageGenerateTool(deps) {
  return defineTool({
    name: IMAGE_TOOL_NAME,
    description: 'Generate or edit an image with the signed-in Google Gemini subscription, save it under the DSH plugin '
      + 'data directory, and return the saved paths plus reusable image references. Omit referenceImages for a new image; '
      + 'pass 1–5 complete DSH image references (from read_image.image or a previous image_generate.images) to edit or '
      + 'use them as source images. Local files must be imported with read_image first; never pass file paths or URLs as '
      + 'references. The saved image is attached inline on image-capable chat routes. If a reference fails, fix it and '
      + 'retry; do not omit it to substitute text-to-image generation.',
    parameters: {
      prompt: {
        type: 'string',
        required: true,
        description: 'What the image should show, or the intended edit for reference images.',
      },
      referenceImages: {
        type: 'array',
        description: 'Optional 1–5 ordered complete DSH image references to edit or use as source images. Omit only for a new image.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            attachmentId: { type: 'string', required: true },
            mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], required: true },
            bytes: { type: 'integer', required: true },
            width: { type: 'integer', required: true },
            height: { type: 'integer', required: true },
            name: { type: 'string' },
            originalDimensions: {
              type: 'object',
              additionalProperties: false,
              properties: {
                width: { type: 'integer', required: true },
                height: { type: 'integer', required: true },
              },
            },
          },
        },
      },
      model: {
        type: 'string',
        description: 'Optional Gemini image model id advertised in Settings → Gemini. Omit for the configured default.',
      },
      aspectRatio: {
        type: 'string',
        enum: [...IMAGE_ASPECT_RATIOS],
        description: 'Optional output aspect ratio, when the model supports it.',
      },
      imageSize: {
        type: 'string',
        enum: [...IMAGE_SIZES],
        description: 'Optional output resolution tier, when the model supports it. Larger tiers may consume more quota.',
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          paths: { type: 'array', items: { type: 'string' }, required: true },
          images: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                attachmentId: { type: 'string', required: true },
                mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'], required: true },
                bytes: { type: 'integer', required: true },
                width: { type: 'integer', required: true },
                height: { type: 'integer', required: true },
                name: { type: 'string' },
              },
            },
          },
          text: { type: 'string' },
        },
        additionalProperties: false,
      },
      render: (_args, value) => {
        const lines = [`Saved ${value.paths.length} image(s):\n${value.paths.map(path => `- ${path}`).join('\n')}`]
        if (Array.isArray(value.images) && value.images.length > 0) {
          lines.push(`Image references (for image_generate.referenceImages): ${JSON.stringify(value.images)}`)
        }
        if (typeof value.text === 'string' && value.text.trim() !== '') {
          lines.push(`Gemini: ${value.text.trim()}`)
        }
        if (Array.isArray(value.images) && value.images.length < value.paths.length) {
          lines.push('Some generated images could not be attached for inline display; use the saved paths above.')
        }
        return [
          { type: 'text', text: lines.join('\n\n') },
          ...(Array.isArray(value.images) ? value.images : []).map(image => ({
            type: 'image',
            attachment: { ...image },
          })),
        ]
      },
    },
    presentCall: (args) => {
      const count = Array.isArray(args.referenceImages) ? args.referenceImages.length : 0
      return {
        card: 'generic',
        title: `image_generate${count > 0 ? ` (edit, ${count} ref${count === 1 ? '' : 's'})` : ''}: ${truncate(args.prompt)}`,
      }
    },
    presentResult: (_args, result) => ({
      card: 'generic',
      content: result.content.filter(block => block.type === 'text'),
    }),
    async execute(args, exec) {
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (prompt === '') throw new Error('image_generate: prompt must be a non-empty string')
      const signal = exec?.signal ?? new AbortController().signal
      if (!deps.auth.isLoggedIn()) {
        throw new Error('Sign in with Google in Settings → Gemini before generating images.')
      }
      const attachments = deps.resolveAttachments?.()
      const referenceImages = await resolveReferenceImages(args.referenceImages, attachments, signal)
      let catalog
      try {
        catalog = await deps.upstream.getCatalog({ signal })
      } catch (error) {
        if (signal.aborted) throw new Error('image_generate cancelled')
        catalog = { image: [] }
      }
      const offered = Array.isArray(catalog.image) ? catalog.image : []
      const modelId = await (async () => {
        if (typeof args.model === 'string' && args.model.trim() !== '') {
          const wanted = args.model.trim()
          if (!offered.some(item => item.id === wanted)) {
            const available = offered.map(item => item.id)
            const fallback = available.length > 0 ? available : [...FALLBACK_IMAGE_MODEL_IDS]
            throw new Error(`image_generate: unknown image model "${wanted}". Available: ${fallback.join(', ')}`)
          }
          return wanted
        }
        let preferred = ''
        try {
          preferred = typeof deps.getImageModel === 'function' ? await deps.getImageModel() : ''
        } catch {
          preferred = ''
        }
        if (typeof preferred === 'string' && offered.some(item => item.id === preferred)) return preferred
        const fallback = offered[0]?.id ?? (preferred !== '' ? preferred : DEFAULT_IMAGE_MODEL)
        return fallback
      })()

      let result
      try {
        const rawSession = exec?.agent?.session?.id ?? exec?.agent?.session?.header?.id
        result = await deps.upstream.generateImages({
          prompt,
          model: modelId,
          referenceImages,
          ...(args.aspectRatio === undefined ? {} : { aspectRatio: args.aspectRatio }),
          ...(args.imageSize === undefined ? {} : { imageSize: args.imageSize }),
          ...(typeof rawSession === 'string' && rawSession !== ''
            ? { sessionId: deriveSessionId({ sessionId: rawSession }) }
            : {}),
          signal,
        })
      } catch (error) {
        if (signal.aborted) throw new Error('image_generate cancelled')
        throw toolFailure(error)
      }
      const images = Array.isArray(result?.images) ? result.images : []
      if (images.length === 0) {
        const detail = Array.isArray(result?.texts) && result.texts.length > 0
          ? ` ${result.texts.join(' ').slice(0, 300)}`
          : ''
        throw new Error(`Gemini finished without returning any image data.${detail} Try a different prompt or image model.`)
      }

      await mkdir(deps.imagesDir, { recursive: true })
      const paths = []
      const files = []
      for (const [index, image] of images.entries()) {
        const data = Buffer.from(image.dataBase64 ?? '', 'base64')
        if (data.length === 0) continue
        const mediaType = resolveMediaType(image.mediaType, data)
        const path = join(deps.imagesDir, imageFileName(index, mediaType))
        await writeFile(path, data)
        paths.push(path)
        files.push({ data, mediaType, name: basename(path) })
      }
      if (paths.length === 0) {
        throw new Error('image_generate: Gemini returned image data that could not be decoded')
      }

      const refs = []
      if (attachments !== undefined) {
        for (const file of files) {
          try {
            const ref = await attachments.saveImage({ data: file.data, mediaType: file.mediaType, name: file.name })
            const value = {
              attachmentId: String(ref.attachmentId),
              mediaType: ref.mediaType,
              bytes: ref.bytes,
              width: ref.width,
              height: ref.height,
              ...(ref.name === undefined ? {} : { name: ref.name }),
            }
            refs.push(value)
          } catch {
            // The saved file remains usable; inline display degrades gracefully.
          }
        }
      }
      if (deps.usage !== undefined && typeof deps.usage.recordImage === 'function') {
        try {
          deps.usage.recordImage({ images: paths.length })
        } catch {
          // Usage accounting must not fail a completed generation.
        }
      }
      const text = Array.isArray(result.texts) ? result.texts.join('\n').trim() : ''
      return {
        paths,
        ...(refs.length > 0 ? { images: refs } : {}),
        ...(text === '' ? {} : { text: text.slice(0, 2000) }),
      }
    },
  })
}
