# Simple Gemini — architecture and working spec

This document is both the design record and the integration contract for
`dsh-plugin-gemini` (bundle row `gemini`). Read it before editing.

## Goal

Expose a subscribed Google Gemini account (Google AI Pro / AI Ultra and other
entitled accounts) to DeepSeek Harness through the same OAuth surface the
official Antigravity client uses:

- **Text**: native DSH provider route `gemini` with streaming text, reasoning,
  tool calls, image input, per-model effort grouping and thought-signature
  replay.
- **Image generation**: `image_generate` tool that calls Gemini image models
  through the same OAuth subscription, supports reference-image editing, saves
  images, attaches them to the conversation and shows them inline.
- **Quota**: Settings → **Gemini** shows the account's subscription quota
  groups (weekly / 5-hour windows and model buckets where available), a compact
  composer quota pill for Gemini sessions, and local token/image usage totals.

This is an unofficial integration. It uses the public desktop OAuth client and
`v1internal` endpoints from Google's Antigravity app, not a Google-sanctioned
third-party API. Accounts may be restricted or the surface may change.

## Hard constraints

- DSH runtime is `0.3.0-rc.5`, Node `26.15.0`. `engines.dsh` is
  `^0.3.0-rc.5`.
- Plain ESM JavaScript, no build step. Browser half is one `client.js` loaded
  through `window.__ModuleLoader__.load({ id: 'dsh-plugin-gemini', factory })`.
- Host-only runtime modules under `lib/` must use only Node built-ins and
  `undici`; they must not import `@deepseek-ai/dsh-*`. Only `index.js` and
  `lib/adapter.js` / `lib/image-tool.js` / `lib/routes.js` import DSH packages.
- Never return OAuth access/refresh tokens, client secrets or upstream raw
  authorization headers to the browser. Settings/status payloads carry only
  display data and normalized quota/usage numbers.
- Never write secrets into `cordis.patch.yml` or `~/.dsh/settings.yaml`.
  Credentials live in `$DSH_HOME/plugins/gemini/auth.json` with mode `0600`;
  preference/cache/usage files are also `0600`.
- All Google traffic must go through the plugin's fetch wrapper so an optional
  proxy applies. No direct `fetch()` calls in `lib/` other than through the
  injected `fetch`.
- Every browser route is registered through `ctx.connection.fetch.register`
  (exact `/api/...` paths, buffered bodies). DSH owns origin/cookie/auth
  checks. Do not register a bare `webServer` route.
- Client UI uses only React from the page module table, theme tokens
  (`--dsw-alias-*`), and its own CSS. Do not import DSH Client packages at
  runtime; do not write to `document.body`; do not use `innerHTML`, `eval`, or
  `localStorage`.

## Files and ownership

| Area | Files | Owner |
| --- | --- | --- |
| Manifest, patch, entry | `package.json`, `cordis.patch.yml`, `index.js`, `lib/constants.js` | lead |
| Pure protocol | `lib/protocol.js` | core-dev |
| Transport / auth / upstream | `lib/errors.js`, `lib/http.js`, `lib/version.js`, `lib/auth-store.js`, `lib/google-auth.js`, `lib/upstream.js` | core-dev |
| Adapter / tool / usage / routes | `lib/adapter.js`, `lib/image-tool.js`, `lib/usage.js`, `lib/routes.js` | lead |
| Browser half | `client.js` | client-dev |
| Docs / art / locales | `README*.md`, `CHANGELOG*.md`, `LICENSE`, `icon.svg`, `locale/*.json`, `docs/DETAIL*.md` | docs-dev |
| Tests | `test/protocol.test.mjs`, `test/auth-upstream.test.mjs` (core-dev); `test/client.test.mjs` (client-dev); `test/host.test.mjs` (lead) | respective |

Do not edit files outside your scope. Coordinate through the lead if a contract
must change.

## Upstream facts (already verified from public implementations)

- OAuth client: public Antigravity desktop client in `lib/constants.js`
  (`OAUTH.clientId`, `OAUTH.clientSecret`).
- OAuth: authorization code + PKCE S256, `state`, fixed redirect
  `http://localhost:51121/oauth-callback`; listener binds `127.0.0.1:51121`.
  Scopes in `OAUTH.scopes`. Manual callback URL paste is required as a fallback
  when the fixed port is busy or the browser cannot reach loopback.
- Token endpoint `https://oauth2.googleapis.com/token`; userinfo
  `https://www.googleapis.com/oauth2/v2/userinfo?alt=json`.
- Registration: `POST https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist`
  with `{"metadata":{"ideType":"ANTIGRAVITY"}}`. Prefer `paidTier.id`, then
  `currentTier.id`, else `free-tier`. Project may be
  `cloudaicompanionProject` (string or `{id}`) or `projectId`/`project`.
  If absent, `POST https://daily-cloudcode-pa.googleapis.com/v1internal:onboardUser`
  with `{tier_id, cloudaicompanionProject:'', metadata:{ideType:'ANTIGRAVITY'}}`
  and poll until `response.cloudaicompanionProject` appears.
- Model catalog: `POST {prod}/v1internal:fetchAvailableModels` with
  `{project}` (fallback daily). Response `models` map keyed by id. Each entry
  may have `displayName`, `maxTokens` (context), `maxOutputTokens`, `disabled`,
  `tagDescription`, `supportsImages`. Drop internal ids (`chat_*`, `tab_*`) and
  disabled models. Only `gemini-*` models are published by this plugin. Image
  output models are ids matching `/image|imagen|nano-banana/i`; the rest are
  chat models.
- Effort variants: Antigravity advertises `<base>-<effort>` ids
  (`minimal|low|medium|high|xhigh|max`). Collapse a family with >=2 variants
  into one DSH model entry when `<base>` is not itself advertised. Default
  effort prefers `high`, then `medium`, `low`, `xhigh`, `max`, `minimal`.
