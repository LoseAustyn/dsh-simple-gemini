/**
 * Local aggregate usage for the Gemini plugin.
 *
 * Only counters live here: requests, token counts and generated-image counts
 * bucketed by local date. Prompts, responses, image bytes and credentials are
 * never stored. Writes are atomic (temp file + rename) and mode 0600.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/** Days of detail kept before pruning. */
export const RETENTION_DAYS = 180
/** Days shown in the dashboard strip. */
export const SERIES_DAYS = 14

/**
 * @param {number} ts - epoch milliseconds.
 * @returns {string} local calendar day as YYYY-MM-DD.
 */
export function localDayKey(ts) {
  const date = new Date(ts)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

/**
 * @param {number} ts - epoch milliseconds.
 * @returns {string} local calendar day shifted by `offset` days.
 */
function dayKeyOffset(ts, offset) {
  const date = new Date(ts)
  date.setHours(12, 0, 0, 0)
  date.setDate(date.getDate() + offset)
  return localDayKey(date.getTime())
}

/** @returns {object} zeroed usage bucket. */
export function emptyBucket() {
  return {
    textRequests: 0,
    imageRequests: 0,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    images: 0,
  }
}

/** @returns {object} zeroed bucket including derived request count. */
function withRequests(bucket) {
  return {
    requests: bucket.textRequests + bucket.imageRequests,
    ...bucket,
  }
}

/**
 * Sum a list of buckets.
 * @param {object[]} buckets - storage buckets.
 * @returns {object} public aggregate with derived request count.
 */
function sumBuckets(buckets) {
  const total = emptyBucket()
  for (const bucket of buckets) {
    total.textRequests += bucket.textRequests
    total.imageRequests += bucket.imageRequests
    total.inputTokens += bucket.inputTokens
    total.outputTokens += bucket.outputTokens
    total.reasoningTokens += bucket.reasoningTokens
    total.images += bucket.images
  }
  return withRequests(total)
}

/**
 * @param {unknown} value - candidate persisted document.
 * @returns {Record<string, object> | null} validated day map.
 */
function parseDocument(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  if (value.version !== 1 || typeof value.byDay !== 'object' || value.byDay === null || Array.isArray(value.byDay)) return null
  const byDay = {}
  for (const [key, raw] of Object.entries(value.byDay)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue
    const bucket = emptyBucket()
    let valid = true
    for (const field of Object.keys(bucket)) {
      const count = raw[field]
      if (count === undefined) continue
      if (!Number.isSafeInteger(count) || count < 0) {
        valid = false
        break
      }
      bucket[field] = count
    }
    if (valid) byDay[key] = bucket
  }
  return byDay
}

/**
 * @param {number} value - candidate token count.
 * @returns {number} non-negative safe integer.
 */
function count(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
}

export class UsageStore {
  /**
   * @param {{ filePath: string, now?: () => number, debounceMs?: number, onWarn?: (message: string) => void }} options - store configuration.
   */
  constructor({ filePath, now = () => Date.now(), debounceMs = 400, onWarn = () => {} }) {
    this.filePath = filePath
    this.now = now
    this.debounceMs = debounceMs
    this.onWarn = onWarn
    this.byDay = {}
    this.ready = false
    this.dirty = false
    this.timer = undefined
    this.writing = Promise.resolve()
    this.disposed = false
  }

  /** Load persisted counters; a missing or corrupt file starts empty. */
  async init() {
    try {
      const text = await readFile(this.filePath, 'utf8')
      const parsed = parseDocument(JSON.parse(text))
      if (parsed === null) {
        this.onWarn(`usage file at ${this.filePath} has an unsupported shape; starting empty`)
        this.byDay = {}
      } else {
        this.byDay = parsed
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.onWarn(`usage file at ${this.filePath} could not be read; starting empty`)
      }
      this.byDay = {}
    }
    this.prune()
    this.ready = true
  }

  /**
   * Record one completed text request.
   * @param {{ usage?: { inputTokens?: number, outputTokens?: number, reasoningTokens?: number }, at?: number }} input - completed call facts.
   */
  recordText({ usage, at = this.now() } = {}) {
    const bucket = this.bucketAt(at)
    bucket.textRequests += 1
    bucket.inputTokens += count(usage?.inputTokens)
    bucket.outputTokens += count(usage?.outputTokens)
    bucket.reasoningTokens += count(usage?.reasoningTokens)
    this.touch()
  }

  /**
   * Record one completed image generation (which may have produced several images).
   * @param {{ images?: number, at?: number }} input - completed call facts.
   */
  recordImage({ images = 0, at = this.now() } = {}) {
    const bucket = this.bucketAt(at)
    bucket.imageRequests += 1
    bucket.images += count(images)
    this.touch()
  }

  /**
   * @param {number} at - epoch milliseconds.
   * @returns {object} mutable bucket for that local day.
   */
  bucketAt(at) {
    const key = localDayKey(at)
    if (this.byDay[key] === undefined) this.byDay[key] = emptyBucket()
    return this.byDay[key]
  }

  /**
   * Drop day buckets older than RETENTION_DAYS.
   * @param {number} [reference] - reference time; defaults to the store clock.
   */
  prune(reference = this.now()) {
    const cutoff = dayKeyOffset(reference, -RETENTION_DAYS)
    for (const key of Object.keys(this.byDay)) {
      if (key < cutoff) delete this.byDay[key]
    }
  }

  /** Mark dirty and schedule one debounced atomic write. */
  touch() {
    if (this.disposed) return
    this.dirty = true
    if (this.timer !== undefined) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (this.disposed) return
      void this.flush().catch(() => {})
    }, this.debounceMs)
    this.timer.unref?.()
  }

  /** Persist pending counters now, serialized with earlier writes. */
  async flush() {
    if (!this.dirty && this.ready) return
    this.dirty = false
    this.prune()
    const payload = JSON.stringify({ version: 1, byDay: this.byDay }, null, 2)
    const write = async () => {
      await mkdir(dirname(this.filePath), { recursive: true })
      const temp = `${this.filePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
      await writeFile(temp, payload, { encoding: 'utf8', mode: 0o600 })
      await rename(temp, this.filePath)
    }
    this.writing = this.writing.then(write, write)
    try {
      await this.writing
    } catch (error) {
      this.dirty = true
      throw error
    }
  }

  /**
   * Snapshot aggregates for the settings page and tests.
   * @param {number} [at] - reference time; defaults to the store clock.
   * @returns {object} public usage view.
   */
  snapshot(at = this.now()) {
    this.prune(at)
    const read = key => withRequests(this.byDay[key] ?? emptyBucket())
    const sumDays = days => sumBuckets(days.map(read))
    const today = read(localDayKey(at))
    const last7Keys = Array.from({ length: 7 }, (_, index) => dayKeyOffset(at, index - 6))
    const last30Keys = Array.from({ length: 30 }, (_, index) => dayKeyOffset(at, index - 29))
    const seriesKeys = Array.from({ length: SERIES_DAYS }, (_, index) => dayKeyOffset(at, index - (SERIES_DAYS - 1)))
    const series = seriesKeys.map((date) => {
      const bucket = read(date)
      return {
        date,
        requests: bucket.requests,
        inputTokens: bucket.inputTokens,
        outputTokens: bucket.outputTokens,
        images: bucket.images,
      }
    })
    return {
      today,
      last7Days: sumDays(last7Keys),
      last30Days: sumDays(last30Keys),
      total: sumDays(Object.keys(this.byDay)),
      series,
    }
  }

  /** Flush and release resources. */
  async dispose() {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    this.disposed = true
    try {
      await this.flush()
    } catch {
      // Disposal must not reject plugin teardown; the counters stay in memory until exit.
    }
  }
}
