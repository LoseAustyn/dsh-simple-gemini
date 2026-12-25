# Simple Gemini（简单 Gemini）

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Supported DSH versions: 0.3.0-rc.5+](https://img.shields.io/badge/DSH-0.3.0--rc.5%2B-4d6bfe)](https://www.npmjs.com/package/@deepseek-ai/dsh?activeTab=versions)

[简体中文](README.md)

> **Unofficial integration — read this first.** This plugin is not a Google product and is not affiliated with, endorsed by, or maintained by Google. It reuses the public OAuth client embedded in Google's Antigravity desktop app and the `v1internal` (Antigravity / Code Assist) endpoints rather than a Google-sanctioned third-party API. It requires an eligible Google AI Pro / AI Ultra (or other entitled) subscription account. Google may change or restrict this surface at any time, and using a personal subscription account against it may carry account-risk or Terms of Service consequences; evaluate and use it only with your own entitled account and in compliance with Google's terms.

Simple Gemini (简单 Gemini) is a Google Gemini subscription plugin for DSH (package `dsh-plugin-gemini`, bundle row `gemini`). After you sign in with Google OAuth, the plugin connects your subscribed Gemini to DSH:

- **Native `gemini` provider** — lists the `gemini-*` models visible to your account in the model selector, with streaming text and thoughts, per-model reasoning effort groups, function/tool calls (including multi-turn round trips and tool results), image input, and Gemini 3+ thought-signature replay for tool calls.
- **`image_generate` tool** — calls Gemini image models through the same OAuth subscription, supporting reference-image editing, aspect ratios, and resolution tiers; results are saved to the local plugin data directory, attached to the conversation, and rendered inline in the tool card.
- **Quota, local usage, and preferences** — **More → Settings → Gemini** shows account details, subscription quota groups, local usage, and advanced settings (proxy, image generation model); the proxy can be configured before sign-in, and local usage history is retained after sign-out. Sessions using a Gemini model show a quota pill in the composer area that expands to all quota groups and can refresh.
- **Account and session storage** — the OAuth session lives in `$DSH_HOME/plugins/gemini/auth.json` (`~/.dsh/plugins/gemini/auth.json` when `DSH_HOME` is unset; mode `0600`), never in profile configuration and never sent back to the browser.

## Requirements

- DSH `^0.3.0-rc.5` and Node.js `^24.22.3 || >=26.13.1` (see `engines` in `package.json`). The plugin targets the DSH Web profile; its development and verification baseline is DSH `0.3.0-rc.5` and Node `26.15.0`.
- A Google account entitled to Gemini (Google AI Pro / AI Ultra or another eligible subscription; available models and quota depend on your entitlement).
- A browser that can reach the Google sign-in page and complete consent. The default OAuth callback listens on local `127.0.0.1:51121`; if the port is busy or the browser cannot reach loopback, you must paste the callback URL manually (a browser sign-in is still required).
- Runtime dependencies `undici` and `@deepseek-ai/schemastery`, plus host peer dependencies (`@deepseek-ai/dsh-home-paths`, `@deepseek-ai/dsh-llm`, `@deepseek-ai/dsh-tools`). Run `npm install` before first use.
- Host capabilities: `llm` is required; `connection` powers the Settings page, quota pill, and `/api/gemini/*` routes; `tools` registers `image_generate`; `attachments` supports image input and attaching generated images to the conversation. Without these optional services, the matching capability is unavailable or fails with a clear error.

## Installation

Repository: [LoseAustyn/dsh-simple-gemini](https://github.com/LoseAustyn/dsh-simple-gemini). Clone it and install dependencies (or run `npm install` in an existing local plugin directory):

```sh
git clone https://github.com/LoseAustyn/dsh-simple-gemini.git
cd dsh-simple-gemini
npm install
```

If the default npm registry has not yet synced the DSH `0.3.0-rc.5` packages this plugin uses, install from a mirror instead: `npm install --registry=https://registry.npmmirror.com`.

If your profile links the local directory via `link:`, DSH uses the plugin directory's own `node_modules`, so dependencies must be installed first.

Then add the local directory to DSH by any one of these methods:

- **DSH Web Plugins page**: open **Plugins → Add plugin**, choose **Local directory**, and point it at this plugin directory. When the running profile has HMR enabled, installation recomposes and takes effect immediately.
- **Command line**: run the command below, then restart DSH once so the running process loads the new plugin:
  ```sh
  dsh plugin --profile web add /absolute/path/to/dsh-simple-gemini
  ```
- **Through a DSH agent**: call `plugin_manager` `install_bundle` with the absolute local directory path as `target`.

Installation is successful when the result is `application=applied` with `warnings=[]`. With a local-directory install, changes to `client.js`, `locale/*.json`, or `icon.svg` appear after a page refresh; changes to host files (`index.js`, `lib/*`) require recomposition (for example removing and reinstalling the same directory, or calling `set_plugin`) or a DSH restart.

## Usage

### Sign in with Google

1. Open **More → Settings → Gemini** in DSH Web.
2. Click **Sign in with Google**. The plugin creates a Google authorization URL with PKCE and `state` and tries to open it in a new tab; if the popup is blocked, the page keeps a clickable **Open Google sign-in page** link.
3. After you approve on Google's consent screen, the browser is redirected to `http://localhost:51121/oauth-callback`; the local listener exchanges the code for tokens, reads your account info, and runs Code Assist registration (onboarding a project when necessary). The Settings page then switches to the signed-in state and refreshes the model catalog and quota automatically.
4. **Manual callback fallback**: when port `51121` is busy or cannot be bound, or the browser cannot reach the DSH host's loopback address (for example, DSH runs on a remote host), the automatic callback is unavailable or never reaches the host; use the manual path. After approving on Google, the browser's address bar stops at a `http://localhost:51121/oauth-callback?code=...&state=...` URL (the page may fail to load; that is fine). Expand **Callback failed? Paste the callback URL manually**, paste the **complete URL** into **Callback URL**, and click **Complete sign-in**. A sign-in attempt expires after 10 minutes and can be cancelled with **Cancel sign-in** at any time; cancelling does not end an existing signed-in session.
5. Once signed in, the **Google account** card shows your email, subscription tier (such as Google AI Pro / Google AI Ultra), and project. If Google permanently rejects a token refresh (for example, the grant was revoked), the plugin clears the local session and prompts you to sign in again.

If the browser cannot reach Google (for example, this network requires a proxy), save a proxy under **Advanced** on the Settings page first, then return to the login card and sign in; while authorization is pending on a remote DSH host, the page also prompts you to expand the manual callback form.

One DSH instance maintains one Google account at a time. To switch accounts, sign out first and then sign in again.

### Choose a model and chat

After sign-in, the model selector shows a **Gemini** provider and the `gemini-*` models in your account catalog:

- **Model catalog** — fetched from `fetchAvailableModels` after sign-in; only `gemini-*` models are published, and internal ids such as `chat_*` and `tab_*` plus disabled models are hidden. Before sign-in the model picker does not show the Gemini provider; it appears after successful sign-in. The catalog is cached for 10 minutes and loads with the Settings page state. When fetching fails, a built-in fallback list is used (Settings also uses it for default image models).
- **Reasoning effort** — Antigravity advertises variants as `<model>-<effort>` (`minimal`, `low`, `medium`, `high`, `xhigh`, `max`). A model family is collapsed into one entry that exposes the effort levels the model actually offers; the default prefers `high`, then `medium`, `low`, `xhigh`, `max`, `minimal`.
- **Text and thoughts** — streams text and reasoning content and reports input, output, and reasoning tokens through DSH usage fields.
- **Tool calls** — declares DSH tools as Gemini `functionDeclarations`, supports multi-turn tool round trips, and stores and replays the thought signatures Gemini 3+ requires for tool calls.
- **Image input** — image-bearing messages are read through the host `attachments` service and sent as `inlineData`; requests containing images fail explicitly when `attachments` is missing.
- **Output limit** — Antigravity rejects `maxOutputTokens` for Gemini 3/4, so the plugin omits that field for `gemini-3*` and `gemini-4*` models.

### Generate and edit images

The `image_generate` tool is enabled by default (set `imageGenerate: false` to disable it). Describe the image you want in conversation and the model calls the tool:

- `prompt` (required) — what the image should show, or the intended edit for reference images.
- `referenceImages` (optional) — 1–5 complete DSH image references for editing or as source images, taken from `read_image` results or earlier `image_generate.images`. Import local files with `read_image` first; file paths and URLs are not accepted directly.
- `model` (optional) — image model id, which must be in the current image catalog; omit it to use the default image model.
- `aspectRatio` (optional) — `1:1`, `2:3`, `3:2`, `3:4`, `4:3`, `4:5`, `5:4`, `9:16`, `16:9`, `21:9`.
- `imageSize` (optional) — `1K`, `2K`, `4K`; higher tiers may consume more quota.

Generated images are saved under `$DSH_HOME/plugins/gemini/images/` and attached to the current conversation; the tool card shows model/aspect/size chips, generation progress, a click-to-enlarge inline gallery, saved paths, and the full model note, and its collapsible **Full output** section contains copyable reusable image-reference JSON plus the full text. Some accounts receive `403 VALIDATION_REQUIRED` for `gemini-3-pro-image`: the error includes a Google validation URL; complete that verification or switch to the default `gemini-3.1-flash-image`.

### Quota, local usage, and preferences

**More → Settings → Gemini** provides the following cards; the Google account and subscription quota appear after sign-in, while local usage and Advanced settings (including the proxy) are also available before sign-in, and the card order changes with sign-in state:

- **Signed out**: login card (with the hint "Can't reach Google? Configure a proxy below first.") → **Advanced** → **Local usage** (only when local history exists) → unofficial-integration note.
- **Authorization pending**: pending card (with the hint "If DSH runs on a remote host, the browser cannot complete the callback automatically; expand the manual callback form below.") → **Advanced** → **Local usage** (when history exists) → note.
- **Signed in**: **Google account** → **Subscription quota** → **Local usage** → **Advanced** → note.

Card contents:

- **Google account** (signed in) — email, subscription tier, project, and **Sign out**.
- **Subscription quota** (signed in) — quota buckets from the account grouped as returned (for example, weekly, 5-hour, or per-model limits), with remaining/used percentages, reset times, and disabled states; supports manual refresh with **Refresh quota**, last-updated time, and stale-cache notices. When the first read fails with no cache, it shows **Loading quota failed**; when a refresh fails while cached data exists, the cache stays and it shows **Refreshing quota failed**.
- **Local usage** — today, last 7 days, last 30 days, and total requests, tokens, and images, plus a 14-day bar strip. The numbers come from the plugin's own `usage.json` and do not match Google Console or billing; signing out does not clear history, and it is shown while signed out or pending when history exists.
- **Advanced** (available before and after sign-in) — set the proxy URL and image generation model; click **Save settings** to apply on the next upstream request, or **Clear overrides** to restore default sources. The proxy can be configured before signing in (the login card points this out), and while signed out the image-model dropdown comes from the fallback image-model list.

Sessions using a Gemini model show a **Gemini quota pill** in the composer area, displaying up to two quota-window remaining percentages (for example, `5h 73% left`, `Wk 82% left`). Click it to expand all quota groups, refresh time, and errors, and to refresh manually in the popover. The pill appears only while the session's current model provider is `gemini`, and hides when signed out or after switching away from a Gemini model. Quota is cached for 2 minutes; refresh-on-open is coalesced (at most once per ~60 seconds), and the mounted pill polls about once a minute.

### Sign out

Click sign out in **More → Settings → Gemini**. The local session is cleared immediately, and the plugin makes a best-effort call to Google's revocation endpoint for the refresh token. If revocation fails, a notice is shown, but you are still signed out locally, and the browser never receives any token. Local usage history is retained; the Settings page keeps showing **Local usage** (when history exists), **Advanced**, and the integration note. After sign-out the model picker no longer shows Gemini; a session that still has a Gemini model selected receives a sign-in prompt on its next request.

## Configuration

Every setting is optional. To configure the plugin through the profile, override the row by id in the profile's `cordis.patch.yml` (the default Web profile is `~/.dsh/profiles/web/cordis.patch.yml`). A `config` block replaces the row's config wholesale instead of merging, so restate every field you want to keep:

```yaml
- id: gemini
  name: dsh-plugin-gemini
  config:
    proxy: http://127.0.0.1:7890
    imageModel: gemini-3.1-flash-image
    imageGenerate: true
    clientVersion: 2.40.0
```

| Field | Type | Default | Meaning |
|---|---|---|---|
| `proxy` | string | `""` | Outbound HTTP(S) proxy URL (`http://` or `https://`, for example `http://127.0.0.1:7890`), without path, query, fragment, username, or password. Used only for this plugin's Google requests. |
| `imageModel` | string | `""` | Default image model id; empty follows the account catalog default (prefers `gemini-3.1-flash-image`, otherwise the first image model). An id absent from the current catalog falls back to the catalog default; saving in Settings validates that the id exists. |
| `imageGenerate` | boolean | `true` | Whether to register the `image_generate` tool. Setting `false` removes the tool while leaving the text provider and quota UI active. |
| `clientVersion` | string | `""` | Overrides the Antigravity client version used in request headers; empty tracks the public updater manifest (refreshed at most every 6 hours) and falls back to `2.40.0` when the manifest cannot be read. |

**Preference precedence**:

- **Proxy** — proxy saved in **More → Settings → Gemini** > profile `config.proxy` > environment `HTTPS_PROXY` (or `https_proxy`) > `HTTP_PROXY` (or `http_proxy`) > `ALL_PROXY` (or `all_proxy`) > direct; environment proxies also honor `NO_PROXY` (or `no_proxy`). Settings shows the active proxy source and whether an environment proxy is detected; the environment proxy URL itself is never echoed to the browser. Configure authenticated proxies through the environment variables: Settings and `config.proxy` reject URLs with credentials so they never enter browser state or the page.
- **Image model** — image model saved in **More → Settings → Gemini** > profile `config.imageModel` > account catalog default. Saving in Settings rejects ids that are not in the current image catalog; an empty value clears the UI override.
- **UI preferences storage** — the `{proxy, imageModel}` overrides saved in **Advanced** live in `$DSH_HOME/plugins/gemini/preferences.json` and never rewrite the profile's `cordis.patch.yml`.
- A proxy change applies to the next upstream request; an image model change applies immediately to subsequent `image_generate` calls.
- An invalid proxy in config fails activation; Settings also rejects invalid or credentialed proxy values.

## Storage and privacy

### Data location

`$DSH_HOME` defaults to `~/.dsh` when unset. Plugin data lives under `$DSH_HOME/plugins/gemini/`:

| Path | Content | Mode |
|---|---|---|
| `auth.json` | OAuth session: access token, refresh token, expiry, account email/name, project, subscription tier, sign-in time | `0600` |
| `cache.json` | Latest model catalog (raw entries and fetch time) and quota snapshot (normalized groups and fetch time) | `0600` |
| `usage.json` | Local aggregate usage: per-local-day request counts, text/image request counts, input/output/reasoning tokens, and image count | `0600` |
| `preferences.json` | `{proxy, imageModel}` overrides saved from Settings | `0600` |
| `images/` | Image files saved by `image_generate` | — |
| `models.json` | Reserved; unused in this version | — |

All JSON writes go through a temporary file in the same directory followed by an atomic `rename`; `auth.json`, `cache.json`, `usage.json`, and `preferences.json` are created and written with mode `0600`.

### Privacy and security boundaries

- **Tokens stay on the host** — OAuth access and refresh tokens are read only by the Node side and used for Google requests. `/api/gemini/*` returns only account display fields, normalized quota/usage numbers, catalog data, and preference sources; it never returns tokens, the client secret, or raw upstream authorization headers, and upstream errors are redacted before reaching the browser.
- **Browser routes reuse host authentication** — every `/api/gemini/*` route is registered as an exact path through `ctx.connection.fetch.register`, inheriting DSH origin checks, cookie authentication, and owner authorization; responses carry `cache-control: no-store`. The plugin neither implements its own auth nor registers bare `webServer` routes.
- **Loopback-only login callback** — the OAuth callback listener binds only `127.0.0.1:51121`, and sign-in attempts expire after 10 minutes. Both the automatic and manual callbacks validate `state` and PKCE; failures never establish a session.
- **No credentials in configuration** — tokens are never written to `cordis.patch.yml` or profile settings. The OAuth client secret is the public value embedded in Antigravity's desktop client (not confidential) and is stored base64-encoded in source only to avoid push-protection false positives; your refresh token is still treated as a secret.
- **Local usage contains no content** — `usage.json` stores only aggregate counts, never prompts, replies, messages, image data, or credentials; per-day entries older than 180 days are pruned on save.
- **Single proxy-aware transport** — every Google request (sign-in, token refresh, catalog, quota, text, images) uses the same proxy-aware fetch and follows the proxy precedence above; it never bypasses the configured proxy.
- **Google scopes and request identity** — sign-in requests the scopes Antigravity needs through Google's consent screen (`cloud-platform`, `userinfo.email`, `userinfo.profile`, `cclog`, `experimentsandconfigs`). Requests carry Antigravity's own User-Agent and `X-Client-*` headers (a requirement of that surface), so DSH attribution cannot be added to them.
- **No third-party telemetry** — the plugin makes no requests beyond Google endpoints and the Antigravity version manifest, and includes no telemetry or analytics reporting.
- **Local files** — generated images under `images/` stay on this machine and are referenced by conversation attachments; the directory holding `auth.json` should be accessible only to your user. If several people share one DSH data directory, treat it as sharing one Google account connection.
- **Sign-out and revocation** — signing out clears the local session and makes a best-effort refresh-token revocation; to disconnect completely, also remove this app's grant from your Google Account's third-party connections.

## Limitations and known issues

- **Unofficial surface and account risk** — reusing Antigravity's public OAuth client and `v1internal` endpoints is not supported by Google. Google may change, restrict, or shut down the surface or client version, breaking sign-in, quota, or requests, and accounts may be rate-limited or restricted. Use it only with your own entitled subscription account and at your own discretion.
- **Subscription entitlement** — you need a Google account entitled to Gemini (Google AI Pro / AI Ultra or another eligible subscription); available models, quota, and image models depend on your entitlement.
- **Single account** — one DSH instance keeps one OAuth session at a time; switching accounts requires signing out and signing in again.
- **Sign-in constraints** — sign-in starts only from **Settings → Gemini** in DSH Web, and there is no pure headless/CLI OAuth flow. The redirect is fixed to `http://localhost:51121/oauth-callback`; when the port is busy or loopback is unreachable, you must paste the callback URL manually. Remote deployments still require a user browser to complete Google sign-in.
- **Pro image model validation** — some accounts receive `403 VALIDATION_REQUIRED` for `gemini-3-pro-image`; complete the Google validation link from the error or use the default `gemini-3.1-flash-image`.
- **Model scope** — after sign-in, only `gemini-*` models in the account catalog are published; non-Gemini models, internal ids, and disabled models are hidden. Before sign-in the picker does not show Gemini; a built-in fallback list is used when the catalog cannot be fetched.
- **Gemini 3/4 output limit** — `gemini-3*`/`gemini-4*` requests omit `maxOutputTokens` (Antigravity rejects that field), so DSH's maximum-output-token setting does not apply to those models.
- **Image generation** — up to 5 reference images, and only the aspect ratios and sizes listed by the tool; higher resolution tiers may consume more quota, and safety filtering or refusal returns an error. Generated images are kept locally and are not deleted automatically; you can clean `$DSH_HOME/plugins/gemini/images/` manually.
- **Timeouts and image budget** — chat and image requests wait at most 60 seconds for response headers; a stream silent for more than 120 seconds is aborted with an error, and in-flight generations are aborted when the plugin unloads or reloads. Image input is checked against an inline budget (about 15 MB base64 and at most 20 images): exceeding it returns DSH's `IMAGE_OFFLOAD_REQUIRED`, letting DSH's image-offload machinery remove the oldest images and retry. Reference images in one `image_generate` call share a 12 MB base64 budget; exceeding it asks you to use fewer or smaller images.
- **Quota and usage semantics** — quota group and window names come from Google's API and may be empty or differ from Google Console; when the quota API fails, the UI shows the latest cached snapshot (if any) marked stale, or an error. Local usage counts only requests handled by this plugin and is not a Google bill.
- **Host capability dependencies** — without `connection`, the Settings page, quota pill, and sign-in/quota APIs are unavailable; without `tools`, `image_generate` is not registered; without `attachments`, image-bearing requests fail and generated images cannot be attached inline.
- **Client version and proxy** — the Antigravity version in request headers tracks the public updater manifest by default; if upstream rejects an old version, override it with `clientVersion`. Only HTTP(S) proxies are supported; SOCKS is not. Configure authenticated proxies through environment variables (see above).
- **Error language** — system errors returned by the host or Google upstream are shown in English as returned, usually with a suggested fix (such as signing in again in Settings → Gemini, verifying your Google account, or switching image models).
- **No live-account verification yet** — see the next section.

## Verification status

At the time `1.0.0` was delivered:

- **Offline checks** — `npm run check` (syntax check + 157 offline tests) passes, and `npm pack --dry-run` lists the complete 26-file package. All tests use injected fake fetch, fake clocks, and temporary directories; they never contact Google and do not require a running DSH.
- **Dependency installation** — in a temporary copy, `npm install --registry=https://registry.npmmirror.com` resolved and installed `@deepseek-ai/dsh-llm`, `@deepseek-ai/dsh-tools`, `@deepseek-ai/dsh-home-paths` (all `0.3.0-rc.5`), `@deepseek-ai/schemastery`, and `undici`.
- **Installation and live mounting** — after a clean `remove_bundle` → `install_bundle`, the plugin is installed into the current DSH Web profile (`link:` to the plugin directory, recorded in `dsh.profile.bundles`), returning `application: applied` with `warnings: []`. `list_plugins` shows `include:gemini` active, and its Config schema includes `proxy`, `imageModel`, `imageGenerate`, and `clientVersion`. `cordis_inspect` confirms `settings.section` (occupant `gemini`, order 13), `conversation.composer.dock` (occupant `gemini-quota`, order 10), and `tool.call.toolview` (key `image_generate`) are active; the single `tool.call.images` child is still owned by built-in `read_image`. `image_generate` appears in the session tool list and `include:image-offload` is active; an unauthenticated `GET /api/gemini/state` returns HTTP 401.
- **Review and regression** — independent read-only UX and code/security reviews were completed; high- and medium-priority issues (OAuth refresh race, generation timeouts/cancellation, image budget, proxy-credential exposure, signed-out Settings access, tool-view and accessibility gaps, and related items) were fixed and recorded under “Fixes and review improvements” in the CHANGELOG, followed by a full offline regression; a few low-priority suggestions remain as future improvements. The reviews found no Critical issue blocking delivery.
- **Pending live-account verification** — Google OAuth sign-in and manual callback, Code Assist registration, quota queries, the live model catalog, streaming text/thoughts/tool calls, image input, `image_generate` (including reference-image editing), the quota pill, and inline image display have not yet been verified with a real subscription account; the user needs to confirm them after signing in to a running DSH Web session.
- **Pending manual confirmation** — visual and interaction checks for the Settings page, quota pill, and inline gallery in light/dark themes and at narrow widths, plus rendering of the plugin page's title, description, and icon. This environment has no browser screenshot control, so only resources, copy, and live slot registration were checked; no screenshot-level visual acceptance was performed.

## Development

| Path | Purpose |
|---|---|
| `index.js` | Host entry: config schema, `gemini` adapter registration, `image_generate` tool registration, `/api/gemini/*` routes, resource cleanup |
| `lib/constants.js` | Identifiers, OAuth client and endpoints, cache/login timeouts, fallback models, image parameters |
| `lib/protocol.js` | Pure protocol: catalog grouping, request body building, SSE parsing, stream translation, image extraction, quota normalization, tool-schema sanitization |
| `lib/errors.js` | Upstream error classification, redaction, and DSH `LlmError` mapping |
| `lib/http.js` | Proxy-aware Google fetch and Antigravity request headers |
| `lib/version.js` | Antigravity client-version tracking (updater manifest and fallback) |
| `lib/auth-store.js`, `lib/google-auth.js` | Atomic `auth.json` store; OAuth PKCE sign-in, callback, refresh, sign-out, and safe state |
| `lib/upstream.js` | Catalog, quota, streaming chat, and image generation upstream calls and caching |
| `lib/adapter.js` | DSH `LlmAdapter`: `gemini` provider, model resolution, streaming response mapping |
| `lib/image-tool.js` | `image_generate` tool definition, reference-image resolution, image saving, attachment submission |
| `lib/usage.js` | Local usage aggregate store and snapshot |
| `lib/state.js`, `lib/routes.js`, `lib/preferences.js` | Browser-safe state composition, `/api/gemini/*` routes, UI preference store and precedence |
| `client.js` | Browser side: Settings page, quota pill, `image_generate` inline view, Chinese/English dictionaries |
| `locale/*.json` | Plugin detail page title and description |
| `cordis.patch.yml` | Bundle self-activation row (`id: gemini`) |
| `test/*.test.mjs` | Offline unit tests built on `node:test` |
| `docs/ARCHITECTURE.md` | Design record and integration contract (authoritative spec; available in the local directory, not included in the npm package currently) |

Common checks:

```sh
npm install          # first-time install for undici, schemastery, and host peer dependencies
npm run check        # syntax check + all offline unit tests
npm test             # offline unit tests only (test/*.test.mjs)
npm run check:syntax # node --check syntax check only
npm run check:pack   # npm pack --dry-run package file list check
```

Unit tests use injected fake fetch and temporary directories, run completely offline, never contact Google, do not require a running DSH, and need no browser. Coverage includes protocol and catalog, OAuth and token refresh, quota parsing, request bodies and SSE translation, error classification, host routes and tools, and browser-side rendering.

Local development tips:

- After changing `client.js`, `locale/*.json`, or `icon.svg`, refresh the browser page (hard-refresh if the browser caches the old copy).
- After changing `index.js` or `lib/*`, the running DSH still holds the old modules; recompose the plugin (for example `remove_bundle` → `install_bundle`, or `set_plugin` on the enabled row) or restart DSH.
- After changing `package.json`, `cordis.patch.yml`, or `dsh.client.inject`, reinstall or restart and check that installation returns `application=applied` with `warnings=[]`.
- See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for architecture details, the integration contract, and the verification checklist.

## Credits and notices

The OAuth flow, Antigravity request shapes, quota endpoints, and error handling in this plugin draw on the public implementations and experience of these open-source projects. Thanks to their authors:

- [V1ki/dsh-plugin-subscriptions](https://github.com/V1ki/dsh-plugin-subscriptions)
- [hyqhyq3/dsh-gemini-oauth-bridge](https://github.com/hyqhyq3/dsh-gemini-oauth-bridge)
- [router-for-me/CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)

This plugin is not affiliated with, endorsed by, or acting on behalf of those projects, DeepSeek, or Google. Google, Gemini, Antigravity, and related names and marks belong to Google LLC; DeepSeek and its marks belong to their respective owner. The plugin mentions these names only to describe compatibility targets and implies no association or authorization. The icon is an original derivative design: a minimal ocean wave and a four-point sparkle pay homage to DeepSeek's deep-sea/whale motif and Gemini's sparkle without reusing either official logo's paths or assets; the related names and marks remain the property of their respective owners. This project is intended for personal use in your own DSH environment; comply with Google's Terms of Service and do not share or resell a personal subscription.

## License

MIT — see [LICENSE](LICENSE).