- Quota: primary `POST {daily}/v1internal:retrieveUserQuotaSummary` with
  `{project}` → `{groups:[{displayName,description,buckets:[{bucketId,displayName,
  description,window,remainingFraction,remainingAmount,resetTime,disabled}]}]}`
  (also accept `{response:{groups}}`). `remainingFraction` is what is LEFT;
  omitted fraction plus valid resetTime means 0; a disabled bucket is
  inactive. Fallback `POST {daily}/v1internal:retrieveUserQuota` with
  `{project}` → `{buckets:[{modelId,remainingFraction,remainingAmount,resetTime,
  tokenType}]}`.
- Chat: `POST {daily}/v1internal:streamGenerateContent?alt=sse`, body:
  ```json
  {
    "model": "gemini-3.1-pro-high",
    "project": "<project>",
    "requestType": "agent",
    "requestId": "agent-<uuid>",
    "userAgent": "antigravity",
    "request": {
      "contents": [{"role":"user","parts":[{"text":"..."}]}],
      "systemInstruction": {"role":"user","parts":[{"text":"..."}]},
      "generationConfig": {"temperature":0.7},
      "tools": [{"functionDeclarations":[{"name":"...","description":"...","parameters":{...}}]}],
      "sessionId": "<stable id>"
    }
  }
  ```
  Stream frames are SSE `data: {"response": {<GenerateContentResponse>}, "traceId": "..."}`.
  Also accept bare GenerateContentResponse and in-band `{"error":{...}}`.
  For `gemini-3*` / `gemini-4*` models omit `generationConfig.maxOutputTokens`
  (the Antigravity surface rejects it for Gemini 3). Other models may send it.
  Responses use Gemini part shapes: `{text, thought?}`, `{functionCall:{id?,name,args}}`,
  `{inlineData:{mimeType,data}}`, and sibling `thoughtSignature`.
- Image generation: same stream endpoint with `requestType: "image_gen"`,
  `requestId: "image_gen/<ms>/<uuid>/0"`, model = an image model, and
  `request.contents[0].parts = [{text: prompt}, ...reference inlineData]`,
  `request.generationConfig = {responseModalities:['TEXT','IMAGE'], imageConfig?}`.
  Images come back as non-thought `inlineData` parts in candidate content.
  Some accounts get `403 VALIDATION_REQUIRED` for `gemini-3-pro-image`; surface
  the `validation_url` from `error.details[].metadata`.
- Client headers for generation: `Authorization: Bearer <token>`,
  `Content-Type: application/json`, `Accept: text/event-stream`, Antigravity UA
  `antigravity/hub/<version> <os>/<arch>` (or the current long form), plus
  `X-Client-Name: antigravity`, `X-Client-Version: <version>`. Token refresh
  uses `Go-http-client/2.0`. Client version tracks the updater manifest
  (`API.versionManifestUrl`); fallback `FALLBACK_CLIENT_VERSION`.
- `thoughtSignature`: Gemini 3+ requires replay of signatures on tool calls.
  Store per emitted block in DSH `finish.replayState.blocks[i].thoughtSignature`;
  on replay use it when provider/model match, otherwise attach
  `SKIP_THOUGHT_SIGNATURE` on functionCall parts. Function calls always need
  either the stored signature or the sentinel.

## Storage layout (`$DSH_HOME/plugins/gemini/`)

| Path | Content |
| --- | --- |
| `auth.json` | OAuth session (`accessToken`, `refreshToken`, `expiresAt`, account email/name, `project`, `tier`, `signedInAt`), mode 0600 |
| `cache.json` | Last `catalog` (raw entries + fetchedAt) and `quota` (normalized groups + fetchedAt), mode 0600 |
| `usage.json` | Local aggregate usage (never prompts/tokens/credentials), mode 0600 |
| `preferences.json` | UI preferences: `{proxy, imageModel}`, mode 0600 |
| `images/` | Generated image files |
| `models.json` | Reserved; not used |

Atomic writes: temp file in the same directory + `rename`, mode 0600.

## Core module contracts (core-dev)

All exports are plain ESM. No `@deepseek-ai/*` imports. `fetch` is injectable in
every constructor for tests.

### `lib/errors.js`

```js
export class UpstreamError extends Error {
  // kind: 'auth'|'reauth'|'quota'|'rate'|'model'|'invalid'|'server'|'transport'|'aborted'|'content'|'validation'|'empty'|'other'
  // status?: number; retryAfterMs?: number; validationUrl?: string; upstreamReason?: string; model?: string
}
export class AuthError extends Error {
  // code: 'not_logged_in'|'reauth_required'|'refresh_failed'|'login_failed'|'invalid_callback'|'state_mismatch'|'oauth_error'|'port_busy'|'disposed'
  // status?: number; retryAfterMs?: number
}
export function redactSecrets(text, extraSecrets = []): string
export function parseGoogleError(bodyText): { status?: number; message: string; reason?: string; validationUrl?: string; retryAfterMs?: number; raw?: unknown }
export function classifyUpstreamError({ status, body, headers, model, now }): UpstreamError
export function toLlmFailure(error): { message: string; code: string; status?: number; providerRetryAfterMs?: number }
```

- `toLlmFailure` maps to DSH built-in codes: auth/reauth/validation → `AUTH`;
  not logged in → `MISSING_CREDENTIAL`; quota → `QUOTA`; rate → `RATE_LIMIT`;
  model → `MODEL_UNSUPPORTED`; invalid → `INVALID_REQUEST`; server → `SERVER`;
  transport → `TRANSPORT`; aborted → `ABORTED`; content → `CONTENT_REFUSED`;
  empty → `EMPTY_RESPONSE`; other → `UNKNOWN`.
