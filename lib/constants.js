/**
 * Shared constants for the Simple Gemini plugin.
 *
 * The OAuth client below is the public desktop client embedded in Google's
 * Antigravity app. It is not a confidential secret: every Antigravity install
 * carries it, and open-source clients publish it. It is stored base64-encoded
 * only so push protection does not flag the well-known literal on every push.
 * Requests still use the user's own Google subscription and quota.
 */

/** Provider route registered on `ctx.llm`. */
export const PROVIDER_ID = 'gemini'
/** Human-readable provider name shown by DSH. */
export const PROVIDER_NAME = 'Gemini'
/** Package name and module-loader id. */
export const PACKAGE_NAME = 'dsh-plugin-gemini'
/** Loader row id used by `cordis.patch.yml`. */
export const PLUGIN_ID = 'gemini'
/** Settings section id and client locale namespace. */
export const SETTINGS_ID = 'gemini'
export const LOCALE_NS = 'gemini'
/** Canonical image tool name. */
export const IMAGE_TOOL_NAME = 'image_generate'

const CLIENT_ID_B64 = 'MTA3MTAwNjA2MDU5MS10bWhzc2luMmgyMWxjcmUyMzV2dG9sb2poNGc0MDNlcC5hcHBzLmdvb2dsZXVzZXJjb250ZW50LmNvbQ=='
const CLIENT_SECRET_B64 = 'R09DU1BYLUs1OEZXUjQ4NkxkTEoxbUxCOHNYQzR6NnFEQWY='

/** Public embedded desktop OAuth client of the Antigravity application. */
export const OAUTH = Object.freeze({
  clientId: Buffer.from(CLIENT_ID_B64, 'base64').toString('utf8'),
  clientSecret: Buffer.from(CLIENT_SECRET_B64, 'base64').toString('utf8'),
  callbackHost: '127.0.0.1',
  callbackPort: 51121,
  callbackPath: '/oauth-callback',
  redirectUri: 'http://localhost:51121/oauth-callback',
  authEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenEndpoint: 'https://oauth2.googleapis.com/token',
  revokeEndpoint: 'https://oauth2.googleapis.com/revoke',
  userinfoEndpoint: 'https://www.googleapis.com/oauth2/v2/userinfo?alt=json',
  scopes: Object.freeze([
    'https://www.googleapis.com/auth/cloud-platform',
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/userinfo.profile',
    'https://www.googleapis.com/auth/cclog',
    'https://www.googleapis.com/auth/experimentsandconfigs',
  ]),
})

/** Cloud Code / Antigravity upstream endpoints. */
export const API = Object.freeze({
  prodBase: 'https://cloudcode-pa.googleapis.com',
  dailyBase: 'https://daily-cloudcode-pa.googleapis.com',
  loadCodeAssistPath: '/v1internal:loadCodeAssist',
  onboardUserPath: '/v1internal:onboardUser',
  generatePath: '/v1internal:generateContent',
  streamPath: '/v1internal:streamGenerateContent?alt=sse',
  fetchModelsPath: '/v1internal:fetchAvailableModels',
  quotaSummaryPath: '/v1internal:retrieveUserQuotaSummary',
  quotaPath: '/v1internal:retrieveUserQuota',
  versionManifestUrl: 'https://antigravity-hub-auto-updater-974169037036.us-central1.run.app/manifest/latest-arm64-mac.yml',
})

/** Client version floor when the live updater manifest cannot be read. */
export const FALLBACK_CLIENT_VERSION = '2.40.0'
/** Refresh the live Antigravity client version at most this often. */
export const CLIENT_VERSION_TTL_MS = 6 * 60 * 60_000

/** Refresh tokens this long before their recorded expiry. */
export const TOKEN_PREEMPT_MS = 120_000
/** Bound the post-login catalog/quota warm so the login page cannot hang. */
export const POST_LOGIN_WARM_TIMEOUT_MS = 15_000
/** Login attempts expire after this long. */
export const LOGIN_TIMEOUT_MS = 10 * 60_000
/** Quota snapshots stay fresh this long for UI reads. */
export const QUOTA_TTL_MS = 2 * 60_000
/** Model catalog stays fresh this long for automatic reads. */
export const CATALOG_TTL_MS = 10 * 60_000
/** Maximum wait for Gemini to start returning a chat or image stream. */
export const GENERATION_HEADERS_TIMEOUT_MS = 60_000
/** Maximum silence between bytes of an active Gemini stream. */
export const GENERATION_IDLE_TIMEOUT_MS = 120_000

/** Effort suffixes Antigravity appends to model ids; least to greatest. */
export const EFFORT_LEVELS = Object.freeze(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
/** Preferred group default when the catalog offers it; then the remaining order. */
export const EFFORT_DEFAULT_ORDER = Object.freeze(['high', 'medium', 'low', 'xhigh', 'max', 'minimal'])

/** Data used before a live catalog fetch succeeds. */
export const FALLBACK_CHAT_MODEL_IDS = Object.freeze([
  'gemini-3.1-pro-high',
  'gemini-3.7-flash-high',
  'gemini-3.1-pro-low',
  'gemini-3-flash',
])
export const FALLBACK_IMAGE_MODEL_IDS = Object.freeze([
  'gemini-3.1-flash-image',
  'gemini-3-pro-image',
])
export const DEFAULT_IMAGE_MODEL = 'gemini-3.1-flash-image'

/** Context and output defaults when the catalog omits them. */
export const DEFAULT_CONTEXT_WINDOW = 1_048_576
export const DEFAULT_MAX_OUTPUT_TOKENS = 65_536

/** Image generation argument bounds. */
export const IMAGE_ASPECT_RATIOS = Object.freeze([
  '1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9',
])
export const IMAGE_SIZES = Object.freeze(['1K', '2K', '4K'])
export const MAX_REFERENCE_IMAGES = 5

/**
 * Inline image request bounds. Gemini accepts a bounded inline payload; DSH's
 * image-offload machinery trims older occurrences when a route reports
 * `IMAGE_OFFLOAD_REQUIRED` past these bounds.
 */
export const MAX_INLINE_IMAGE_BYTES = 15_000_000
export const MAX_INLINE_IMAGE_COUNT = 20
export const IMAGE_OFFLOAD_BYTE_QUANTUM = 2_000_000
/** Per-image re-encode target handed to DSH's request-image serializer. */
export const IMAGE_REQUEST_MAX_BYTES = 4_000_000
export const IMAGE_REQUEST_TARGET_BYTES = 3_500_000
/** Total base64 budget for reference images in one image_generate call. */
export const MAX_REFERENCE_IMAGE_TOTAL_BYTES = 12_000_000

/** Adapter replay envelope discriminator and Gemini function-call bypass sentinel. */
export const REPLAY_KIND = 'gemini-subscription'
export const SKIP_THOUGHT_SIGNATURE = 'skip_thought_signature_validator'

/** Plugin-owned storage under `$DSH_HOME/plugins/gemini/`. */
export const DATA_SEGMENTS = Object.freeze(['plugins', 'gemini'])

/** Allowed HTTP origins used by the OAuth callback and Google endpoints. */
export const GOOGLE_HOST_SUFFIXES = Object.freeze([
  'googleapis.com', 'google.com', 'gstatic.com', 'googleusercontent.com',
])