- Messages are controlled, redact token-like strings, and name the fix (e.g.
  "Sign in again in Settings → Gemini", "Verify your Google account at <url>",
  "Use gemini-3.1-flash-image instead").
- 429: distinguish quota exhaustion (monthly/weekly/5h wording, `RetryInfo`
  wait >= 300s) from request rate limiting. Both may carry `providerRetryAfterMs`.

### `lib/http.js`

```js
export function normalizeProxyUrl(raw): string | undefined
export function createGoogleFetch({ proxy, fetchImpl, createDispatcher } = {}):
  { fetch: typeof fetch, dispose(): Promise<void>, proxySource: 'config'|'env'|'none' }
// headers builder used by auth/upstream
export function antigravityHeaders(version, { token, accept, sessionId } = {}): Record<string,string>
```

- Explicit `proxy` wins; otherwise respect `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`
  via `EnvHttpProxyAgent`; otherwise global fetch. Use `undici` `ProxyAgent`.
  Accept only `http:`/`https:` URLs; never echo credentials in errors.
  The low-level helper accepts userinfo (environment proxies may need it), but
  user-facing configuration rejects credentialed proxy URLs: `config.proxy` and
  saved preferences must be credential-free, and state never echoes an
  environment proxy URL. This keeps proxy passwords out of browser payloads and
  the DOM.
- `antigravityHeaders` includes the Antigravity User-Agent, `X-Client-Name`,
  `X-Client-Version`, `x-goog-api-client`, content type, optional
  `X-Machine-Session-Id`, optional bearer token and accept header. (The
  Antigravity surface requires its own User-Agent; DSH attribution cannot share
  that header, matching DSH's Claude CLI precedent.)

### `lib/version.js`

```js
export class ClientVersionTracker {
  constructor({ fetch, now, url, fallback, ttlMs, configured } = {})
  async get({ force = false } = {}): Promise<string>
  userAgent(version): string   // e.g. `antigravity/hub/<v> linux/x64`
  dispose(): void
}
```

- Fetch updater manifest, parse `version: X.Y.Z`, validate semver, cache; floor
  fallback `FALLBACK_CLIENT_VERSION`; configured override wins.
- `userAgent` uses `process.platform`/`process.arch`.

### `lib/auth-store.js`

```js
export class AuthStore {
  constructor(filePath)
  async load(): Promise<object | null>       // corrupted file -> null
  async save(session): Promise<void>          // atomic, mode 0600
  async clear(): Promise<void>
}
export function isValidSession(value): boolean
```

### `lib/google-auth.js`

```js
export class GoogleAuthManager {
  constructor({
    store, fetch, version, now, callbackPort = OAUTH.callbackPort,
    redirectUri = OAUTH.redirectUri, callbackPath = OAUTH.callbackPath,
    loginTimeoutMs = LOGIN_TIMEOUT_MS, env = process.env,
  })
  async init(): Promise<void>                 // load store
  isLoggedIn(): boolean
  getSession(): object | null                 // internal; never send to browser
  safeState(): {
    loggedIn: boolean,
    account: null | { email?: string, name?: string, tier?: string, tierLabel?: string, project?: string, signedInAt?: number, expiresAt?: number },
    login: { pending: boolean, authorizeUrl?: string, manualOnly: boolean, callbackPort: number, startedAt?: number, expiresAt?: number, error?: { code: string, message: string } | null },
  }
  async getAccessToken({ force = false } = {}): Promise<string>
  async startLogin({ lang = 'zh' } = {}): Promise<{ authorizeUrl, expiresAt, manualOnly, callbackPort, redirectUri }>
  async completeCallback(callbackUrl): Promise<object>   // manual or internal
  cancelLogin(): void
  async logout({ revoke = true } = {}): Promise<{ revoked: boolean, warning?: string }>
  onChange(listener: (event: { reason: 'login'|'logout'|'reauth' }) => void): () => void
  dispose(): void
}
export function tierLabel(tier): string       // g1-pro-tier -> Google AI Pro, g1-ultra-tier -> Google AI Ultra, free-tier -> Google AI Free
```

- `startLogin`: generate state + PKCE, bind `callbackHost:callbackPort`; if bind
  fails (`EADDRINUSE`) still return `authorizeUrl` with `manualOnly: true` (do
  not treat as fatal). If a flow is already pending and not expired, return it.
  Auth URL params: `client_id`, `redirect_uri`, `response_type=code`,
  `scope`, `state`, `code_challenge`, `code_challenge_method=S256`,
  `access_type=offline`, `prompt=consent`.
- Callback handler: exact `callbackPath`; state must match; `error` param ends
  the attempt with `login.error`; success exchanges the code, fetches userinfo,
  runs loadCodeAssist (+ onboardUser when needed), saves session, stops the
  listener, emits `onChange({reason:'login'})`, and returns a small bilingual
  HTML page telling the user to return to DSH. A bad path gets 404; a bad state
  gets 400 without ending a pending attempt.
- `completeCallback(url)`: parse full URL; require pending attempt and matching
  state; throw `AuthError` for missing/expired state, OAuth `error`, failed
  exchange, missing refresh token, or registration failure. On success save
  session and emit change.
- `getAccessToken`: preempt refresh 120s early; single-flight; rotated refresh
  tokens are saved. Permanent refresh errors (`invalid_grant`,
  `unauthorized_client`, `invalid_client`, missing refresh token) clear the
  session, save, emit `onChange({reason:'reauth'})`, and throw
  `AuthError('reauth_required')` with a message naming Settings → Gemini.
  Network/5xx refresh errors keep the session and throw
  `AuthError('refresh_failed')`.
- `logout`: best-effort revoke refresh token; always clear local store/session;
  emit `onChange({reason:'logout'})`; return `warning` if revocation failed.
- `safeState().account.tierLabel` uses `tierLabel`; `login.error` also carries
  the reauth notice after automatic sign-out.
- `tierLabel`: `g1-pro-tier` → Google AI Pro, `g1-ultra-tier` → Google AI Ultra,
  `free-tier` → Google AI Free, unknown non-empty → the raw id, absent → Google AI.

### `lib/protocol.js`

Pure functions plus the async message-image resolver. No network.

```js
export function splitEffortModelId(id): { baseId, effort } | null
export function isImageModelId(id): boolean
export function isPublishableModelId(id): boolean      // excludes chat_*/tab_* and empty
export function prettyModelName(id): string
export function parseAvailableModels(json): {
  entries: Array<{ id, displayName?, contextWindow?, maxOutputTokens?, disabled?, disabledReason?, supportsImages? }>,
  unavailable: Record<string,string>,
}
export function fallbackEntries(): Array<{ id, ... }>
export function buildCatalog(entries): {
  chat: Array<{ id, name, inputModalities:['text','image'], contextWindow, maxTokens, variants?: Record<string,string>, efforts?: string[], defaultEffort?: string }>,
  image: Array<{ id, name }>,
  unavailable: Record<string,string>,
}
export function defaultImageModel(catalog): string | undefined
export function resolveUpstreamModelId(model, effort, catalogOrEntry): string
export function deriveSessionId({ sessionId, account, messages }): string
export function sanitizeToolSchema(schema): object
export async function resolveRequestMessages(messages, { attachments, signal }): Promise<messages>
export function buildChatEnvelope({ model, project, messages, tools, system, temperature, maxTokens, stop, sessionId }): object
export function buildImageEnvelope({ model, project, prompt, referenceImages, aspectRatio, imageSize, sessionId, now?, requestId? }): object
export async function* parseSseStream(stream, onActivity?): AsyncGenerator<{ event?: string, data: string }>
export class GeminiChatStreamTranslator {
  constructor({ model, replayKind })
  push(payload): StreamChunk[]
  finish(): StreamChunk[]
  get completed(): boolean
  get sawToolCall(): boolean
  get blockCount(): number
  get usage(): { inputTokens, outputTokens, cacheReadTokens?, reasoningTokens?, totalTokens? } | undefined
  get replayState(): { response, blocks } | undefined
}
export function extractImageParts(payload): { images: Array<{mediaType,dataBase64}>, texts: string[], blockedReason?: string }
export function parseQuotaSummary(json): { groups: Array<{ name, description, buckets: Array<{ id, name, description, window, remaining, usedPercent, resetAt, disabled }> }>, description? } | null
export function parseModelQuota(json): { groups: ... } | null
```

Detailed requirements:

- `parseAvailableModels` accepts `{models: {id: meta}}` and `{models:[...]}`;
  filters publishable ids; preserves disabled entries in `unavailable`. Image
  classification by id. Only `gemini-*` entries are kept for this plugin;
  non-Gemini models and internal ids are ignored.
- `buildCatalog` groups effort variants; images separate; fallback catalog uses
  `FALLBACK_CHAT_MODEL_IDS` / `FALLBACK_IMAGE_MODEL_IDS` when entries empty.
  Each chat entry has contextWindow (`maxTokens`/`contextLength`, default
  `DEFAULT_CONTEXT_WINDOW`), maxTokens (`maxOutputTokens`/`maxCompletionTokens`,
  default `DEFAULT_MAX_OUTPUT_TOKENS`), inputModalities `['text','image']`.
  Grouped entries expose `efforts` (ordered by `EFFORT_LEVELS`), `variants`
  `{effort: upstreamId}`, `defaultEffort` per `EFFORT_DEFAULT_ORDER`. Exact
  models (no family) expose no `efforts`/`variants`.
- `resolveUpstreamModelId`: known exact id wins; grouped model + effort picks
  `variants[effort]`; unknown effort → default; unknown id with effort → try
  `<id>-<effort>`, otherwise id.
- `deriveSessionId`: if `sessionId` provided, deterministic numeric/decimal
  hash string from it; else hash the first user text + account; fallback random
  numeric string. Must be stable across turns for cache affinity.
- `resolveRequestMessages`: deep-map messages; for each non-offloaded image
  block read via `attachments.readImage(ref, signal)` and replace with
  `{ type:'image', mediaType, dataBase64 }`. Offloaded images become assistant/
  user text placeholders (`[image omitted to fit request limits]`) using the
  attachment id. If a retained image exists and `attachments` is missing throw
  `UpstreamError({kind:'invalid', message:'... attachments service ...'})`.
  Never mutate input messages. Tool result content images are resolved too.
- `buildChatEnvelope`:
  - Input `messages` are DSH-style messages with resolved image blocks (or
    text placeholders). Content block types: text, reasoning, tool-call, image,
    tool-result (legacy; support if present), tool-addition/tool-removal
    (ignore), file (replace with a text handle).
  - System and developer text blocks (anywhere) plus `system` join into
    `request.systemInstruction = { role:'user', parts:[{text}] }`. Ignore empty
    text. Developer tool blocks are ignored because full tools are declared.
  - User: text → `{text}`; image → `{inlineData:{mimeType: mediaType, data: dataBase64}}`. Skip empty messages.
  - Assistant: iterate blocks in order, with replay metadata aligned by block
    index when `source.kind === 'model' && source.provider === provider &&
    source.model === model` (provider is passed as `provider` argument or
    derived from options; include `provider` in buildChatEnvelope args, default
    `PROVIDER_ID`). `replayState.blocks[index]?.thoughtSignature`.
    - text → `{text}` + signature if present.
    - reasoning → `{text, thought:true}` + signature; include even if text empty
      when signature exists.
    - tool-call → `{functionCall:{id,name,args}, thoughtSignature: signature || SKIP}`;
      args parsed JSON object or `{}`.
    - Define `REPLAY_KIND` from constants; only trust replayState when
      `response.kind === REPLAY_KIND`. When `response.model` is present it must
      also equal the wire `upstreamModel`: switching reasoning effort changes
      the wire variant, and replaying a signature minted by another variant can
      fail upstream validation. On mismatch all signatures are dropped and
      function calls fall back to `SKIP_THOUGHT_SIGNATURE`.
    - Tool call id/name map collected globally for tool-result resolution.
  - Tool results (`role:'tool'`, `toolCallId`, `isError`): build
    `{functionResponse:{id, name, response}}` where success response is
    `{result: text || 'Image attached'}` and error response is
    `{error: text || 'Tool failed'}`. `name` comes from the matching assistant
    tool-call, fallback `tool`. Merge consecutive tool results into one user
    content; append tool-result images as `inlineData` parts at the end of that
    content (after all functionResponse parts). If a tool result immediately
    follows a user content, start a new user content.
  - If the first content is model, prepend `{role:'user',parts:[{text:'.'}]}`.
  - `generationConfig`: temperature if finite; `maxOutputTokens` only when
    requested and model does NOT match `/^gemini-(3|4)/i`; `stopSequences` from
    non-empty stop; never include undefined/empty fields.
  - `tools`: if non-empty → `[{functionDeclarations:[...]}]` with sanitized
    schema, names/descriptions well-formed. Include `parameters` (ensure object
    with `type:'object'`) and accept `parameters` from DSH ToolSchema.
  - Envelope: `{ model, project?, requestType:'agent', requestId:'agent-<uuid>',
    userAgent:'antigravity', request:{ contents, systemInstruction?,
    generationConfig?, tools?, sessionId } }`.
- `sanitizeToolSchema`: allowlist `type, description, enum, items, properties,
  required, anyOf, oneOf, propertyOrdering`; handle `$ref` local refs by
  inlining when possible (bounded depth); rewrite `const` to single-value
  `enum`; drop `$schema`, `additionalProperties`, `title`, `format`, `default`,
  numeric bounds, `allOf`, `not`, etc.; type arrays pick first non-null; keep
  `required` strings; ensure object fallback.
- `parseSseStream`: robust SSE framing per reference; missing blank line at EOF
  flushes pending event; comments ignored; multi-line `data:` joined; skip non-data
  fields. On cancel, cancel reader.
- `GeminiChatStreamTranslator`:
  - Accepts parsed JSON payload objects from SSE (or wrapped `{response}`),
    error payloads (`{error:{...}}` or `{response:{error}}`) throw an
    `UpstreamError` (classify with no HTTP status using `message`/`code`).
  - Unwraps `response`; handles candidates[0].content.parts, finishReason,
    promptFeedback, usageMetadata.
  - Emits block chunks in order: `block-start`, deltas, `block-end`. Text and
    reasoning blocks merge consecutive same-kind parts; switch closes previous.
    Each functionCall part is a separate tool-call block with generated id
    (`part.functionCall.id` or `call_<uuid>`), `tool-call-delta` carrying
    JSON.stringify(args ?? {}), and block-end. Do not emit inlineData as a
    DSH block in chat (ignore it; chat model selection excludes image models).
  - Handle thought parts: `part.thought === true` → reasoning; text part → text.
    `thoughtSignature` may be on any part; record it on the block it belongs to
    (reasoning, text, or tool-call). For a tool-call without signature, store
    `{}` and rely on sentinel at replay.
  - Maintain replay entries one per emitted block in first-seen order; replay
    `{ response: { kind: REPLAY_KIND, version: 1, model }, blocks }`.
  - `finish()` closes open blocks, emits `usage` (when available) then `finish`:
    - tool calls seen → `{kind:'tool-calls'}` (even if finishReason STOP).
    - `MAX_TOKENS` → `{kind:'max-tokens'}`.
    - safety/refusal finish reasons with no content → throw `UpstreamError`
      kind `content` (message "Gemini refused the request..."); with content,
      finish stop.
    - otherwise `stop`.
    - `completed` true only after a finishReason or candidate termination was
      observed. Adapter treats `!completed` at EOF as `STREAM_CLOSED`.
    - usage mapping: `inputTokens = max(0, promptTokenCount - cachedContentTokenCount)`,
      `outputTokens = candidatesTokenCount + thoughtsTokenCount`,
      `cacheReadTokens`, `reasoningTokens`, `totalTokens` when finite.
    - Prompt feedback blockReason with no candidates → throw content.
  - `push()` must tolerate repeated `usageMetadata` / finishReason chunks.
- `extractImageParts(payload)`: unwrap response; iterate parts; skip
  `thought===true`; collect non-thought `inlineData`/`inline_data` (mimeType /
  mime_type, data) into `{mediaType,dataBase64}`; collect text parts into
  `texts`; detect promptFeedback/blockReason or finishReason safety. Ignore
  empty/malformed entries. Deduplicate identical image data.
- `parseQuotaSummary` / `parseModelQuota`: normalize as above; compute
  `usedPercent = remaining == null ? null : round((1 - remaining) * 100, 2)`,
  clamp remaining to [0,1]. Epoch reset times (<= 86_400_000) → null. Missing
  remainingFraction with valid resetTime → remaining 0. Accept wrapped
  `{response:...}`. Return null when no groups/buckets. For model fallback
  synthesize group `{name:'Gemini Models', buckets:[{id:modelId, name:modelId,
  window:'model', remaining, usedPercent, resetAt, disabled:false}]}` and
  de-duplicate model ids.

### `lib/upstream.js`

```js
export class GeminiUpstream {
  constructor({ auth, fetch, version, cachePath, now, baseURLs = {} })
  async init(): Promise<void>                    // load cache.json if present
  async getCatalog({ force = false, signal } = {}): Promise<{
    chat, image, unavailable, fetchedAt?, source: 'live'|'cache'|'fallback', stale: boolean, error?: {code,message}
  }>
  async getQuota({ force = false, signal } = {}): Promise<{
    groups, fetchedAt, source: 'summary'|'models'|'cache', stale: boolean, error?: {code,message}
  } | null>
  async streamChat(envelope, { model, signal }): Promise<Response>
  async generateImages({ prompt, model, referenceImages, aspectRatio, imageSize, sessionId, signal }): Promise<{
    images: Array<{mediaType,dataBase64}>, texts: string[], text: string, model: string
  }>
  async refreshAfterLogin({ signal } = {}): Promise<void>
  clearCache(): void
  dispose(): void
}
```

- `auth` is a `GoogleAuthManager`; `fetch` is the proxy-aware fetch; `version`
  is `ClientVersionTracker`.
- Base URLs: load = prod, onboard = daily, models = prod then daily, quota =
  daily then prod, generation = daily. Allow `baseURLs` override for tests
  (`prodBase`, `dailyBase`).
- `getCatalog`: returns fallback if not logged in (source fallback). Cache fresh
  < CATALOG_TTL_MS → cache. Else fetch; parse; build; save cache; source live.
  On failure: stale cache if present (with error), else fallback with error.
  Errors never throw for this method; abort rethrows.
- `getQuota`: if not logged in return null. Fresh cache → source cache. Else try
  summary; fallback to per-model quota; save cache. On failure: return stale
  cache with error if present, else throw `UpstreamError`. 429/5xx
  `retryAfterMs` preserved.
- `streamChat`: token via auth; POST; on 401 force-refresh token and retry once;
  network errors → `UpstreamError` transport/aborted; non-2xx → classify with
  body/headers. Returns Response for SSE parsing. Request headers include
  `antigravityHeaders(version, {token, accept:'text/event-stream', sessionId})`.
  Generation requests have a 60 s header timeout and a 120 s idle watchdog
  (reset per chunk); both are injected in tests. Every generation controller is
  tracked and aborted by `dispose()`, so a plugin reload cannot leave a stalled
  request or image write behind. Timeouts surface as transport `UpstreamError`
  (DSH retries them under the adapter retry policy).
- `generateImages`: token/retry same; builds envelope via `buildImageEnvelope`;
  POST stream endpoint; if content-type JSON parse single/array payloads, else
  parse SSE; collect with `extractImageParts`; if no images throw UpstreamError
  kind empty/content with text (and validation URL when present). Returns.
- Cache atomic write 0600; tolerate corrupt cache and continue. Single-flight
  refreshes for catalog/quota avoid duplicate upstream calls.
- `refreshAfterLogin`: force catalog and quota concurrently; ignore quota
  errors; save. `index.js` runs this single-flight with a 15 s overall bound so
  a slow/blocked endpoint cannot hang the login response for minutes.

## Host integration contract (lead)

- `index.js`: Config schema (`proxy`, `imageModel`, `imageGenerate`,
  `clientVersion`); instantiate `createGoogleFetch` (mutable runtime for proxy
  preference changes), `ClientVersionTracker`, `AuthStore`,
  `GoogleAuthManager`, `GeminiUpstream`, `UsageStore`, preference store,
  `GeminiAdapter`, `image_generate` tool, routes. Register adapter on `ctx.llm`;
  on auth `onChange` refresh catalog + `adapterHandle.replace(['gemini'])` and
  route auth state; on catalog refresh replace routes and emit update. Optional
  services: `connection`, `tools`, `attachments`. Cleanup effects.
- `lib/adapter.js`: extends DSH `LlmAdapter`; provider `gemini`; listModels from
  catalog chat **only while signed in** (signed out returns `[]`, so the picker
  never offers routes that can only fail with `MISSING_CREDENTIAL`; State still
  exposes the fallback catalog for Settings defaults); resolveModel maps
  context/maxTokens/reasoning; stream resolves auth, attachments, model/effort,
  builds envelope, opens stream, translates SSE, maps errors to `LlmError` via
  `toLlmFailure`, records usage. Before sending images it prepares request
  versions through `readImageRequest`, enforces the inline budget
  (`MAX_INLINE_IMAGE_BYTES`, `MAX_INLINE_IMAGE_COUNT`) and throws
  `LlmError.fromFailure(requestImageBudgetFailure(...))` so DSH's compaction
  image-offload can remove the oldest occurrences and retry.
- `lib/image-tool.js`: `defineTool` image_generate with prompt, model,
  aspectRatio, imageSize, referenceImages; generates via upstream; saves files
  to `$DSH_HOME/plugins/gemini/images`; attaches images via
  `ctx.attachments.saveImage` when available; output includes paths + refs;
  render returns text + image blocks; records image usage. Tool error messages
  name Settings → Gemini and validation URL when present. Reference images use
  request-version encoding when available and share a 12 MB base64 budget.
- `lib/usage.js`: local JSON aggregate (today/last7/last30/total/14-day series)
  with atomic writes.
- `lib/routes.js`: exact `/api/gemini/*` routes and response envelopes.

## Browser API contract (lead ↔ client-dev)

All endpoints are same-origin, cookie-authenticated by DSH, and return
`cache-control: no-store`. Success envelope: `{ ok: true, ... }`. Failure
envelope: `{ ok: false, error: { code: string, message: string } }` with an
appropriate HTTP status (400 validation, 401 not logged in, 429 rate, 502
upstream). The client must always inspect `ok` and show `error.message`.

### `GET /api/gemini/state`

```jsonc
{
  "ok": true,
  "state": {
    "version": "1.0.0",
    "loggedIn": true,
    "account": {
      "email": "user@example.com", "name": "User",
      "tier": "g1-pro-tier", "tierLabel": "Google AI Pro",
      "project": "project-id", "signedInAt": 1766000000000, "expiresAt": 1766003600000
    },
    "login": {
      "pending": false, "authorizeUrl": null, "manualOnly": false,
      "callbackPort": 51121, "startedAt": null, "expiresAt": null, "error": null
    },
    "quota": {
      "available": true, "fetchedAt": 1766000000000, "stale": false, "error": null,
      "groups": [{
        "name": "Gemini Models", "description": "",
        "buckets": [
          { "id": "gemini-weekly", "name": "Weekly limit", "description": "",
            "window": "weekly", "remaining": 0.85, "usedPercent": 15,
            "resetAt": 1766600000000, "disabled": false }
        ]
      }]
    },
    "usage": {
      "today": { "requests": 2, "textRequests": 1, "imageRequests": 1,
                 "inputTokens": 100, "outputTokens": 50, "reasoningTokens": 10, "images": 1 },
      "last7Days": { "requests": 5, "textRequests": 4, "imageRequests": 1,
                     "inputTokens": 1000, "outputTokens": 300, "reasoningTokens": 40, "images": 1 },
      "last30Days": { "requests": 10, "...": "same fields" },
      "total": { "requests": 10, "...": "same fields" },
      "series": [
        { "date": "2026-12-12", "requests": 0, "inputTokens": 0, "outputTokens": 0, "images": 0 }
        // exactly 14 entries, oldest -> newest, ending today (local time)
      ]
    },
    "models": {
      "chat": [{ "id": "gemini-3.1-pro", "name": "Gemini 3.1 Pro",
                 "contextWindow": 1048576, "maxTokens": 65536,
                 "efforts": ["low", "medium", "high"], "defaultEffort": "high" }],
      "image": [{ "id": "gemini-3.1-flash-image", "name": "Gemini 3.1 Flash Image" }],
      "imageModel": "gemini-3.1-flash-image",
      "fetchedAt": 1766000000000, "source": "live"
    },
    "preferences": {
      "proxy": "http://127.0.0.1:7890", "proxySource": "settings",
      "imageModel": "gemini-3.1-flash-image", "imageModelSource": "settings"
    },
    "warnings": []
  }
}
```

- When logged out: `loggedIn:false`, `account:null`, `quota:null`,
  `models.chat` fallback list (still shown as available defaults), `usage`
  still contains local history (or zeroes).
- `quota.error` is a string when a refresh failed; `quota.available` false
  when no quota data could be read. `quota.groups` may be empty.
- `models.source`: `live` | `cache` | `fallback`; `warnings` may include catalog
  or quota refresh failures.
- `login.error` is `{code, message}` or null.

### `POST /api/gemini/login/start`

Request body optional `{ "lang": "zh" | "en" }`. Response:
`{ "ok": true, "authorizeUrl": "https://accounts.google.com/...", "manualOnly": false, "callbackPort": 51121, "expiresAt": 1766000600000, "warning": "..."? }`.
Starting while a flow is pending returns the existing flow. If already logged
in, returns 409 `{ok:false,error:{code:'already_logged_in',...}}`.

### `POST /api/gemini/login/complete`

Request `{ "callback": "http://localhost:51121/oauth-callback?code=...&state=..." }`.
Success `{ "ok": true, "state": <same shape as GET state> }`; failure 400 with
error code/message.

### `POST /api/gemini/login/cancel`

Response `{ "ok": true, "state": ... }`; stops pending listener; does not clear
an existing signed-in session.

### `POST /api/gemini/logout`

Response `{ "ok": true, "warning"?: string }`; local session cleared.

### `POST /api/gemini/quota/refresh`

Response `{ "ok": true, "quota": <state.quota>, "state": ... }`; failure 502/429
with error. Force refreshes quota.

### `POST /api/gemini/models/refresh`

Response `{ "ok": true, "models": <state.models>, "state": ... }`; failure with
error. Force refreshes catalog and re-announces the provider.

### `POST /api/gemini/preferences`

Request `{ "proxy"?: string, "imageModel"?: string }` (either or both; empty
string clears the UI override). Proxy must be `http(s)://host[:port]` with no
path/query/hash, or empty. `imageModel` must be empty or an id from the current
image catalog. Response `{ "ok": true, "preferences": ..., "state": ... }`.
A changed proxy applies to the next upstream request.

## Client contract (client-dev)

`client.js` is a single factory bundle with `inject: ['slots', 'locale']`
(optional services are read with `ctx.get`). It registers:

1. **Settings section** `settings.section` id `gemini`, order 13, label via
   `locale` (`Gemini`), namespace `gemini`. Component uses `props.t`.
   - Header: "简单 Gemini" / "Simple Gemini" / status dot (已登录 / 未登录 / 等待授权).
   - Logged out: explanation with a proxy hint, login button, the local usage
     card when usage exists, and the advanced/preferences card (proxy and image
     model) so a user behind a proxy can configure egress before signing in;
     while pending: waiting state,
     Google sign-in link (`target="_blank" rel="noopener noreferrer"`), manual
     callback `<details>` form (full callback URL + submit), cancel button,
     an error/warning notice, a remote-host manual-callback hint, and the same
     usage/preferences cards when applicable. Auto-open the auth URL with
     `window.open` when available; always render the explicit link as fallback.
   - Logged in: account card (email, tierLabel, project, 退出登录), quota card
     (groups/buckets, used/remaining, reset time, refresh button, last updated,
     stale/error states), local usage card (today/7-day/30-day/total KPIs + a
     compact 14-day bar strip), advanced/preferences card (proxy input, image
     model select, save; explanation of sources and env proxy), and an
     unofficial-integration note. Never display tokens.
   - Loading/error states with retry; all buttons disabled while busy.
   - Poll `GET /api/gemini/state` while a login is pending (about 1.5 s) and
     refresh automatically when the popup callback finishes. Do not leak timers
     on unmount.
2. **Composer quota pill** in `conversation.composer.dock`, id `gemini-quota`,
   order 10, namespace `gemini`, session-bound. Show only when the session's
   current model provider is `gemini` (read `ctx.get('modelDirectories')`,
   `directoryFor(sessionId).load()`; inject receives sessionId). Pill shows
   "Gemini" + up to two window percentages (remaining preferred, labeled) and
   a warning/loading state; clicking opens a trigger-anchored popover (position
   from `getBoundingClientRect`, min margin 12px, fixed/portal to body allowed
   for this overlay) listing all quota groups/buckets, fetched time, refresh
   button and error. Refresh on open (coalesced, max once per ~60 s), poll the
   state about once a minute while the pill is mounted; label percentages as
   remaining. Hide when not logged in or when the model provider changes away.
   Keyboard/outside-click/Escape dismissal.
3. **Inline image toolview** in `tool.call.toolview`, key `image_generate`,
   namespace `gemini`, **without declaring a child slot**. DSH 0.3.0-rc.5's
   built-in `read_image` toolview already owns the single `tool.call.images`
   declaration, and slot core throws when a second registrant declares it;
   declaring it here would break either our registration or `read_image`'s
   depending on load order. Render the prompt title, running text, first error
   line, and for settled success a self-contained inline gallery built from the
   owner's Gateway-authorized `props.loadImage` (loading placeholder, load
   error/retry, click-to-enlarge lightbox with focus save/trap/Escape/restore),
   followed by the saved paths and summary. Show argument chips (model, aspect
   ratio, size), the full model note, and a collapsed full-output disclosure so
   reusable image references and saved paths stay inspectable; parse saved
   paths only from the initial saved-images block, never from model prose.
   Running rows show an indeterminate progress bar with `aria-busy`. A
   host-supplied `props.renderSlot('tool.call.images', …)` may be
   preferred only when actually provided, guarded with a fallback to the local
   gallery. Use only theme tokens and inline CSS; portal overlays to
   `document.body` through the platform `react-dom` entry.
4. Register locale dictionaries for `gemini` with Chinese (`zh`) and English
   (`en`) keys covering every visible string; keep both complete. Section
   label should follow the active locale (use a function or locale binding if
   available; reference passes `label: () => t('nav')`). Avoid reading DOM
   outside the component; no `document.body` writes except overlay portal if
   used. No localStorage/HTML injection. Use `window.open` only for the OAuth
   link.
5. Include a `test/client.test.mjs` using the simple-cursor recording-loader +
   React-shim pattern: verifies factory id, injects, slot registrations,
   rendered logged-out/login/manual states, logged-in quota/usage content,
   badge registration/visibility helpers if feasible, and absence of unsafe
   sinks. Tests must not require a browser or network.

Suggested visual language: match DSH Settings cards and the simple-cursor
settings section (max-width ~680px, 12–13px type, 8–10px radii, subtle borders,
`--dsw-alias-*` tokens with fallbacks). Progress bars: used percent fill; color
brand below 70%, warn 70–89%, error >= 90%; disabled bucket muted.

## Local usage semantics

- Text: after a successful stream completes, add 1 request, tokens from usage
  chunk (input/output/reasoning), per model. Day bucket by local date.
- Image: after successful generation, add 1 image request and N images.
- `snapshot(now)` returns today, last 7 days (inclusive today), last 30 days
  (inclusive today), total, and 14 daily series entries oldest→newest. Empty
  days are zero entries. `requests = textRequests + imageRequests`.
- Store only these aggregates: no prompts, messages, image data, tokens or
  credentials. Prune days older than 180 days on save.

## Test expectations

- `npm run check` passes offline with no network and no DSH process.
- Core tests use injected fake fetch and temp dirs. Cover OAuth URL/PKCE/state,
  token exchange/refresh, login callback/manual completion, catalog grouping
  and fallback, quota parsing (summary + fallback), body building (system,
  images, tools, tool results, signatures, maxTokens omission), SSE framing,
  stream translation, image extraction, error classification.
- Host tests mount `apply()` with a fake Cordis context (fake `llm`, `tools`,
  `connection.fetch`, optional `attachments`), mock global fetch, and verify
  adapter registration, tool registration, routes, login completion, state
  redaction, stream/normalized errors, image tool output, usage recording,
  refresh-race isolation, signed-out model hiding, proxy credential rejection,
  image offload budget, and generation timeout/idle/dispose cancellation.
- Client tests additionally cover signed-out preferences and usage, quota error
  wording, remaining-percentage pill labels, remote-host callback hint,
  toolview argument chips/full output/path parsing, progress state, and
  lightbox focus/Escape/restore behavior.
- Client tests use the recording loader; no browser.
- Live Google login and real quota/text/image calls are **unverified** until a
  human signs in and confirms in the running DSH page; report truthfully.

## Verification checklist (lead)

1. `npm install` in `gemini/` (host peers at `0.3.0-rc.5`).
2. `npm run check`; syntax, unit, pack.
3. `plugin_manager install_bundle` with absolute path; expect
   `application: applied`, warnings empty; verify profile `package.json`
   (`dsh.profile.bundles`, `link:`) and `list_plugins` row active.
4. `cordis_inspect`: `Slots.listSubTree` shows `settings.section` id `gemini`,
   `conversation.composer.dock` id `gemini-quota`, `tool.call.toolview` key
   `image_generate`; `Tool.listTools` includes `image_generate`; `Config` row
   schema matches. `Client` HMR reloads client.js (verify page URL after
   refresh); no browser screenshot control exists here — report visual limits.
5. Run an offline-host integration script or unit tests for actual HTTP routes;
   live OAuth requires the user.
6. UX review via a subagent (discoverability, flow, feedback, consistency),
   apply fixes; then final report with what is verified vs. pending.
