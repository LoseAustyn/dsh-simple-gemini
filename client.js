/**
 * Browser half of dsh-plugin-gemini.
 *
 * Three surfaces, one module-loader factory:
 *  1. Settings → Gemini (`settings.section`, id `gemini`): Google sign-in and
 *     manual callback fallback, account and quota cards, local usage totals,
 *     proxy/image-model preferences, and the unofficial-integration note.
 *  2. Composer quota pill (`conversation.composer.dock`, id `gemini-quota`):
 *     visible only for sessions whose current model provider is `gemini`; the
 *     trigger-anchored popover lists every quota group.
 *  3. Inline `image_generate` toolview (`tool.call.toolview`, key
 *     `image_generate`): prompt title, running/error states, a self-contained
 *     gallery over the owner's Gateway-authorized `loadImage`, and saved paths.
 *
 * The Host routes own OAuth, tokens, upstream traffic, and all redaction: this
 * file never sees a token and every /api/gemini/* call inspects `ok` and shows
 * `error.message`. Theme colors come exclusively from `--dsw-alias-*` tokens.
 */

window.__ModuleLoader__.load({
  id: 'dsh-plugin-gemini',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const Fragment = React.Fragment ?? Symbol('fragment')
    const { useCallback, useEffect, useId, useRef, useState } = React
    const useLayoutEffect = React.useLayoutEffect ?? React.useEffect ?? (() => {})

    // The popover must escape the composer seat (`will-change: transform`
    // makes it the containing block for fixed descendants), so it portals to
    // document.body through the platform module table's react-dom.
    let createPortal
    try {
      const reactDom = require('react-dom')
      if (reactDom !== null && typeof reactDom === 'object' && typeof reactDom.createPortal === 'function') {
        createPortal = reactDom.createPortal
      }
    } catch {
      createPortal = undefined
    }

    /** Locale namespace owned by this plugin. */
    const NS = 'gemini'
    /** Provider route whose sessions show the composer pill. */
    const PROVIDER_ID = 'gemini'
    /** Canonical image tool name; keys the `tool.call.toolview` slot. */
    const IMAGE_TOOL_NAME = 'image_generate'
    /** Settings nav placement: right after the Models page (models is 10). */
    const SETTINGS_ORDER = 13
    /** Composer dock placement: beside the shipped stats pills. */
    const BADGE_ORDER = 10
    /** Login state polling cadence while an authorization flow is pending. */
    const PENDING_POLL_MS = 1500
    /** Quota poll cadence for a visible Gemini composer pill. */
    const BADGE_POLL_MS = 60_000
    /** Minimum interval between automatic forced quota refreshes. */
    const FORCE_COOLDOWN_MS = 60_000
    /** Gap between the pill trigger and its popover. */
    const POPOVER_GAP = 8
    /** Minimum clearance between the popover and every viewport edge. */
    const POPOVER_MARGIN = 12
    /** Maximum prompt characters in the toolview title. */
    const PROMPT_MAX = 80
    /** Number of daily bars in the local usage strip. */
    const SERIES_DAYS = 14

    const ROUTES = Object.freeze({
      state: '/api/gemini/state',
      loginStart: '/api/gemini/login/start',
      loginComplete: '/api/gemini/login/complete',
      loginCancel: '/api/gemini/login/cancel',
      logout: '/api/gemini/logout',
      quotaRefresh: '/api/gemini/quota/refresh',
      preferences: '/api/gemini/preferences',
    })

    const ZH = {
      // Header and shared chrome.
      nav: 'Gemini',
      pageTitle: '简单 Gemini',
      pageSubtitle: '使用 Google 账号在 DSH 中调用 Gemini 文本与图像生成。',
      stateLoading: '正在读取状态…',
      stateUnknown: '状态未知',
      stateLoggedIn: '已登录',
      stateLoggedOut: '未登录',
      statePending: '等待授权',
      loading: '正在读取 Gemini 状态…',
      loadFailed: '读取 Gemini 状态失败：{message}',
      retry: '重试',
      unknownError: '未知错误',
      errorInvalidResponse: '服务器返回了无法识别的响应。',
      errorNoFetch: '当前环境无法发起网络请求。',
      versionLine: '插件版本 {version}',

      // Sign-in and manual callback.
      loginTitle: '连接 Google 账号',
      loginExplain: '连接后，DSH 会列出 Gemini 模型，并让 image_generate 使用你的 Google AI 订阅额度。',
      loginProxyHint: '无法访问 Google？请先在下方配置代理。',
      loginButton: '使用 Google 登录',
      loginStarting: '正在准备登录…',
      loginPendingTitle: '在浏览器中完成 Google 授权',
      loginPendingHint: '授权完成后此页面会自动更新。若没有自动打开登录窗口，请使用下方链接。',
      loginRemoteHint: '若 DSH 运行在远程主机，浏览器无法自动回调；请展开下方手动回调。',
      loginOpenLink: '打开 Google 登录页面',
      loginPendingMissingLink: '未取得授权链接，请取消后重新开始登录。',
      loginPendingExpires: '授权有效期至 {time}。',
      loginPendingEnded: '本次授权已结束，请重新开始登录。',
      loginManualToggle: '无法自动回调？手动粘贴回调链接',
      loginManualLabel: '回调链接',
      loginManualPlaceholder: 'http://localhost:51121/oauth-callback?code=…&state=…',
      loginManualHint: '完成 Google 登录后，复制浏览器地址栏中的完整链接（以 http://localhost:{port}/oauth-callback 开头）。',
      loginManualSubmit: '完成登录',
      loginManualSubmitting: '正在验证…',
      loginManualEmpty: '请粘贴完整的回调链接。',
      loginCancel: '取消登录',
      loginCancelling: '正在取消…',
      loginManualOnly: '本地回调端口 {port} 被占用，自动回调不可用。请在登录后把完整回调链接粘贴到下方。',
      loginError: '登录未完成：{message}',
      loginStartFailed: '无法开始登录：{message}',
      loginCompleteFailed: '完成登录失败：{message}',
      loginCancelFailed: '取消登录失败：{message}',
      loginAlreadySignedIn: '已经登录了 Google 账号。',
      loginCancelled: '已取消登录。',
      signedInNotice: '已登录 Google 账号。',
      logoutDone: '已退出登录。',
      logoutWarning: '已在本机退出登录，但撤销 Google 授权时出错：{message}',
      logoutFailed: '退出登录失败：{message}',
      logoutReloadFailed: '已退出登录，但刷新页面状态失败：{message}',

      // Account card.
      accountTitle: 'Google 账号',
      accountEmail: '邮箱',
      accountTier: '订阅',
      accountProject: '项目',
      accountSignedInAt: '登录时间',
      logout: '退出登录',
      loggingOut: '正在退出…',
      accountHint: '退出后 Gemini 模型会从模型列表移除，本机用量记录会保留。令牌只保存在本机 DSH 数据目录，不会显示在页面中。',

      // Quota card and shared quota rendering.
      quotaTitle: '订阅额度',
      quotaRefresh: '刷新额度',
      quotaRefreshing: '刷新中…',
      quotaUpdatedAt: '更新于 {time}',
      quotaNever: '尚未获取额度数据。',
      quotaStale: '当前显示的是缓存数据。',
      quotaLoading: '正在读取额度…',
      quotaUnavailable: '暂时无法读取额度数据。',
      quotaEmpty: 'Google 没有返回可显示的额度信息。',
      quotaLoadFailed: '读取额度失败：{message}',
      quotaRefreshFailed: '刷新额度失败：{message}',
      quotaUsed: '已用 {percent}',
      quotaRemaining: '剩余 {percent}',
      quotaReset: '重置于 {time}',
      quotaDisabled: '未启用',
      quotaUnknown: '未知',
      quotaGroupFallback: '额度组',
      quotaBucketFallback: '额度',
      quotaUpdatedNotice: '额度已刷新。',
      window5h: '5 小时',
      windowWeek: '每周',
      windowDay: '每日',
      windowMonth: '每月',
      window5hShort: '5h',
      windowWeekShort: '周',
      windowDayShort: '日',
      windowMonthShort: '月',
      windowOtherShort: '额度',

      // Local usage card.
      usageTitle: '本机用量',
      usageHint: '只统计本机通过此插件完成的请求与 token，不保存提示词或图片内容。',
      usageToday: '今天',
      usage7d: '近 7 天',
      usage30d: '近 30 天',
      usageTotal: '累计',
      usageRequestsUnit: '次请求',
      usageRequestsUnitOne: '次请求',
      usageTokens: '输入 {input} · 输出 {output}',
      usageImages: '{count} 张图片',
      usageSeriesTitle: '近 14 天请求',
      usageSeriesEmpty: '近 14 天没有记录。',
      usageSeriesTotal: '14 天合计 {requests} 次请求',
      usageBarAria: '{date}：{requests} 次请求，{images} 张图片',

      // Preferences card.
      prefsTitle: '高级设置',
      prefsHint: '覆盖插件配置与环境变量；清空即恢复默认来源。',
      prefsProxyLabel: '代理地址',
      prefsProxyPlaceholder: 'http://127.0.0.1:7890',
      prefsProxyHint: '用于所有 Google 请求。留空表示不覆盖；优先级：此处设置 → 插件配置 → 环境变量（HTTPS_PROXY / HTTP_PROXY / ALL_PROXY）。',
      prefsProxyEffective: '当前生效：{proxy}（来源：{source}）',
      prefsProxyEnvEffective: '当前生效：环境变量代理（来源：环境变量）',
      prefsProxyEnvDetected: '检测到环境变量代理；此处留空时会使用它。',
      prefsProxyNone: '当前未使用代理。',
      prefsInvalidProxy: '代理地址需为 http:// 或 https:// 主机，且不能包含路径、查询或片段。',
      prefsImageModelLabel: '图像生成模型',
      prefsImageModelAuto: '自动（默认）',
      prefsImageModelHint: 'image_generate 未指定模型时使用；选择“自动”即恢复默认来源。',
      prefsImageModelEffective: '当前生效：{model}（来源：{source}）',
      prefsImageModelUnavailable: '模型目录暂无图像模型，将使用回退模型。',
      prefsUnknownImageModel: '所选图像模型不在当前目录中：{message}',
      prefsSave: '保存设置',
      prefsSaving: '保存中…',
      prefsClear: '清除覆盖',
      prefsClearing: '正在清除…',
      prefsSaved: '设置已保存。',
      prefsCleared: '已清除覆盖，恢复默认来源。',
      prefsSaveFailed: '保存设置失败：{message}',
      sourceSettings: '设置',
      sourceConfig: '插件配置',
      sourceEnv: '环境变量',
      sourceCatalog: '模型目录',
      sourceFallback: '回退',
      sourceNone: '无',

      // Unofficial-integration note.
      disclaimerTitle: '非官方集成说明',
      disclaimerBody: '本插件使用 Antigravity 桌面客户端的公开 OAuth 入口与 v1internal 端点访问 Gemini，并非 Google 官方第三方 API。账号可能受限，上游接口也可能变更；请仅使用你自己的账号并遵守 Google 服务条款。',
      disclaimerStorage: '登录凭据保存在本机 DSH 插件的 auth.json（权限 0600）；页面只显示账号、额度与用量，从不显示令牌。',

      // Composer quota pill and popover.
      badgeQuotaTitle: 'Gemini 订阅额度',
      badgeRemainingValue: '剩 {percent}',
      badgeLoading: '读取中…',
      badgeRefreshing: '刷新中…',
      badgeRefresh: '刷新',
      badgeError: '读取失败',
      badgeQuotaUnavailable: '额度不可用',
      badgeNoGroups: '暂无额度数据。',
      badgeUpdatedAt: '更新于 {time}',
      badgeNeverUpdated: '尚未获取额度数据',
      badgeStale: '缓存数据',
      badgeLow: '额度偏低',
      badgeErrorDetail: '读取额度失败：{message}',
      badgeRefreshFailed: '刷新失败：{message}',
      badgeHint: '额度数据来自 Google 订阅，可能略有延迟。',
      badgeClose: '关闭额度详情',
      badgeAria: 'Gemini 订阅额度：{summary}',
      badgeAriaLow: 'Gemini 订阅额度：{summary}（额度偏低）',

      // image_generate toolview.
      toolTitle: '生成图片',
      toolPromptFallback: '（未提供提示词）',
      toolRefs: '参考图 {count}',
      toolArgModel: '模型 {value}',
      toolArgAspect: '比例 {value}',
      toolArgSize: '尺寸 {value}',
      toolProgressLabel: '图片生成进度',
      toolPreparing: '正在准备生成图片…',
      toolRunning: '正在生成图片…',
      toolDoneStatus: '图片生成完成，已保存 {count} 张图片。',
      toolErrorFallback: '图片生成失败。',
      toolSaved: '已保存 {count} 张图片',
      toolPathsToggle: '保存路径',
      toolFullOutput: '完整输出',
      toolReferencesLabel: '可复用的图片引用（image_generate.referenceImages）',
      toolRawOutputLabel: '完整文本输出',
      toolNoPreview: '图片已保存，但当前界面无法内嵌显示。',
      toolImageLoading: '加载图片…',
      toolImageLoadFailed: '图片加载失败，点击重试',
      toolImageAlt: '生成的图片',
      toolImageView: '查看大图',
      toolLightboxLabel: '生成的图片预览',
      toolClose: '关闭',
      toolModelNote: '模型说明：{text}',
    }

    const EN = {
      // Header and shared chrome.
      nav: 'Gemini',
      pageTitle: 'Simple Gemini',
      pageSubtitle: 'Use Gemini text and image generation in DSH with your Google account.',
      stateLoading: 'Loading status…',
      stateUnknown: 'Status unknown',
      stateLoggedIn: 'Signed in',
      stateLoggedOut: 'Not signed in',
      statePending: 'Waiting for authorization',
      loading: 'Loading Gemini status…',
      loadFailed: 'Loading Gemini status failed: {message}',
      retry: 'Retry',
      unknownError: 'Unknown error',
      errorInvalidResponse: 'The server returned an unrecognized response.',
      errorNoFetch: 'Network requests are unavailable in this environment.',
      versionLine: 'Plugin version {version}',

      // Sign-in and manual callback.
      loginTitle: 'Connect your Google account',
      loginExplain: 'Once connected, DSH lists Gemini models and lets image_generate use your Google AI subscription.',
      loginProxyHint: 'Can\'t reach Google? Configure a proxy below first.',
      loginButton: 'Sign in with Google',
      loginStarting: 'Preparing sign-in…',
      loginPendingTitle: 'Finish Google authorization in your browser',
      loginPendingHint: 'This page updates automatically after authorization. If no window opened, use the link below.',
      loginRemoteHint: 'If DSH runs on a remote host, the browser cannot complete the callback automatically; expand the manual callback form below.',
      loginOpenLink: 'Open Google sign-in page',
      loginPendingMissingLink: 'No authorization link is available. Cancel and start sign-in again.',
      loginPendingExpires: 'Authorization is valid until {time}.',
      loginPendingEnded: 'This authorization ended. Start sign-in again.',
      loginManualToggle: 'Callback failed? Paste the callback URL manually',
      loginManualLabel: 'Callback URL',
      loginManualPlaceholder: 'http://localhost:51121/oauth-callback?code=…&state=…',
      loginManualHint: 'After signing in, copy the full URL from the browser address bar (starting with http://localhost:{port}/oauth-callback).',
      loginManualSubmit: 'Complete sign-in',
      loginManualSubmitting: 'Verifying…',
      loginManualEmpty: 'Paste the full callback URL.',
      loginCancel: 'Cancel sign-in',
      loginCancelling: 'Cancelling…',
      loginManualOnly: 'Local callback port {port} is busy, so automatic callback is unavailable. Sign in, then paste the full callback URL below.',
      loginError: 'Sign-in did not complete: {message}',
      loginStartFailed: 'Could not start sign-in: {message}',
      loginCompleteFailed: 'Completing sign-in failed: {message}',
      loginCancelFailed: 'Cancelling sign-in failed: {message}',
      loginAlreadySignedIn: 'Already signed in to Google.',
      loginCancelled: 'Sign-in cancelled.',
      signedInNotice: 'Signed in to Google.',
      logoutDone: 'Signed out.',
      logoutWarning: 'Signed out locally, but revoking Google access failed: {message}',
      logoutFailed: 'Sign-out failed: {message}',
      logoutReloadFailed: 'Signed out, but refreshing page state failed: {message}',

      // Account card.
      accountTitle: 'Google account',
      accountEmail: 'Email',
      accountTier: 'Plan',
      accountProject: 'Project',
      accountSignedInAt: 'Signed in',
      logout: 'Sign out',
      loggingOut: 'Signing out…',
      accountHint: 'Signing out removes Gemini models from the model list; local usage history is kept. Tokens stay in the local DSH data directory and are never shown here.',

      // Quota card and shared quota rendering.
      quotaTitle: 'Subscription quota',
      quotaRefresh: 'Refresh quota',
      quotaRefreshing: 'Refreshing…',
      quotaUpdatedAt: 'Updated {time}',
      quotaNever: 'No quota data has been fetched yet.',
      quotaStale: 'Showing cached data.',
      quotaLoading: 'Loading quota…',
      quotaUnavailable: 'Quota data is unavailable right now.',
      quotaEmpty: 'Google returned no displayable quota.',
      quotaLoadFailed: 'Loading quota failed: {message}',
      quotaRefreshFailed: 'Refreshing quota failed: {message}',
      quotaUsed: '{percent} used',
      quotaRemaining: '{percent} remaining',
      quotaReset: 'Resets {time}',
      quotaDisabled: 'Inactive',
      quotaUnknown: 'Unknown',
      quotaGroupFallback: 'Quota group',
      quotaBucketFallback: 'Quota',
      quotaUpdatedNotice: 'Quota refreshed.',
      window5h: '5-hour',
      windowWeek: 'Weekly',
      windowDay: 'Daily',
      windowMonth: 'Monthly',
      window5hShort: '5h',
      windowWeekShort: 'Wk',
      windowDayShort: 'Day',
      windowMonthShort: 'Mo',
      windowOtherShort: 'Quota',

      // Local usage card.
      usageTitle: 'Local usage',
      usageHint: 'Counts requests and tokens completed through this plugin on this machine; prompts and image content are not stored.',
      usageToday: 'Today',
      usage7d: '7 days',
      usage30d: '30 days',
      usageTotal: 'All time',
      usageRequestsUnit: 'requests',
      usageRequestsUnitOne: 'request',
      usageTokens: 'In {input} · Out {output}',
      usageImages: '{count} images',
      usageSeriesTitle: 'Requests, last 14 days',
      usageSeriesEmpty: 'No activity in the last 14 days.',
      usageSeriesTotal: '{requests} requests in 14 days',
      usageBarAria: '{date}: {requests} requests, {images} images',

      // Preferences card.
      prefsTitle: 'Advanced',
      prefsHint: 'Overrides plugin config and environment variables; clear a field to fall back to its default source.',
      prefsProxyLabel: 'Proxy URL',
      prefsProxyPlaceholder: 'http://127.0.0.1:7890',
      prefsProxyHint: 'Used for all Google requests. Leave empty for no override; precedence: this setting → plugin config → environment (HTTPS_PROXY / HTTP_PROXY / ALL_PROXY).',
      prefsProxyEffective: 'Effective: {proxy} (source: {source})',
      prefsProxyEnvEffective: 'Effective: environment proxy (source: environment)',
      prefsProxyEnvDetected: 'An environment proxy is set; it is used while this field is empty.',
      prefsProxyNone: 'No proxy is active.',
      prefsInvalidProxy: 'Proxy must be an http:// or https:// host with no path, query, or fragment.',
      prefsImageModelLabel: 'Image generation model',
      prefsImageModelAuto: 'Automatic (default)',
      prefsImageModelHint: 'Used when image_generate omits a model; choose “Automatic” to restore the default source.',
      prefsImageModelEffective: 'Effective: {model} (source: {source})',
      prefsImageModelUnavailable: 'No image models in the catalog yet; a fallback model is used.',
      prefsUnknownImageModel: 'The selected image model is not in the current catalog: {message}',
      prefsSave: 'Save settings',
      prefsSaving: 'Saving…',
      prefsClear: 'Clear overrides',
      prefsClearing: 'Clearing…',
      prefsSaved: 'Settings saved.',
      prefsCleared: 'Overrides cleared; default sources apply.',
      prefsSaveFailed: 'Saving settings failed: {message}',
      sourceSettings: 'settings',
      sourceConfig: 'plugin config',
      sourceEnv: 'environment',
      sourceCatalog: 'model catalog',
      sourceFallback: 'fallback',
      sourceNone: 'none',

      // Unofficial-integration note.
      disclaimerTitle: 'Unofficial integration',
      disclaimerBody: 'This plugin reaches Gemini through the public OAuth client and v1internal endpoints used by the Antigravity desktop app; it is not an official Google third-party API. Accounts may be restricted and the upstream surface may change. Use only your own account and follow Google’s terms.',
      disclaimerStorage: 'Credentials are stored locally in the plugin’s auth.json (mode 0600). This page shows only account, quota, and usage facts — never tokens.',

      // Composer quota pill and popover.
      badgeQuotaTitle: 'Gemini subscription quota',
      badgeRemainingValue: '{percent} left',
      badgeLoading: 'Loading…',
      badgeRefreshing: 'Refreshing…',
      badgeRefresh: 'Refresh',
      badgeError: 'Read failed',
      badgeQuotaUnavailable: 'Quota unavailable',
      badgeNoGroups: 'No quota data.',
      badgeUpdatedAt: 'Updated {time}',
      badgeNeverUpdated: 'Not fetched yet',
      badgeStale: 'Cached',
      badgeLow: 'Low quota',
      badgeErrorDetail: 'Reading quota failed: {message}',
      badgeRefreshFailed: 'Refresh failed: {message}',
      badgeHint: 'Quota comes from your Google subscription and may lag slightly.',
      badgeClose: 'Close quota details',
      badgeAria: 'Gemini subscription quota: {summary}',
      badgeAriaLow: 'Gemini subscription quota: {summary} (low)',

      // image_generate toolview.
      toolTitle: 'Generate image',
      toolPromptFallback: '(no prompt)',
      toolRefs: '{count} refs',
      toolArgModel: 'Model {value}',
      toolArgAspect: 'Aspect {value}',
      toolArgSize: 'Size {value}',
      toolProgressLabel: 'Image generation progress',
      toolPreparing: 'Preparing image generation…',
      toolRunning: 'Generating image…',
      toolDoneStatus: 'Image generation finished; {count} image(s) saved.',
      toolErrorFallback: 'Image generation failed.',
      toolSaved: 'Saved {count} image(s)',
      toolPathsToggle: 'Saved paths',
      toolFullOutput: 'Full output',
      toolReferencesLabel: 'Reusable image references (image_generate.referenceImages)',
      toolRawOutputLabel: 'Full text output',
      toolNoPreview: 'Images were saved but cannot be displayed inline here.',
      toolImageLoading: 'Loading image…',
      toolImageLoadFailed: 'Image failed to load; click to retry',
      toolImageAlt: 'Generated image',
      toolImageView: 'View full size',
      toolLightboxLabel: 'Generated image preview',
      toolClose: 'Close',
      toolModelNote: 'Model note: {text}',
    }

    /** Shared quota/bucket/button/field styles embedded by both page and pill. */
    const QUOTA_CSS = `
.dsh-gm-card-hint { margin: 0; font-size: 11.5px; line-height: 17px; color: var(--dsw-alias-label-secondary); }
.dsh-gm-meta { margin: 0; font-size: 11.5px; line-height: 17px; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); font-variant-numeric: tabular-nums; }
.dsh-gm-inline-note { margin: 0; font-size: 11.5px; line-height: 17px; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); overflow-wrap: anywhere; }
.dsh-gm-error { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary); overflow-wrap: anywhere; }
.dsh-gm-warn-text { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary)); overflow-wrap: anywhere; }
.dsh-gm-notice { margin: 0; padding: 8px 10px; border-radius: 8px; font-size: 12px; line-height: 18px; border: 0.5px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-layer-2)); color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dsh-gm-notice[data-tone='success'] { color: var(--dsw-alias-state-success-primary); }
.dsh-gm-notice[data-tone='warn'] { color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary)); }
.dsh-gm-notice[data-tone='error'] { color: var(--dsw-alias-state-error-primary); }
.dsh-gm-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; box-sizing: border-box; min-height: 32px; padding: 0 12px; font: inherit; font-size: 12.5px; line-height: 18px; cursor: pointer; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 8px; white-space: nowrap; }
.dsh-gm-btn[data-primary='true'] { color: var(--dsw-alias-label-primary-foreground, var(--dsw-alias-bg-base)); background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary)); border-color: transparent; }
.dsh-gm-btn[data-size='small'] { min-height: 26px; padding: 0 9px; font-size: 11.5px; line-height: 16px; border-radius: 7px; }
.dsh-gm-btn:disabled { opacity: 0.55; cursor: default; }
.dsh-gm-btn:focus-visible, .dsh-gm-input:focus-visible, .dsh-gm-select:focus-visible, .dsh-gm-link:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
@media (hover: hover) {
  .dsh-gm-btn:not([data-primary='true']):not(:disabled):hover { background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
  .dsh-gm-btn[data-primary='true']:not(:disabled):hover { filter: brightness(1.06); }
}
.dsh-gm-link { display: inline-flex; align-items: center; justify-content: center; box-sizing: border-box; min-height: 32px; padding: 0 12px; font-size: 12.5px; line-height: 18px; text-decoration: none; border-radius: 8px; color: var(--dsw-alias-label-primary-foreground, var(--dsw-alias-bg-base)); background: var(--dsw-alias-button-primary-fill, var(--dsw-alias-brand-primary)); }
.dsh-gm-link:hover { filter: brightness(1.06); }
.dsh-gm-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dsh-gm-label { font-size: 12px; line-height: 18px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.dsh-gm-input, .dsh-gm-select { box-sizing: border-box; width: 100%; min-height: 32px; padding: 0 10px; font: inherit; font-size: 12.5px; line-height: 20px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base); border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 8px; outline: none; }
.dsh-gm-input::placeholder { color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.dsh-gm-select { padding-right: 28px; }
.dsh-gm-input:disabled, .dsh-gm-select:disabled { opacity: 0.6; }
.dsh-gm-quota { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.dsh-gm-quota-group { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.dsh-gm-quota-group + .dsh-gm-quota-group { padding-top: 10px; border-top: 0.5px solid var(--dsw-alias-border-l1); }
.dsh-gm-quota-group-name { margin: 0; font-size: 12px; line-height: 18px; font-weight: 600; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.dsh-gm-bucket { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dsh-gm-bucket-row { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; font-size: 12px; line-height: 18px; min-width: 0; }
.dsh-gm-bucket-name { min-width: 0; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.dsh-gm-bucket-window { margin-left: 6px; font-size: 10.5px; line-height: 15px; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.dsh-gm-bucket-value { flex: none; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.dsh-gm-bucket[data-disabled='true'] .dsh-gm-bucket-name, .dsh-gm-bucket[data-disabled='true'] .dsh-gm-bucket-value, .dsh-gm-bucket[data-disabled='true'] .dsh-gm-bucket-window { color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); opacity: 0.85; }
.dsh-gm-meter { height: 6px; overflow: hidden; border-radius: 999px; background: var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-layer-2)); }
.dsh-gm-meter-fill { display: block; height: 100%; border-radius: inherit; background: var(--dsw-alias-brand-primary); transition: width 160ms ease; }
.dsh-gm-meter-fill[data-tone='warn'] { background: var(--dsw-alias-state-warn-primary); }
.dsh-gm-meter-fill[data-tone='error'] { background: var(--dsw-alias-state-error-primary); }
.dsh-gm-meter-fill[data-tone='disabled'] { background: var(--dsw-alias-state-idle-primary, var(--dsw-alias-border-l2)); }
.dsh-gm-bucket-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); font-variant-numeric: tabular-nums; }
`

    /** Settings page styles. */
    const PAGE_CSS = QUOTA_CSS + `
.dsh-gm-page { display: flex; flex-direction: column; gap: 14px; width: 100%; max-width: 680px; min-width: 0; padding: 8px 0; color: var(--dsw-alias-label-primary); }
.dsh-gm-head { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.dsh-gm-head-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; min-width: 0; }
.dsh-gm-title { margin: 0; font-size: 16px; line-height: 24px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dsh-gm-status { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.dsh-gm-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: var(--dsw-alias-state-idle-primary, var(--dsw-alias-border-l2)); }
.dsh-gm-dot[data-state='ok'] { background: var(--dsw-alias-state-success-primary); }
.dsh-gm-dot[data-state='warn'] { background: var(--dsw-alias-state-warn-primary); }
.dsh-gm-subtitle { margin: 0; font-size: 12.5px; line-height: 19px; color: var(--dsw-alias-label-secondary); }
.dsh-gm-card { display: flex; flex-direction: column; gap: 10px; min-width: 0; padding: 14px; background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-1)); border: 0.5px solid var(--dsw-alias-settings-card-stroke, var(--dsw-alias-border-l2)); border-radius: 12px; }
.dsh-gm-card-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; min-width: 0; }
.dsh-gm-card-title { margin: 0; font-size: 13px; line-height: 20px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dsh-gm-prose { margin: 0; font-size: 12.5px; line-height: 19px; color: var(--dsw-alias-label-secondary); }
.dsh-gm-account { display: grid; grid-template-columns: minmax(64px, auto) minmax(0, 1fr); gap: 6px 12px; margin: 0; font-size: 12.5px; line-height: 19px; }
.dsh-gm-account dt { color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.dsh-gm-account dd { margin: 0; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.dsh-gm-stack { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.dsh-gm-field { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.dsh-gm-manual { border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 8px; padding: 0 10px; background: var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-layer-2)); }
.dsh-gm-manual > summary { cursor: pointer; padding: 8px 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.dsh-gm-manual-body { display: flex; flex-direction: column; gap: 8px; padding: 0 0 10px; }
.dsh-gm-pending { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.dsh-gm-kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
.dsh-gm-kpi { display: flex; flex-direction: column; gap: 2px; min-width: 0; padding: 9px 10px; border: 0.5px solid var(--dsw-alias-border-l1); border-radius: 9px; background: var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-layer-2)); }
.dsh-gm-kpi-label { font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); }
.dsh-gm-kpi-value { font-size: 17px; line-height: 23px; font-weight: 600; color: var(--dsw-alias-label-primary); font-variant-numeric: tabular-nums; }
.dsh-gm-kpi-unit { margin-left: 3px; font-size: 10.5px; font-weight: 400; color: var(--dsw-alias-label-secondary); }
.dsh-gm-kpi-sub { font-size: 10.5px; line-height: 15px; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.dsh-gm-bars-wrap { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
.dsh-gm-bars-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.dsh-gm-bars { display: grid; grid-template-columns: repeat(14, minmax(0, 1fr)); gap: 4px; align-items: end; min-width: 0; }
.dsh-gm-bar-col { display: flex; flex-direction: column; align-items: stretch; justify-content: flex-end; gap: 3px; min-width: 0; }
.dsh-gm-bar-track { display: flex; align-items: flex-end; height: 40px; border-radius: 4px; background: var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-layer-2)); overflow: hidden; }
.dsh-gm-bar-fill { display: block; width: 100%; border-radius: 3px 3px 0 0; background: var(--dsw-alias-brand-primary); opacity: 0.85; }
.dsh-gm-bar-col[data-empty='true'] .dsh-gm-bar-fill { display: none; }
.dsh-gm-bar-day { text-align: center; font-size: 9.5px; line-height: 12px; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); font-variant-numeric: tabular-nums; white-space: nowrap; }
.dsh-gm-disclaimer { order: 10; }
.dsh-gm-version { margin: 0; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); text-align: right; }
@media (max-width: 560px) {
  .dsh-gm-page { gap: 12px; padding: 8px 0 12px; }
  .dsh-gm-card { padding: 12px; }
  .dsh-gm-kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .dsh-gm-account { grid-template-columns: 1fr; gap: 0; }
  .dsh-gm-account dt { margin-top: 6px; }
  .dsh-gm-account dt:first-child { margin-top: 0; }
  .dsh-gm-btn { min-height: 34px; }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-gm-meter-fill { transition: none; }
}
`

    /** Composer pill and popover styles. */
    const BADGE_CSS = QUOTA_CSS + `
.dsh-gm-badge { display: inline-flex; min-width: 0; }
.dsh-gm-pill { display: inline-flex; align-items: center; gap: 6px; box-sizing: border-box; max-width: 100%; min-height: 22px; padding: 1px 8px; overflow: hidden; font: inherit; font-size: 12px; line-height: 20px; font-variant-numeric: tabular-nums; white-space: nowrap; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); background: transparent; border: none; border-radius: 7px; cursor: pointer; }
@media (hover: hover) {
  .dsh-gm-pill:hover { color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
}
.dsh-gm-pill[aria-expanded='true'] { color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
.dsh-gm-pill:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.dsh-gm-pill-dot { width: 6px; height: 6px; border-radius: 50%; flex: none; background: var(--dsw-alias-brand-primary); }
.dsh-gm-pill[data-state='loading'] .dsh-gm-pill-dot { background: var(--dsw-alias-state-idle-primary, var(--dsw-alias-border-l2)); }
.dsh-gm-pill[data-state='warn'] .dsh-gm-pill-dot, .dsh-gm-pill[data-low='true'] .dsh-gm-pill-dot { background: var(--dsw-alias-state-warn-primary); }
.dsh-gm-pill[data-state='error'] .dsh-gm-pill-dot { background: var(--dsw-alias-state-error-primary); }
.dsh-gm-pill-brand { font-weight: 600; color: var(--dsw-alias-label-secondary); }
.dsh-gm-pill[data-state='error'] .dsh-gm-pill-brand { color: var(--dsw-alias-state-error-primary); }
.dsh-gm-pill-muted { color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.dsh-gm-pill-warn { color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary)); }
.dsh-gm-pill[data-state='error'] .dsh-gm-pill-warn { color: var(--dsw-alias-state-error-primary); }
.dsh-gm-pill-win { display: inline-flex; align-items: baseline; gap: 3px; }
.dsh-gm-pill-win-label { font-size: 11px; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.dsh-gm-pill-win-value { font-weight: 500; color: var(--dsw-alias-label-primary); }
.dsh-gm-pill[data-low='true'] .dsh-gm-pill-win-value { color: var(--dsw-alias-state-warn-label, var(--dsw-alias-state-warn-primary)); }
.dsh-gm-pill-sep { color: var(--dsw-alias-separator-primary, var(--dsw-alias-border-l2)); }
.dsh-gm-pop { position: fixed; z-index: 1100; box-sizing: border-box; width: min(340px, calc(100vw - 24px)); max-height: min(460px, calc(100vh - 24px)); overflow: auto; display: flex; flex-direction: column; gap: 10px; padding: 12px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1); border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 12px; box-shadow: 0 10px 30px rgba(0, 0, 0, 0.22); }
.dsh-gm-pop:focus { outline: none; }
.dsh-gm-pop-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
.dsh-gm-pop-title { margin: 0; font-size: 12.5px; line-height: 18px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dsh-gm-pop-close { display: inline-flex; align-items: center; justify-content: center; flex: none; width: 22px; height: 22px; padding: 0; font: inherit; font-size: 14px; line-height: 1; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); background: transparent; border: none; border-radius: 6px; cursor: pointer; }
@media (hover: hover) {
  .dsh-gm-pop-close:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover, var(--dsw-alias-bg-layer-2)); }
}
.dsh-gm-pop-close:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.dsh-gm-pop-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; padding-top: 8px; border-top: 0.5px solid var(--dsw-alias-border-l1); }
.dsh-gm-pop-foot .dsh-gm-btn { min-height: 26px; padding: 0 9px; font-size: 11.5px; line-height: 16px; border-radius: 7px; }
.dsh-gm-pop-section { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
`

    /** image_generate toolview styles. */
    const TOOL_CSS = `
.dsh-gm-tool { position: relative; display: flex; flex-direction: column; gap: 6px; min-width: 0; padding: 4px 0; }
.dsh-gm-tool-head { display: flex; align-items: center; gap: 6px; min-width: 0; }
.dsh-gm-tool-icon { display: inline-flex; align-items: center; justify-content: center; flex: none; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.dsh-gm-tool-title { flex: none; font-size: 13px; line-height: 20px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.dsh-gm-tool-prompt { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); }
.dsh-gm-tool-prompt[data-empty='true'] { color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.dsh-gm-tool-tag { flex: none; padding: 0 5px; font-size: 10.5px; line-height: 16px; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-layer-2)); border: 0.5px solid var(--dsw-alias-border-l1); border-radius: 5px; }
.dsh-gm-tool-args { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; min-width: 0; }
.dsh-gm-tool-chip { display: inline-block; max-width: 100%; padding: 1px 6px; overflow: hidden; font-size: 10.5px; line-height: 16px; color: var(--dsw-alias-label-secondary); white-space: nowrap; text-overflow: ellipsis; background: var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-layer-2)); border: 0.5px solid var(--dsw-alias-border-l1); border-radius: 5px; }
.dsh-gm-tool-progress { height: 4px; overflow: hidden; border-radius: 999px; background: var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-layer-2)); }
.dsh-gm-tool-progress-bar { display: block; width: 36%; height: 100%; border-radius: inherit; background: var(--dsw-alias-brand-primary); animation: dsh-gm-tool-indeterminate 1.4s ease-in-out infinite; }
@keyframes dsh-gm-tool-indeterminate {
  0% { transform: translateX(-110%); }
  100% { transform: translateX(310%); }
}
.dsh-gm-tool-sr { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; white-space: nowrap; border: 0; clip: rect(0 0 0 0); clip-path: inset(50%); }
.dsh-gm-tool-sub { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.dsh-gm-tool-error { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary); overflow-wrap: anywhere; }
.dsh-gm-tool-summary { margin: 0; font-size: 11.5px; line-height: 17px; color: var(--dsw-alias-label-secondary); }
.dsh-gm-tool-gallery { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 8px; min-width: 0; }
.dsh-gm-tool-figure { display: inline-flex; align-items: center; justify-content: center; max-width: min(240px, 100%); margin: 0; padding: 0; overflow: hidden; font: inherit; color: inherit; background: var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-layer-2)); border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 9px; }
.dsh-gm-tool-figure[data-state='ready'] { cursor: zoom-in; }
.dsh-gm-tool-figure[data-state='loading'], .dsh-gm-tool-figure[data-state='error'] { cursor: default; }
.dsh-gm-tool-figure:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.dsh-gm-tool-img { display: block; width: auto; height: auto; max-width: min(240px, 100%); max-height: 240px; object-fit: contain; }
.dsh-gm-tool-placeholder { display: flex; align-items: center; justify-content: center; min-width: 96px; min-height: 72px; padding: 8px 10px; font-size: 11.5px; line-height: 16px; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.dsh-gm-tool-fail { display: flex; align-items: center; justify-content: center; min-width: 96px; min-height: 72px; padding: 8px 10px; font: inherit; font-size: 11.5px; line-height: 16px; color: var(--dsw-alias-state-error-primary); background: transparent; border: none; cursor: pointer; }
.dsh-gm-tool-paths { font-size: 11.5px; line-height: 17px; color: var(--dsw-alias-label-secondary); }
.dsh-gm-tool-paths > summary { width: fit-content; cursor: pointer; }
.dsh-gm-tool-paths ul { display: flex; flex-direction: column; gap: 3px; margin: 6px 0 0; padding-left: 16px; }
.dsh-gm-tool-paths code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.dsh-gm-tool-raw { font-size: 11.5px; line-height: 17px; color: var(--dsw-alias-label-secondary); }
.dsh-gm-tool-raw > summary { width: fit-content; cursor: pointer; }
.dsh-gm-tool-raw-body { display: flex; flex-direction: column; gap: 8px; min-width: 0; margin-top: 6px; }
.dsh-gm-tool-raw-label { margin: 0; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.dsh-gm-tool-raw-pre { box-sizing: border-box; max-height: 240px; margin: 0; padding: 8px; overflow: auto; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-secondary); white-space: pre-wrap; overflow-wrap: anywhere; background: var(--dsw-alias-bg-module-platform, var(--dsw-alias-bg-layer-2)); border: 0.5px solid var(--dsw-alias-border-l1); border-radius: 7px; }
.dsh-gm-tool-note { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); white-space: pre-wrap; overflow-wrap: anywhere; }
.dsh-gm-tool-lightbox { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center; padding: 24px; background: var(--dsw-alias-bg-mask-1, rgba(0, 0, 0, 0.5)); }
.dsh-gm-tool-lightbox-img { max-width: 92vw; max-height: 88vh; object-fit: contain; border-radius: 6px; background: var(--dsw-alias-bg-base); }
.dsh-gm-tool-lightbox-close { position: absolute; top: 12px; right: 12px; display: inline-flex; align-items: center; justify-content: center; width: 34px; height: 34px; padding: 0; font: inherit; font-size: 18px; line-height: 1; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1)); border: 0.5px solid var(--dsw-alias-border-l2); border-radius: 999px; cursor: pointer; }
.dsh-gm-tool-lightbox-close:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
@media (prefers-reduced-motion: reduce) {
  .dsh-gm-tool-progress-bar { width: 100%; opacity: 0.45; animation: none; transform: none; }
}
`

    // ---------------------------------------------------------------------
    // Shared pure helpers
    // ---------------------------------------------------------------------

    /**
     * Substitute `{name}` placeholders in a dictionary template.
     * @param {string} template - message template.
     * @param {Record<string, unknown> | undefined} params - replacement values.
     * @returns {string} formatted message.
     */
    function formatMessage(template, params) {
      if (typeof template !== 'string') return ''
      if (params === undefined || params === null) return template
      return template.replace(/\{(\w+)\}/g, (match, name) => (Object.hasOwn(params, name) ? String(params[name]) : match))
    }

    /**
     * English-dictionary fallback for a missing slot locale seat (tests and standalone renders).
     * @param {string} key - dictionary key.
     * @param {Record<string, unknown>} [params] - replacement values.
     * @returns {string} localized message.
     */
    function fallbackTranslate(key, params) {
      return formatMessage(EN[key] ?? ZH[key] ?? key, params)
    }

    /**
     * Bind a component's translate seat, falling back to the English dictionary.
     * @param {unknown} candidate - provided `t` prop.
     * @returns {(key: string, params?: Record<string, unknown>) => string} translator.
     */
    function resolveTranslate(candidate) {
      return typeof candidate === 'function' ? candidate : fallbackTranslate
    }

    /**
     * Display message for a failed API result: client-generated transport codes
     * get dictionary copy; Host messages are shown verbatim.
     * @param {(key: string, params?: Record<string, unknown>) => string} t - translator.
     * @param {object} result - failed API result.
     * @returns {string} user-facing message.
     */
    function describeFailure(t, result) {
      const code = result !== null && typeof result === 'object' ? result.code : undefined
      if (code === 'invalid_response') return t('errorInvalidResponse')
      if (code === 'fetch_unavailable') return t('errorNoFetch')
      const message = result !== null && typeof result === 'object' ? result.message : undefined
      return typeof message === 'string' && message !== '' ? message : t('unknownError')
    }

    /**
     * @param {unknown} value - candidate number.
     * @returns {number | undefined} finite number or undefined.
     */
    function finiteNumber(value) {
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined
    }

    /**
     * Clamp a percentage to [0, 100].
     * @param {number} value - raw percentage.
     * @returns {number} clamped percentage.
     */
    function clampPercent(value) {
      return Math.min(100, Math.max(0, value))
    }

    /**
     * Compact number label for token totals.
     * @param {unknown} value - count.
     * @returns {string} compact label.
     */
    function formatCount(value) {
      const number = finiteNumber(value)
      if (number === undefined || number <= 0) return '0'
      if (number >= 1_000_000_000) return `${Math.round((number / 1_000_000_000) * 10) / 10}B`
      if (number >= 1_000_000) return `${Math.round((number / 1_000_000) * 10) / 10}M`
      if (number >= 10_000) return `${Math.round((number / 1000) * 10) / 10}k`
      return String(Math.round(number))
    }

    /**
     * @param {unknown} value - numeric percent.
     * @returns {string} percent label with at most one decimal.
     */
    function formatPercent(value) {
      const number = finiteNumber(value)
      if (number === undefined) return ''
      return `${Math.round(number * 10) / 10}%`
    }

    /**
     * @param {unknown} value - epoch milliseconds.
     * @returns {string | undefined} localized date-time label.
     */
    function formatDateTime(value) {
      const number = finiteNumber(value)
      if (number === undefined || number <= 0) return undefined
      const date = new Date(number)
      if (Number.isNaN(date.getTime())) return undefined
      try {
        return date.toLocaleString()
      } catch {
        return date.toISOString()
      }
    }

    /**
     * @param {unknown} value - local date string `YYYY-MM-DD`.
     * @returns {{ label: string, day: string } | undefined} axis and accessible labels.
     */
    function parseSeriesDate(value) {
      if (typeof value !== 'string') return undefined
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
      if (match === null) return undefined
      return { label: `${Number(match[2])}/${Number(match[3])}`, day: String(Number(match[3])) }
    }

    /**
     * Remaining percentage (0–100) from a quota bucket, preferring the explicit
     * `remaining` fraction and falling back to `usedPercent`.
     * @param {object | null | undefined} bucket - normalized bucket.
     * @returns {number | null} remaining percent, or null when unknown.
     */
    function remainingPercentOf(bucket) {
      if (bucket === null || bucket === undefined || typeof bucket !== 'object') return null
      const remaining = finiteNumber(bucket.remaining)
      if (remaining !== undefined) return Math.round(clampPercent(remaining * 100))
      const used = finiteNumber(bucket.usedPercent)
      if (used !== undefined) return Math.round(clampPercent(100 - used))
      return null
    }

    /**
     * Used percentage (0–100) from a quota bucket, preferring `usedPercent`.
     * @param {object | null | undefined} bucket - normalized bucket.
     * @returns {number | null} used percent, or null when unknown.
     */
    function usedPercentOf(bucket) {
      if (bucket === null || bucket === undefined || typeof bucket !== 'object') return null
      const used = finiteNumber(bucket.usedPercent)
      if (used !== undefined) return clampPercent(used)
      const remaining = finiteNumber(bucket.remaining)
      if (remaining !== undefined) return clampPercent((1 - remaining) * 100)
      return null
    }

    /**
     * Progress-bar tone for a used percentage (brand < 70, warn 70–89, error >= 90).
     * @param {number | null} used - used percent.
     * @returns {'brand' | 'warn' | 'error' | 'disabled'} tone name.
     */
    function usedTone(used) {
      if (used === null) return 'brand'
      if (used >= 90) return 'error'
      if (used >= 70) return 'warn'
      return 'brand'
    }

    /**
     * Localized labels for a bucket's time window, derived from `window`/id/name.
     * @param {object} bucket - normalized bucket.
     * @returns {{ short: (t: Function) => string, long: (t: Function) => string } | undefined} label makers.
     */
    function windowLabels(bucket) {
      if (bucket === null || bucket === undefined || typeof bucket !== 'object') return undefined
      const text = `${bucket.window ?? ''} ${bucket.id ?? ''} ${bucket.name ?? ''}`
      if (/5\s*-?\s*h|five|session/i.test(text)) {
        return { short: t => t('window5hShort'), long: t => t('window5h') }
      }
      if (/week|wk|7\s*d/i.test(text)) {
        return { short: t => t('windowWeekShort'), long: t => t('windowWeek') }
      }
      if (/day|daily|24\s*h/i.test(text)) {
        return { short: t => t('windowDayShort'), long: t => t('windowDay') }
      }
      if (/month|30\s*d/i.test(text)) {
        return { short: t => t('windowMonthShort'), long: t => t('windowMonth') }
      }
      return undefined
    }

    /**
     * @param {object} bucket - normalized bucket.
     * @param {(key: string) => string} t - translator.
     * @returns {string} full bucket title, falling back through window, name, description.
     */
    function bucketTitle(bucket, t) {
      const name = typeof bucket?.name === 'string' ? bucket.name.trim() : ''
      if (name !== '') return name
      const labels = windowLabels(bucket)
      if (labels !== undefined) return labels.long(t)
      const description = typeof bucket?.description === 'string' ? bucket.description.trim() : ''
      if (description !== '') return description.split('\n', 1)[0].slice(0, 48)
      return t('quotaBucketFallback')
    }

    /**
     * Short localized window caption for the pill (e.g. `5h`, `Wk`), when known.
     * @param {object} bucket - normalized bucket.
     * @param {(key: string) => string} t - translator.
     * @returns {string | undefined} caption.
     */
    function bucketPillLabel(bucket, t) {
      const labels = windowLabels(bucket)
      if (labels !== undefined) return labels.short(t)
      const name = typeof bucket?.name === 'string' ? bucket.name.trim() : ''
      if (name !== '') return name.length > 10 ? `${name.slice(0, 9)}…` : name
      return t('windowOtherShort')
    }

    /**
     * Flatten a quota payload into enabled buckets in source order.
     * @param {unknown} groups - `state.quota.groups`.
     * @returns {Array<{ bucket: object, groupName: string }>} enabled buckets.
     */
    function collectBuckets(groups) {
      const found = []
      if (!Array.isArray(groups)) return found
      for (const group of groups) {
        if (group === null || group === undefined || !Array.isArray(group.buckets)) continue
        for (const bucket of group.buckets) {
          if (bucket === null || bucket === undefined || typeof bucket !== 'object' || bucket.disabled === true) continue
          found.push({ bucket, groupName: typeof group.name === 'string' ? group.name : '' })
        }
      }
      return found
    }

    /**
     * Pick up to two enabled, numeric buckets for the collapsed pill, preferring
     * the 5-hour/session window, then weekly, then the rest in source order.
     * @param {unknown} groups - `state.quota.groups`.
     * @returns {Array<{ bucket: object, groupName: string }>} at most two buckets.
     */
    function pillBuckets(groups) {
      const kindOf = (bucket) => {
        const text = `${bucket.window ?? ''} ${bucket.id ?? ''} ${bucket.name ?? ''}`
        if (/5\s*-?\s*h|five|session/i.test(text)) return { rank: 0, kind: '5h' }
        if (/week|wk|7\s*d/i.test(text)) return { rank: 1, kind: 'week' }
        if (/month|30\s*d/i.test(text)) return { rank: 2, kind: 'month' }
        if (/day|daily|24\s*h/i.test(text)) return { rank: 3, kind: 'day' }
        return { rank: 4, kind: 'other' }
      }
      const candidates = collectBuckets(groups)
        .map((item, index) => {
          const { rank, kind } = kindOf(item.bucket)
          return { item, index, rank, kind, remaining: remainingPercentOf(item.bucket) }
        })
        .filter(entry => entry.remaining !== null)
        .sort((a, b) => (a.rank - b.rank) || (a.index - b.index))
      if (candidates.length === 0) return []
      const picked = [candidates[0]]
      // Prefer two different window kinds (e.g. 5h and weekly) over two
      // buckets that would carry the same short label.
      const second = candidates.find(entry => entry.kind !== picked[0].kind) ?? candidates[1]
      if (second !== undefined) picked.push(second)
      return picked.map(entry => entry.item)
    }

    /**
     * @param {unknown} state - Gemini state document.
     * @returns {{ today: object, last7Days: object, last30Days: object, total: object, series: object[] }} normalized usage view.
     */
    function normalizeUsage(state) {
      const zero = { requests: 0, textRequests: 0, imageRequests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, images: 0 }
      const bucket = value => ({ ...zero, ...(value !== null && typeof value === 'object' ? value : {}) })
      const usage = state !== null && typeof state === 'object' && state.usage !== null && typeof state.usage === 'object' ? state.usage : {}
      const series = Array.isArray(usage.series) ? usage.series.filter(entry => entry !== null && typeof entry === 'object') : []
      return {
        today: bucket(usage.today),
        last7Days: bucket(usage.last7Days),
        last30Days: bucket(usage.last30Days),
        total: bucket(usage.total),
        series: series.slice(-SERIES_DAYS),
      }
    }

    /**
     * Map a preference source id to localized copy.
     * @param {(key: string) => string} t - translator.
     * @param {unknown} source - `settings` | `config` | `env` | `catalog` | `fallback`.
     * @returns {string} localized source label.
     */
    function sourceLabel(t, source) {
      switch (source) {
        case 'settings': return t('sourceSettings')
        case 'config': return t('sourceConfig')
        case 'env': return t('sourceEnv')
        case 'catalog': return t('sourceCatalog')
        case 'fallback': return t('sourceFallback')
        default: return t('sourceNone')
      }
    }

    // ---------------------------------------------------------------------
    // Data access: /api/gemini/* over same-origin fetch
    // ---------------------------------------------------------------------

    /**
     * Whether a rejection is the abort of our own request.
     * @param {unknown} error - thrown value.
     * @param {AbortSignal | undefined} signal - request signal.
     * @returns {boolean} true when cancelled.
     */
    function isAbortLike(error, signal) {
      if (signal !== undefined && signal.aborted === true) return true
      if (error === null || typeof error !== 'object') return false
      return error.name === 'AbortError' || error.code === 'ABORT_ERR'
    }

    /**
     * Build the same-origin client for the Host routes. Every call resolves to
     * `{ ok: true, ... }` or `{ ok: false, code, message, aborted? }`; the
     * browser never sees tokens and never throws out of these helpers.
     * @returns {object} API operations.
     */
    function createApi() {
      async function request(path, options = {}) {
        const method = options.method ?? 'GET'
        const hasBody = options.body !== undefined
        const init = {
          method,
          credentials: 'same-origin',
          cache: 'no-store',
          headers: {
            accept: 'application/json',
            ...(hasBody ? { 'content-type': 'application/json' } : {}),
          },
          ...(hasBody ? { body: JSON.stringify(options.body) } : {}),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        }
        const fetchFn = globalThis.fetch
        if (typeof fetchFn !== 'function') return { ok: false, code: 'fetch_unavailable', message: '' }
        let response
        try {
          response = await fetchFn(path, init)
        } catch (error) {
          if (isAbortLike(error, options.signal)) return { ok: false, aborted: true, code: 'aborted', message: '' }
          return { ok: false, code: 'network_error', message: error instanceof Error ? error.message : String(error) }
        }
        let payload
        try {
          payload = await response.json()
        } catch {
          payload = undefined
        }
        if (response.ok === true && payload !== null && typeof payload === 'object' && payload.ok === true) {
          return { ok: true, payload }
        }
        const failure = payload !== null && typeof payload === 'object' && payload.error !== null && typeof payload.error === 'object'
          ? payload.error
          : undefined
        return {
          ok: false,
          code: typeof failure?.code === 'string' ? failure.code : `http_${response.status}`,
          message: typeof failure?.message === 'string' && failure.message !== '' ? failure.message : `HTTP ${response.status}`,
          status: response.status,
        }
      }

      const stateResult = (result) => {
        if (result.ok !== true) return result
        const state = result.payload.state
        if (state === null || typeof state !== 'object') {
          return { ok: false, code: 'invalid_response', message: '' }
        }
        return { ok: true, state }
      }

      return {
        request,
        async getState(signal) {
          return stateResult(await request(ROUTES.state, { signal }))
        },
        async startLogin(lang) {
          const result = await request(ROUTES.loginStart, { method: 'POST', body: { lang } })
          if (result.ok !== true) return result
          const payload = result.payload
          if (typeof payload.authorizeUrl !== 'string' || payload.authorizeUrl === '') {
            return { ok: false, code: 'invalid_response', message: '' }
          }
          return {
            ok: true,
            authorizeUrl: payload.authorizeUrl,
            manualOnly: payload.manualOnly === true,
            callbackPort: finiteNumber(payload.callbackPort),
            expiresAt: finiteNumber(payload.expiresAt),
            warning: typeof payload.warning === 'string' && payload.warning !== '' ? payload.warning : undefined,
          }
        },
        async completeLogin(callback) {
          return stateResult(await request(ROUTES.loginComplete, { method: 'POST', body: { callback } }))
        },
        async cancelLogin() {
          return stateResult(await request(ROUTES.loginCancel, { method: 'POST' }))
        },
        async logout() {
          const result = await request(ROUTES.logout, { method: 'POST' })
          if (result.ok !== true) return result
          return {
            ok: true,
            warning: typeof result.payload.warning === 'string' && result.payload.warning !== '' ? result.payload.warning : undefined,
          }
        },
        async refreshQuota() {
          const result = await request(ROUTES.quotaRefresh, { method: 'POST' })
          if (result.ok !== true) return result
          const payload = result.payload
          const state = payload.state !== null && typeof payload.state === 'object' ? payload.state : undefined
          const quota = payload.quota !== undefined ? payload.quota : state?.quota
          return { ok: true, quota, state }
        },
        async savePreferences(fields) {
          const result = await request(ROUTES.preferences, { method: 'POST', body: fields })
          if (result.ok !== true) return result
          const payload = result.payload
          const state = payload.state !== null && typeof payload.state === 'object' ? payload.state : undefined
          return { ok: true, preferences: payload.preferences, state }
        },
      }
    }

    /**
     * Track AbortControllers so unmount cancels every in-flight request.
     * @returns {{ open: () => AbortController | undefined, release: (controller: AbortController | undefined) => void, abortAll: () => void }} bag.
     */
    function createControllerBag() {
      const controllers = new Set()
      return {
        open() {
          if (typeof AbortController !== 'function') return undefined
          const controller = new AbortController()
          controllers.add(controller)
          return controller
        },
        release(controller) {
          if (controller !== undefined) controllers.delete(controller)
        },
        abortAll() {
          for (const controller of controllers) {
            try {
              controller.abort()
            } catch {
              // A controller that already settled cannot fail the teardown.
            }
          }
          controllers.clear()
        },
      }
    }

    // ---------------------------------------------------------------------
    // Session model provider: optional `modelDirectories` service
    // ---------------------------------------------------------------------

    /**
     * Resolve the optional session model directory without making the service
     * a hard inject; subagent/unknown sessions simply yield undefined.
     * @param {object} ctx - client root context.
     * @param {unknown} sessionId - bound session id.
     * @returns {object | undefined} directory instance.
     */
    function resolveModelDirectory(ctx, sessionId) {
      try {
        const directories = typeof ctx.get === 'function' ? ctx.get('modelDirectories') : undefined
        if (directories === null || directories === undefined || typeof directories.directoryFor !== 'function') return undefined
        return directories.directoryFor(sessionId)
      } catch {
        return undefined
      }
    }

    /**
     * Extract a normalized `{ provider, model }` selection from a directory
     * state (or its snapshot).
     * @param {unknown} state - `ModelDirectoryState`-shaped value.
     * @returns {{ provider: string, model: string } | undefined} selection.
     */
    function selectionFromState(state) {
      const current = state !== null && typeof state === 'object' ? state.current : undefined
      if (current === null || current === undefined || typeof current !== 'object'
        || typeof current.provider !== 'string' || current.provider === '') return undefined
      return { provider: current.provider, model: typeof current.model === 'string' ? current.model : '' }
    }

    /**
     * Read the session's current model provider/model through the shared directory.
     *
     * The shared snapshot is read first: `ModelDirectory.load()` settles by
     * publishing a fresh store object even when nothing changed, so a store
     * subscriber that called `load()` on every notification would loop. Only
     * callers that allow loading (mount and the slow poll) may call `load()`.
     * @param {object} ctx - client root context.
     * @param {unknown} sessionId - bound session id.
     * @param {{ load?: boolean }} [options] - whether a catalog load is allowed.
     * @returns {Promise<{ provider: string, model: string } | undefined>} selection.
     */
    async function readSessionModel(ctx, sessionId, options = {}) {
      const directory = resolveModelDirectory(ctx, sessionId)
      if (directory === undefined) return undefined
      const snapshot = () => {
        try {
          return selectionFromState(typeof directory.store?.getSnapshot === 'function' ? directory.store.getSnapshot() : undefined)
        } catch {
          return undefined
        }
      }
      const cached = snapshot()
      if (cached !== undefined) return cached
      if (options.load === false) return undefined
      try {
        const loaded = typeof directory.load === 'function' ? await directory.load() : undefined
        return selectionFromState(loaded) ?? snapshot()
      } catch {
        return undefined
      }
    }

    /**
     * Subscribe to the session directory when its shared store is observable.
     * @param {object} ctx - client root context.
     * @param {unknown} sessionId - bound session id.
     * @param {() => void} listener - change callback.
     * @returns {(() => void) | undefined} unsubscribe, when available.
     */
    function subscribeSessionModel(ctx, sessionId, listener) {
      const directory = resolveModelDirectory(ctx, sessionId)
      const store = directory?.store
      if (store === null || store === undefined || typeof store.subscribe !== 'function') return undefined
      try {
        const unsubscribe = store.subscribe(listener)
        return typeof unsubscribe === 'function' ? unsubscribe : undefined
      } catch {
        return undefined
      }
    }

    // ---------------------------------------------------------------------
    // Shared renderers (quota, usage KPIs, bars, windows)
    // ---------------------------------------------------------------------

    /**
     * Render one quota bucket row with its progress bar and meta lines.
     * @param {object} bucket - normalized bucket.
     * @param {string} key - React key.
     * @param {(key: string, params?: Record<string, unknown>) => string} t - translator.
     * @returns {object} React element.
     */
    function renderBucket(bucket, key, t) {
      const disabled = bucket.disabled === true
      const used = usedPercentOf(bucket)
      const remaining = remainingPercentOf(bucket)
      const title = bucketTitle(bucket, t)
      const labels = windowLabels(bucket)
      const windowText = labels !== undefined && title !== labels.long(t) ? labels.long(t) : undefined
      const reset = formatDateTime(bucket.resetAt)
      const tone = disabled ? 'disabled' : usedTone(used)
      const valueText = disabled
        ? t('quotaDisabled')
        : used !== null ? t('quotaUsed', { percent: formatPercent(used) }) : t('quotaUnknown')
      const meta = []
      if (remaining !== null && !disabled) meta.push(t('quotaRemaining', { percent: formatPercent(remaining) }))
      if (reset !== undefined) meta.push(t('quotaReset', { time: reset }))
      const description = typeof bucket.description === 'string' ? bucket.description.trim() : ''
      return h('div', { className: 'dsh-gm-bucket', key, 'data-disabled': disabled ? 'true' : 'false' },
        h('div', { className: 'dsh-gm-bucket-row' },
          h('span', { className: 'dsh-gm-bucket-name' },
            title,
            windowText === undefined ? null : h('span', { className: 'dsh-gm-bucket-window' }, windowText)),
          h('span', { className: 'dsh-gm-bucket-value' }, valueText)),
        description !== '' && description !== title
          ? h('p', { className: 'dsh-gm-inline-note' }, description)
          : null,
        used !== null
          ? h('div', {
            className: 'dsh-gm-meter',
            role: 'progressbar',
            'aria-label': title,
            'aria-valuemin': 0,
            'aria-valuemax': 100,
            'aria-valuenow': Math.round(used),
            'aria-valuetext': valueText,
          }, h('span', { className: 'dsh-gm-meter-fill', 'data-tone': tone, style: { width: `${clampPercent(used)}%` } }))
          : null,
        meta.length > 0
          ? h('div', { className: 'dsh-gm-bucket-meta' }, meta.map((text, index) => h('span', { key: index }, text)))
          : null)
    }

    /**
     * Render every quota group and bucket, preserving upstream order.
     * @param {unknown} groups - `state.quota.groups`.
     * @param {(key: string, params?: Record<string, unknown>) => string} t - translator.
     * @returns {object | null} quota list element.
     */
    function renderQuotaGroups(groups, t) {
      const list = Array.isArray(groups) ? groups.filter(group => group !== null && typeof group === 'object' && Array.isArray(group.buckets)) : []
      if (list.length === 0) return null
      return h('div', { className: 'dsh-gm-quota' }, list.map((group, groupIndex) => {
        const name = typeof group.name === 'string' && group.name.trim() !== '' ? group.name.trim() : t('quotaGroupFallback')
        const description = typeof group.description === 'string' ? group.description.trim() : ''
        return h('div', { className: 'dsh-gm-quota-group', key: `${name}:${groupIndex}` },
          h('h4', { className: 'dsh-gm-quota-group-name' }, name),
          description !== '' ? h('p', { className: 'dsh-gm-card-hint' }, description) : null,
          group.buckets.length === 0
            ? h('p', { className: 'dsh-gm-card-hint' }, t('quotaEmpty'))
            : group.buckets.map((bucket, index) => renderBucket(
              bucket !== null && typeof bucket === 'object' ? bucket : {},
              `${typeof bucket?.id === 'string' ? bucket.id : index}:${index}`,
              t,
            )))
      }))
    }

    /** KPI cells of the local usage card. */
    const KPI_SPECS = [
      { id: 'today', label: t => t('usageToday') },
      { id: 'last7Days', label: t => t('usage7d') },
      { id: 'last30Days', label: t => t('usage30d') },
      { id: 'total', label: t => t('usageTotal') },
    ]

    /**
     * Render the four request/token KPI cells.
     * @param {object} usage - normalized usage view.
     * @param {(key: string, params?: Record<string, unknown>) => string} t - translator.
     * @returns {object} KPI grid element.
     */
    function renderKpis(usage, t) {
      return h('div', { className: 'dsh-gm-kpis' }, KPI_SPECS.map((spec) => {
        const data = usage[spec.id]
        const requests = Math.max(0, finiteNumber(data.requests) ?? 0)
        const images = Math.max(0, finiteNumber(data.images) ?? 0)
        return h('div', { className: 'dsh-gm-kpi', key: spec.id },
          h('span', { className: 'dsh-gm-kpi-label' }, spec.label(t)),
          h('span', { className: 'dsh-gm-kpi-value' },
            String(requests),
            h('span', { className: 'dsh-gm-kpi-unit' }, requests === 1 ? t('usageRequestsUnitOne') : t('usageRequestsUnit'))),
          h('span', { className: 'dsh-gm-kpi-sub' }, t('usageTokens', {
            input: formatCount(data.inputTokens),
            output: formatCount(data.outputTokens),
          })),
          images > 0 ? h('span', { className: 'dsh-gm-kpi-sub' }, t('usageImages', { count: images })) : null)
      }))
    }

    /**
     * Render the compact 14-day request bar strip.
     * @param {object[]} series - oldest → newest daily entries.
     * @param {(key: string, params?: Record<string, unknown>) => string} t - translator.
     * @returns {object} bar strip element.
     */
    function renderUsageBars(series, t) {
      const maxRequests = series.reduce((max, entry) => Math.max(max, finiteNumber(entry?.requests) ?? 0), 0)
      return h('div', { className: 'dsh-gm-bars', role: 'list', 'aria-label': t('usageSeriesTitle') },
        series.map((entry, index) => {
          const requests = Math.max(0, finiteNumber(entry?.requests) ?? 0)
          const images = Math.max(0, finiteNumber(entry?.images) ?? 0)
          const parsed = parseSeriesDate(entry?.date)
          const height = requests === 0 || maxRequests === 0 ? 0 : Math.max(8, Math.round((requests / maxRequests) * 100))
          const aria = t('usageBarAria', {
            date: typeof entry?.date === 'string' && entry.date !== '' ? entry.date : parsed?.label ?? '',
            requests,
            images,
          })
          return h('div', {
            className: 'dsh-gm-bar-col',
            key: `${typeof entry?.date === 'string' ? entry.date : 'day'}:${index}`,
            role: 'listitem',
            'data-empty': requests === 0 ? 'true' : 'false',
            'aria-label': aria,
            title: aria,
          },
            h('div', { className: 'dsh-gm-bar-track', 'aria-hidden': true },
              requests > 0 ? h('span', { className: 'dsh-gm-bar-fill', style: { height: `${height}%` } }) : null),
            h('span', { className: 'dsh-gm-bar-day', 'aria-hidden': true }, parsed?.day ?? ''))
        }))
    }

    // ---------------------------------------------------------------------
    // Settings → Gemini page
    // ---------------------------------------------------------------------

    /**
     * Page header with the live account-status dot.
     * @param {(key: string, params?: Record<string, unknown>) => string} t - translator.
     * @param {string} titleId - heading id.
     * @param {'ok' | 'warn' | 'off'} statusState - dot state.
     * @param {string} statusText - localized status label.
     * @returns {object} header element.
     */
    function renderPageHeader(t, titleId, statusState, statusText) {
      return h('div', { className: 'dsh-gm-head' },
        h('div', { className: 'dsh-gm-head-row' },
          h('h2', { id: titleId, className: 'dsh-gm-title' }, t('pageTitle')),
          h('span', { className: 'dsh-gm-status', role: 'status' },
            h('span', { className: 'dsh-gm-dot', 'data-state': statusState, 'aria-hidden': true }),
            statusText)),
        h('p', { className: 'dsh-gm-subtitle' }, t('pageSubtitle')))
    }

    /**
     * Warning/error/success banner.
     * @param {{ tone: 'success' | 'info' | 'warn' | 'error', text: string } | undefined} notice - banner.
     * @returns {object | null} notice element.
     */
    function renderNotice(notice) {
      if (notice === undefined || notice === null || typeof notice.text !== 'string' || notice.text === '') return null
      return h('p', {
        className: 'dsh-gm-notice',
        'data-tone': notice.tone,
        role: notice.tone === 'error' ? 'alert' : 'status',
      }, notice.text)
    }

    /**
     * Logged-out card with the Google sign-in action.
     * @param {object} view - render inputs.
     * @returns {object} card element.
     */
    function renderLoginCard(view) {
      const { t, busy, loginError, onLogin } = view
      return h('section', { className: 'dsh-gm-card', 'aria-label': t('loginTitle') },
        h('div', { className: 'dsh-gm-card-head' },
          h('h3', { className: 'dsh-gm-card-title' }, t('loginTitle'))),
        h('p', { className: 'dsh-gm-prose' }, t('loginExplain')),
        loginError === undefined || loginError === null
          ? null
          : h('p', { className: 'dsh-gm-error', role: 'alert' },
            t('loginError', { message: typeof loginError.message === 'string' && loginError.message !== '' ? loginError.message : t('unknownError') })),
        h('div', { className: 'dsh-gm-actions' },
          h('button', {
            type: 'button',
            className: 'dsh-gm-btn',
            'data-primary': 'true',
            disabled: busy !== undefined,
            onClick: onLogin,
          }, busy === 'login' ? t('loginStarting') : t('loginButton'))),
        h('p', { className: 'dsh-gm-inline-note' }, t('loginProxyHint')))
    }

    /**
     * Pending-authorization card: explicit OAuth link, manual callback
     * `<details>` form, expiry, and cancel.
     * @param {object} view - render inputs.
     * @returns {object} card element.
     */
    function renderPendingCard(view) {
      const {
        t, busy, authorizeUrl, manualOnly, callbackPort, expiresAt,
        manualOpen, callbackDraft, manualError, loginError,
        onManualToggle, onCallbackChange, onComplete, onCancel, inputId,
      } = view
      const expiresText = formatDateTime(expiresAt)
      const cancelButton = h('button', {
        type: 'button',
        className: 'dsh-gm-btn',
        disabled: busy !== undefined,
        onClick: onCancel,
      }, busy === 'cancel' ? t('loginCancelling') : t('loginCancel'))
      return h('section', { className: 'dsh-gm-card', 'aria-label': t('loginPendingTitle') },
        h('div', { className: 'dsh-gm-pending' },
          h('div', { className: 'dsh-gm-card-head' },
            h('h3', { className: 'dsh-gm-card-title' }, t('loginPendingTitle'))),
          h('p', { className: 'dsh-gm-prose' }, t('loginPendingHint')),
          h('p', { className: 'dsh-gm-inline-note' }, t('loginRemoteHint')),
          manualOnly === true
            ? h('p', { className: 'dsh-gm-warn-text', role: 'status' }, t('loginManualOnly', { port: callbackPort }))
            : null,
          loginError === undefined || loginError === null
            ? null
            : h('p', { className: 'dsh-gm-error', role: 'alert' },
              t('loginError', { message: typeof loginError.message === 'string' && loginError.message !== '' ? loginError.message : t('unknownError') })),
          h('div', { className: 'dsh-gm-actions' },
            typeof authorizeUrl === 'string' && authorizeUrl !== ''
              ? h('a', {
                className: 'dsh-gm-link',
                href: authorizeUrl,
                target: '_blank',
                rel: 'noopener noreferrer',
              }, t('loginOpenLink'))
              : h('p', { className: 'dsh-gm-warn-text' }, t('loginPendingMissingLink')),
            cancelButton),
          expiresText === undefined
            ? null
            : h('p', { className: 'dsh-gm-meta' }, t('loginPendingExpires', { time: expiresText })),
          h('details', {
            className: 'dsh-gm-manual',
            open: manualOpen === true ? true : undefined,
            onToggle: onManualToggle,
          },
            h('summary', null, t('loginManualToggle')),
            h('form', { className: 'dsh-gm-manual-body', onSubmit: onComplete },
              h('label', { className: 'dsh-gm-label', htmlFor: inputId }, t('loginManualLabel')),
              h('input', {
                id: inputId,
                className: 'dsh-gm-input',
                type: 'text',
                value: callbackDraft,
                placeholder: t('loginManualPlaceholder'),
                autoComplete: 'off',
                spellCheck: false,
                disabled: busy !== undefined,
                onChange: onCallbackChange,
              }),
              h('p', { className: 'dsh-gm-inline-note' }, t('loginManualHint', { port: callbackPort })),
              manualError === undefined
                ? null
                : h('p', { className: 'dsh-gm-error', role: 'alert' }, manualError),
              h('div', { className: 'dsh-gm-actions' },
                h('button', {
                  type: 'submit',
                  className: 'dsh-gm-btn',
                  'data-primary': 'true',
                  disabled: busy !== undefined,
                }, busy === 'complete' ? t('loginManualSubmitting') : t('loginManualSubmit')))))));
    }

    /**
     * Logged-in account card: email, plan, project, sign-in time, sign-out.
     * @param {object} view - render inputs.
     * @returns {object} card element.
     */
    function renderAccountCard(view) {
      const { t, account, busy, onLogout } = view
      const rows = [
        {
          id: 'email',
          label: t('accountEmail'),
          value: typeof account?.email === 'string' && account.email !== '' ? account.email : '—',
        },
        {
          id: 'tier',
          label: t('accountTier'),
          value: typeof account?.tierLabel === 'string' && account.tierLabel !== ''
            ? account.tierLabel
            : (typeof account?.tier === 'string' && account.tier !== '' ? account.tier : '—'),
        },
        {
          id: 'project',
          label: t('accountProject'),
          value: typeof account?.project === 'string' && account.project !== '' ? account.project : '—',
        },
      ]
      const signedInAt = formatDateTime(account?.signedInAt)
      if (signedInAt !== undefined) rows.push({ id: 'signedInAt', label: t('accountSignedInAt'), value: signedInAt })
      return h('section', { className: 'dsh-gm-card', 'aria-label': t('accountTitle') },
        h('div', { className: 'dsh-gm-card-head' },
          h('h3', { className: 'dsh-gm-card-title' }, t('accountTitle')),
          h('button', {
            type: 'button',
            className: 'dsh-gm-btn',
            'data-size': 'small',
            disabled: busy !== undefined,
            onClick: onLogout,
          }, busy === 'logout' ? t('loggingOut') : t('logout'))),
        h('dl', { className: 'dsh-gm-account' }, rows.map(row => h(Fragment, { key: row.id },
          h('dt', null, row.label),
          h('dd', null, row.value)))),
        h('p', { className: 'dsh-gm-card-hint' }, t('accountHint')))
    }

    /**
     * Quota card: groups/buckets, freshness, stale/error states, refresh.
     * @param {object} view - render inputs.
     * @returns {object} card element.
     */
    function renderQuotaCard(view) {
      const { t, quota, busy, onRefreshQuota } = view
      const value = quota !== null && typeof quota === 'object' ? quota : null
      const groups = Array.isArray(value?.groups) ? value.groups : []
      const hasBuckets = groups.some(group => group !== null && typeof group === 'object'
        && Array.isArray(group.buckets) && group.buckets.length > 0)
      const fetchedAt = formatDateTime(value?.fetchedAt)
      const unavailable = value === null || value.available === false
      const errorText = typeof value?.error === 'string' && value.error !== '' ? value.error : undefined
      // With no successful fetch timestamp, the error describes an initial
      // read (or an unreadable quota) rather than a failed refresh of cached data.
      const errorLine = errorText === undefined
        ? null
        : h('p', { className: 'dsh-gm-error', role: 'alert' },
          fetchedAt !== undefined
            ? t('quotaRefreshFailed', { message: errorText })
            : t('quotaLoadFailed', { message: errorText }))
      let content
      if (hasBuckets) {
        content = renderQuotaGroups(groups, t)
      } else if (busy === 'quota') {
        content = h('p', { className: 'dsh-gm-prose', role: 'status' }, t('quotaLoading'))
      } else if (unavailable) {
        content = h('p', { className: 'dsh-gm-prose' }, t('quotaUnavailable'))
      } else {
        content = h('p', { className: 'dsh-gm-prose' }, t('quotaEmpty'))
      }
      return h('section', { className: 'dsh-gm-card', 'aria-label': t('quotaTitle') },
        h('div', { className: 'dsh-gm-card-head' },
          h('h3', { className: 'dsh-gm-card-title' }, t('quotaTitle')),
          h('button', {
            type: 'button',
            className: 'dsh-gm-btn',
            'data-size': 'small',
            disabled: busy !== undefined,
            onClick: onRefreshQuota,
          }, busy === 'quota' ? t('quotaRefreshing') : t('quotaRefresh'))),
        fetchedAt === undefined
          ? h('p', { className: 'dsh-gm-meta' }, t('quotaNever'))
          : h('p', { className: 'dsh-gm-meta' }, t('quotaUpdatedAt', { time: fetchedAt })),
        value?.stale === true && fetchedAt !== undefined ? h('p', { className: 'dsh-gm-inline-note' }, t('quotaStale')) : null,
        errorLine,
        content)
    }

    /**
     * Local usage card: KPI cells and the 14-day request bar strip.
     * @param {object} view - render inputs.
     * @returns {object} card element.
     */
    function renderUsageCard(view) {
      const { t, usage } = view
      const series = usage.series
      const totalRequests = series.reduce((sum, entry) => sum + Math.max(0, finiteNumber(entry?.requests) ?? 0), 0)
      return h('section', { className: 'dsh-gm-card', 'aria-label': t('usageTitle') },
        h('div', { className: 'dsh-gm-card-head' },
          h('h3', { className: 'dsh-gm-card-title' }, t('usageTitle'))),
        h('p', { className: 'dsh-gm-card-hint' }, t('usageHint')),
        renderKpis(usage, t),
        h('div', { className: 'dsh-gm-bars-wrap' },
          h('div', { className: 'dsh-gm-bars-head' },
            h('h4', { className: 'dsh-gm-card-title' }, t('usageSeriesTitle')),
            h('span', { className: 'dsh-gm-meta' }, t('usageSeriesTotal', { requests: totalRequests }))),
          series.length === 0
            ? h('p', { className: 'dsh-gm-inline-note' }, t('usageSeriesEmpty'))
            : renderUsageBars(series, t)))
    }

    /**
     * Preferences card: proxy override, image model override, save and clear.
     * @param {object} view - render inputs.
     * @returns {object} card element.
     */
    function renderPreferencesCard(view) {
      const {
        t, preferences, proxyValue, imageValue, imageOptions,
        effectiveImageModel, imageModelSource, busy,
        proxyId, imageModelId, onProxyChange, onImageChange, onSave, onClear,
      } = view
      const proxySource = preferences.proxySource
      let proxyEffective
      if (proxySource === 'settings' || proxySource === 'config') {
        const proxy = typeof preferences.proxy === 'string' && preferences.proxy !== '' ? preferences.proxy : '—'
        proxyEffective = t('prefsProxyEffective', { proxy, source: sourceLabel(t, proxySource) })
      } else if (proxySource === 'env') {
        proxyEffective = t('prefsProxyEnvEffective')
      } else {
        proxyEffective = t('prefsProxyNone')
      }
      const proxyEnvDetected = preferences.envProxySet === true && proxySource !== 'env'
      const imageSource = sourceLabel(t, imageModelSource)
      const showImageFallback = imageOptions.length === 0
      return h('section', { className: 'dsh-gm-card', 'aria-label': t('prefsTitle') },
        h('div', { className: 'dsh-gm-card-head' },
          h('h3', { className: 'dsh-gm-card-title' }, t('prefsTitle'))),
        h('p', { className: 'dsh-gm-card-hint' }, t('prefsHint')),
        h('form', { className: 'dsh-gm-stack', onSubmit: onSave },
          h('div', { className: 'dsh-gm-field' },
            h('label', { className: 'dsh-gm-label', htmlFor: proxyId }, t('prefsProxyLabel')),
            h('input', {
              id: proxyId,
              className: 'dsh-gm-input',
              type: 'text',
              inputMode: 'url',
              value: proxyValue,
              placeholder: t('prefsProxyPlaceholder'),
              autoComplete: 'off',
              spellCheck: false,
              disabled: busy !== undefined,
              onChange: onProxyChange,
            }),
            h('p', { className: 'dsh-gm-inline-note' }, t('prefsProxyHint')),
            h('p', { className: 'dsh-gm-inline-note' }, proxyEffective),
            proxyEnvDetected ? h('p', { className: 'dsh-gm-inline-note' }, t('prefsProxyEnvDetected')) : null),
          h('div', { className: 'dsh-gm-field' },
            h('label', { className: 'dsh-gm-label', htmlFor: imageModelId }, t('prefsImageModelLabel')),
            h('select', {
              id: imageModelId,
              className: 'dsh-gm-select',
              value: imageValue,
              disabled: busy !== undefined,
              onChange: onImageChange,
            },
              h('option', { value: '' }, t('prefsImageModelAuto')),
              imageOptions.map(model => h('option', { key: model.id, value: model.id },
                typeof model.name === 'string' && model.name !== '' && model.name !== model.id
                  ? `${model.name} (${model.id})`
                  : model.id))),
            h('p', { className: 'dsh-gm-inline-note' }, t('prefsImageModelHint')),
            showImageFallback
              ? h('p', { className: 'dsh-gm-inline-note' }, t('prefsImageModelUnavailable'))
              : h('p', { className: 'dsh-gm-inline-note' }, t('prefsImageModelEffective', {
                model: effectiveImageModel !== '' ? effectiveImageModel : '—',
                source: imageSource,
              }))),
          h('div', { className: 'dsh-gm-actions' },
            h('button', {
              type: 'submit',
              className: 'dsh-gm-btn',
              'data-primary': 'true',
              disabled: busy !== undefined,
            }, busy === 'prefs' ? t('prefsSaving') : t('prefsSave')),
            h('button', {
              type: 'button',
              className: 'dsh-gm-btn',
              disabled: busy !== undefined,
              onClick: onClear,
            }, busy === 'prefsClear' ? t('prefsClearing') : t('prefsClear')))))
    }

    /**
     * Unofficial-integration and credential-storage note.
     * @param {object} view - render inputs.
     * @returns {object} card element.
     */
    function renderDisclaimerCard(view) {
      const { t, version } = view
      return h('section', { className: 'dsh-gm-card dsh-gm-disclaimer', 'aria-label': t('disclaimerTitle') },
        h('h3', { className: 'dsh-gm-card-title' }, t('disclaimerTitle')),
        h('p', { className: 'dsh-gm-prose' }, t('disclaimerBody')),
        h('p', { className: 'dsh-gm-inline-note' }, t('disclaimerStorage')),
        typeof version === 'string' && version !== ''
          ? h('p', { className: 'dsh-gm-version' }, t('versionLine', { version }))
          : null)
    }

    /**
     * Build the Settings → Gemini section component bound to the route client.
     * @param {object} baseApi - API operations (props.api may override in tests).
     * @param {() => string} [baseGetLang] - active UI language resolver.
     * @returns {Function} React component for the `settings.section` slot.
     */
    function createSettingsSection(baseApi, baseGetLang) {
      return function GeminiSettings(props = {}) {
        const t = resolveTranslate(props.t)
        const api = props.api ?? baseApi
        const getLang = () => {
          try {
            const lang = typeof baseGetLang === 'function' ? baseGetLang() : 'zh'
            return lang === 'en' ? 'en' : 'zh'
          } catch {
            return 'zh'
          }
        }
        const idBase = useId()
        const titleId = `${idBase}-title`
        const callbackId = `${idBase}-callback`
        const proxyId = `${idBase}-proxy`
        const imageModelId = `${idBase}-image-model`
        const tRef = useRef(t)
        tRef.current = t
        const mountedRef = useRef(true)
        const bagRef = useRef(null)
        if (bagRef.current === null) bagRef.current = createControllerBag()
        const seqRef = useRef(0)
        const stateRef = useRef(undefined)
        const lastLoggedInRef = useRef(undefined)

        const [state, setState] = useState(undefined)
        const [phase, setPhase] = useState('loading')
        const [loadError, setLoadError] = useState(undefined)
        const [busy, setBusy] = useState(undefined)
        const [notice, setNotice] = useState(undefined)
        const [pendingAuth, setPendingAuth] = useState(undefined)
        const [manualOpen, setManualOpen] = useState(false)
        const [callbackDraft, setCallbackDraft] = useState('')
        const [manualError, setManualError] = useState(undefined)
        const [proxyDraft, setProxyDraft] = useState(undefined)
        const [imageDraft, setImageDraft] = useState(undefined)
        stateRef.current = state

        const applyState = (next) => {
          if (!mountedRef.current) return
          setState(next)
          setPhase('ready')
          setLoadError(undefined)
          if (next !== null && typeof next === 'object' && next.loggedIn === true) {
            setPendingAuth(undefined)
            setManualOpen(false)
            setCallbackDraft('')
            setManualError(undefined)
          }
        }

        const loadState = async (options = {}) => {
          const silent = options.silent === true
          const seq = seqRef.current + 1
          seqRef.current = seq
          if (!silent) {
            setLoadError(undefined)
            setPhase(current => (current === 'ready' ? current : 'loading'))
          }
          const controller = bagRef.current?.open()
          let result
          try {
            result = await api.getState(controller?.signal)
          } finally {
            bagRef.current?.release(controller)
          }
          if (!mountedRef.current || seq !== seqRef.current) return result
          if (result.aborted === true) return result
          if (result.ok === true) {
            applyState(result.state)
          } else if (silent !== true) {
            const message = describeFailure(tRef.current, result)
            if (stateRef.current !== undefined) {
              setNotice({ tone: 'error', text: tRef.current('loadFailed', { message }) })
            } else {
              setPhase('error')
              setLoadError(message)
            }
          }
          return result
        }

        useEffect(() => {
          mountedRef.current = true
          void loadState()
          return () => {
            mountedRef.current = false
            bagRef.current?.abortAll()
          }
        }, [])

        const loggedIn = state !== null && typeof state === 'object' && state.loggedIn === true
        const loginPending = state !== null && typeof state === 'object' && state.login?.pending === true
        const pendingAuthActive = pendingAuth !== undefined
        const polling = !loggedIn && (loginPending || pendingAuthActive)

        useEffect(() => {
          if (!polling) return undefined
          let cancelled = false
          let inflight = false
          const tick = async () => {
            if (cancelled || inflight || !mountedRef.current) return
            inflight = true
            const controller = bagRef.current?.open()
            let result
            try {
              result = await api.getState(controller?.signal)
            } finally {
              bagRef.current?.release(controller)
              inflight = false
            }
            if (cancelled || !mountedRef.current || result.aborted === true || result.ok !== true) return
            const next = result.state
            if (next.loggedIn === true) {
              applyState(next)
              return
            }
            if (next.login?.pending === true) {
              applyState(next)
              return
            }
            // The attempt ended without a session: surface the host's error
            // (rendered from state.login.error) or explain that it expired.
            const hadError = next.login?.error !== null && next.login?.error !== undefined
            if (!hadError && pendingAuthActive) {
              setNotice({ tone: 'info', text: tRef.current('loginPendingEnded') })
            }
            setPendingAuth(undefined)
            setManualOpen(false)
            setCallbackDraft('')
            setManualError(undefined)
            setState(next)
            setPhase('ready')
            setLoadError(undefined)
          }
          const timer = setInterval(() => { void tick() }, PENDING_POLL_MS)
          return () => {
            cancelled = true
            clearInterval(timer)
          }
        }, [polling])

        useEffect(() => {
          if (phase !== 'ready' || state === undefined || state === null || typeof state !== 'object') return
          const nextLoggedIn = state.loggedIn === true
          if (lastLoggedInRef.current === false && nextLoggedIn) {
            setNotice({ tone: 'success', text: tRef.current('signedInNotice') })
          }
          lastLoggedInRef.current = nextLoggedIn
        }, [state, phase])

        const authorizeUrl = typeof pendingAuth?.authorizeUrl === 'string' && pendingAuth.authorizeUrl !== ''
          ? pendingAuth.authorizeUrl
          : (typeof state?.login?.authorizeUrl === 'string' ? state.login.authorizeUrl : undefined)
        const manualOnly = pendingAuth?.manualOnly === true || state?.login?.manualOnly === true
        const callbackPort = finiteNumber(pendingAuth?.callbackPort)
          ?? finiteNumber(state?.login?.callbackPort)
          ?? 51121
        const expiresAt = finiteNumber(pendingAuth?.expiresAt) ?? finiteNumber(state?.login?.expiresAt)

        useEffect(() => {
          if (!loggedIn && (loginPending || pendingAuthActive) && manualOnly && !manualOpen) setManualOpen(true)
          // manualOpen is intentionally read but not a dependency: closing the
          // disclosure must not immediately reopen it while manualOnly holds.
        }, [loggedIn, loginPending, pendingAuthActive, manualOnly])

        const onLogin = async () => {
          if (busy !== undefined) return
          setBusy('login')
          setNotice(undefined)
          setManualError(undefined)
          const result = await api.startLogin(getLang())
          if (!mountedRef.current) return
          setBusy(undefined)
          if (result.ok !== true) {
            if (result.aborted === true) return
            if (result.code === 'already_logged_in') {
              setNotice({ tone: 'info', text: t('loginAlreadySignedIn') })
              void loadState({ silent: true })
              return
            }
            setNotice({
              tone: 'error',
              text: t('loginStartFailed', { message: describeFailure(t, result) }),
            })
            return
          }
          setPendingAuth({
            authorizeUrl: result.authorizeUrl,
            manualOnly: result.manualOnly === true,
            callbackPort: result.callbackPort,
            expiresAt: result.expiresAt,
          })
          if (result.manualOnly === true) setManualOpen(true)
          // Auto-open is best-effort; the explicit anchor above is the fallback
          // when a popup blocker or the browser refuses the blank window.
          if (typeof window !== 'undefined' && typeof window.open === 'function') {
            try {
              window.open(result.authorizeUrl, '_blank', 'noopener')
            } catch {
              // The pending card keeps the explicit Google sign-in link.
            }
          }
          await loadState({ silent: true })
        }

        const onCallbackChange = (event) => {
          setCallbackDraft(event?.target?.value ?? '')
          setManualError(undefined)
        }

        const onManualToggle = (event) => {
          const open = event?.currentTarget?.open ?? event?.target?.open
          if (typeof open === 'boolean') setManualOpen(open)
        }

        const onComplete = async (event) => {
          if (event !== undefined && event !== null && typeof event.preventDefault === 'function') event.preventDefault()
          if (busy !== undefined) return
          const callback = callbackDraft.trim()
          if (callback === '') {
            setManualError(t('loginManualEmpty'))
            return
          }
          setBusy('complete')
          setNotice(undefined)
          setManualError(undefined)
          const result = await api.completeLogin(callback)
          if (!mountedRef.current) return
          setBusy(undefined)
          if (result.ok !== true) {
            if (result.aborted === true) return
            setNotice({
              tone: 'error',
              text: t('loginCompleteFailed', { message: describeFailure(t, result) }),
            })
            return
          }
          setPendingAuth(undefined)
          setManualOpen(false)
          setCallbackDraft('')
          setManualError(undefined)
          applyState(result.state)
          setNotice({ tone: 'success', text: t('signedInNotice') })
        }

        const onCancel = async () => {
          if (busy !== undefined) return
          setBusy('cancel')
          setNotice(undefined)
          const result = await api.cancelLogin()
          if (!mountedRef.current) return
          setBusy(undefined)
          if (result.ok !== true) {
            if (result.aborted === true) return
            setNotice({
              tone: 'error',
              text: t('loginCancelFailed', { message: describeFailure(t, result) }),
            })
            return
          }
          setPendingAuth(undefined)
          setManualOpen(false)
          setCallbackDraft('')
          setManualError(undefined)
          applyState(result.state)
          setNotice({ tone: 'info', text: t('loginCancelled') })
        }

        const onLogout = async () => {
          if (busy !== undefined) return
          setBusy('logout')
          setNotice(undefined)
          const result = await api.logout()
          if (!mountedRef.current) return
          setBusy(undefined)
          if (result.ok !== true) {
            if (result.aborted === true) return
            setNotice({
              tone: 'error',
              text: t('logoutFailed', { message: describeFailure(t, result) }),
            })
            return
          }
          setPendingAuth(undefined)
          setManualOpen(false)
          setCallbackDraft('')
          setManualError(undefined)
          setProxyDraft(undefined)
          setImageDraft(undefined)
          const warning = typeof result.warning === 'string' && result.warning !== '' ? result.warning : undefined
          const loaded = await loadState({ silent: true })
          if (loaded?.ok === true) {
            setNotice(warning === undefined
              ? { tone: 'success', text: t('logoutDone') }
              : { tone: 'warn', text: t('logoutWarning', { message: warning }) })
            return
          }
          if (loaded?.aborted === true) return
          // The Host already cleared the session; reflect it even if the
          // follow-up state read failed.
          setState((current) => {
            if (current === null || current === undefined || typeof current !== 'object') return current
            return {
              ...current,
              loggedIn: false,
              account: null,
              quota: null,
              login: { ...(current.login ?? {}), pending: false, authorizeUrl: null, manualOnly: false, error: null },
            }
          })
          setPhase('ready')
          setNotice({
            tone: 'warn',
            text: t('logoutReloadFailed', { message: describeFailure(t, loaded ?? {}) }),
          })
        }

        const onRefreshQuota = async () => {
          if (busy !== undefined) return
          setBusy('quota')
          setNotice(undefined)
          const result = await api.refreshQuota()
          if (!mountedRef.current) return
          setBusy(undefined)
          if (result.ok !== true) {
            if (result.aborted === true) return
            setNotice({
              tone: 'error',
              text: t('quotaRefreshFailed', { message: describeFailure(t, result) }),
            })
            return
          }
          if (result.state !== undefined) {
            applyState(result.state)
          } else {
            setState(current => (current === null || current === undefined ? current : { ...current, quota: result.quota }))
          }
          setNotice({ tone: 'success', text: t('quotaUpdatedNotice') })
        }

        const onSavePrefs = async (event) => {
          if (event !== undefined && event !== null && typeof event.preventDefault === 'function') event.preventDefault()
          if (busy !== undefined) return
          const derivedProxy = state?.preferences?.proxySource === 'settings' && typeof state?.preferences?.proxy === 'string'
            ? state.preferences.proxy
            : ''
          const derivedImage = state?.preferences?.imageModelSource === 'settings' && typeof state?.preferences?.imageModel === 'string'
            ? state.preferences.imageModel
            : ''
          const proxy = proxyDraft === undefined ? derivedProxy : proxyDraft
          const imageModel = imageDraft === undefined ? derivedImage : imageDraft
          setBusy('prefs')
          setNotice(undefined)
          const result = await api.savePreferences({ proxy: proxy.trim(), imageModel })
          if (!mountedRef.current) return
          setBusy(undefined)
          if (result.ok !== true) {
            if (result.aborted === true) return
            let text
            if (result.code === 'invalid_proxy') text = t('prefsInvalidProxy')
            else if (result.code === 'unknown_image_model') text = t('prefsUnknownImageModel', { message: describeFailure(t, result) })
            else text = t('prefsSaveFailed', { message: describeFailure(t, result) })
            setNotice({ tone: 'error', text })
            return
          }
          setProxyDraft(undefined)
          setImageDraft(undefined)
          if (result.state !== undefined) applyState(result.state)
          else void loadState({ silent: true })
          setNotice({ tone: 'success', text: t('prefsSaved') })
        }

        const onClearPrefs = async () => {
          if (busy !== undefined) return
          setBusy('prefsClear')
          setNotice(undefined)
          const result = await api.savePreferences({ proxy: '', imageModel: '' })
          if (!mountedRef.current) return
          setBusy(undefined)
          if (result.ok !== true) {
            if (result.aborted === true) return
            setNotice({
              tone: 'error',
              text: t('prefsSaveFailed', { message: describeFailure(t, result) }),
            })
            return
          }
          setProxyDraft(undefined)
          setImageDraft(undefined)
          if (result.state !== undefined) applyState(result.state)
          else void loadState({ silent: true })
          setNotice({ tone: 'success', text: t('prefsCleared') })
        }

        const onRetry = () => {
          if (busy !== undefined) return
          void loadState()
        }

        const preferences = state !== null && typeof state === 'object' && state.preferences !== null && typeof state.preferences === 'object'
          ? state.preferences
          : {}
        const models = state !== null && typeof state === 'object' && state.models !== null && typeof state.models === 'object'
          ? state.models
          : {}
        const imageOptions = (Array.isArray(models.image) ? models.image : [])
          .filter(model => model !== null && typeof model === 'object' && typeof model.id === 'string' && model.id !== '')
        const derivedProxy = preferences.proxySource === 'settings' && typeof preferences.proxy === 'string' ? preferences.proxy : ''
        const proxyValue = proxyDraft === undefined ? derivedProxy : proxyDraft
        const derivedImage = preferences.imageModelSource === 'settings' && typeof preferences.imageModel === 'string'
          ? preferences.imageModel
          : ''
        const rawImageValue = imageDraft === undefined ? derivedImage : imageDraft
        const imageValue = rawImageValue === '' || imageOptions.some(model => model.id === rawImageValue) ? rawImageValue : ''
        const effectiveImageModel = typeof models.imageModel === 'string' && models.imageModel !== ''
          ? models.imageModel
          : (typeof preferences.imageModel === 'string' ? preferences.imageModel : '')
        const imageModelSource = preferences.imageModelSource ?? models.imageModelSource ?? 'fallback'
        const usage = normalizeUsage(state)
        const loginError = state?.login?.error ?? undefined
        const warnings = Array.isArray(state?.warnings) ? state.warnings.filter(warning => typeof warning === 'string' && warning !== '') : []
        const statusState = loggedIn ? 'ok' : (loginPending || pendingAuthActive) ? 'warn' : 'off'
        const statusText = state === undefined
          ? (phase === 'error' ? t('stateUnknown') : t('stateLoading'))
          : loggedIn ? t('stateLoggedIn') : (loginPending || pendingAuthActive) ? t('statePending') : t('stateLoggedOut')
        const pendingVisible = !loggedIn && (loginPending || pendingAuthActive)
        const hasLocalUsage = (finiteNumber(usage.total.requests) ?? 0) > 0
          || usage.series.some(entry => (finiteNumber(entry?.requests) ?? 0) > 0 || (finiteNumber(entry?.images) ?? 0) > 0)
        const preferencesCard = renderPreferencesCard({
          t,
          preferences,
          proxyValue,
          imageValue,
          imageOptions,
          effectiveImageModel,
          imageModelSource,
          busy,
          proxyId,
          imageModelId,
          onProxyChange: (event) => { setProxyDraft(event?.target?.value ?? ''); setNotice(undefined) },
          onImageChange: (event) => { setImageDraft(event?.target?.value ?? ''); setNotice(undefined) },
          onSave: onSavePrefs,
          onClear: onClearPrefs,
        })

        let body
        if (state === undefined && phase === 'error') {
          body = h('section', { className: 'dsh-gm-card', 'aria-label': t('pageTitle') },
            h('p', { className: 'dsh-gm-error', role: 'alert' },
              t('loadFailed', { message: typeof loadError === 'string' && loadError !== '' ? loadError : t('unknownError') })),
            h('div', { className: 'dsh-gm-actions' },
              h('button', {
                type: 'button',
                className: 'dsh-gm-btn',
                'data-primary': 'true',
                disabled: busy !== undefined,
                onClick: onRetry,
              }, t('retry'))))
        } else if (state === undefined) {
          body = h('section', { className: 'dsh-gm-card', 'aria-label': t('pageTitle') },
            h('p', { className: 'dsh-gm-prose', role: 'status' }, t('loading')))
        } else if (pendingVisible) {
          body = h(Fragment, null,
            renderPendingCard({
              t,
              busy,
              authorizeUrl,
              manualOnly,
              callbackPort,
              expiresAt,
              manualOpen,
              callbackDraft,
              manualError,
              loginError,
              onManualToggle,
              onCallbackChange,
              onComplete,
              onCancel,
              inputId: callbackId,
            }),
            preferencesCard,
            hasLocalUsage ? renderUsageCard({ t, usage }) : null,
            renderDisclaimerCard({ t, version: state.version }))
        } else if (loggedIn) {
          body = h(Fragment, null,
            renderAccountCard({ t, account: state.account, busy, onLogout }),
            renderQuotaCard({ t, quota: state.quota, busy, onRefreshQuota }),
            renderUsageCard({ t, usage }),
            preferencesCard,
            renderDisclaimerCard({ t, version: state.version }))
        } else {
          body = h(Fragment, null,
            renderLoginCard({ t, busy, loginError, onLogin }),
            preferencesCard,
            hasLocalUsage ? renderUsageCard({ t, usage }) : null,
            renderDisclaimerCard({ t, version: state.version }))
        }

        return h(Fragment, null,
          h('style', { key: 'dsh-gm-page-style' }, PAGE_CSS),
          h('section', { className: 'dsh-gm-page', 'aria-labelledby': titleId },
            renderPageHeader(t, titleId, statusState, statusText),
            renderNotice(notice),
            warnings.map((warning, index) => h('p', {
              className: 'dsh-gm-notice',
              'data-tone': 'warn',
              role: 'status',
              key: `warning:${index}`,
            }, warning)),
            body))
      }
    }

    // ---------------------------------------------------------------------
    // Composer quota pill + trigger-anchored popover
    // ---------------------------------------------------------------------

    /**
     * @param {number} value - candidate coordinate.
     * @param {number} min - lower bound.
     * @param {number} max - upper bound.
     * @returns {number} clamped coordinate.
     */
    function clampCoordinate(value, min, max) {
      return Math.max(min, Math.min(value, Math.max(min, max)))
    }

    /**
     * Place the popover above the pill when it fits, else below, clamped to the
     * viewport with a minimum edge margin.
     * @param {{ left: number, top: number, bottom: number }} anchor - trigger rect.
     * @param {{ width: number, height: number }} panel - popover rect.
     * @param {{ width: number, height: number }} viewport - window size.
     * @returns {{ left: number, top: number }} fixed viewport coordinates.
     */
    function popoverPosition(anchor, panel, viewport) {
      const left = clampCoordinate(anchor.left, POPOVER_MARGIN, viewport.width - POPOVER_MARGIN - panel.width)
      const above = anchor.top - POPOVER_GAP - panel.height
      const below = anchor.bottom + POPOVER_GAP
      let top
      if (above >= POPOVER_MARGIN) top = above
      else if (below + panel.height <= viewport.height - POPOVER_MARGIN) top = below
      else top = clampCoordinate(below, POPOVER_MARGIN, viewport.height - POPOVER_MARGIN - panel.height)
      return { left, top }
    }

    /**
     * Build the composer-dock quota badge bound to the route client.
     * @param {object} baseApi - API operations (props.api may override in tests).
     * @returns {Function} React component for `conversation.composer.dock`.
     */
    function createQuotaBadge(baseApi) {
      return function GeminiQuotaBadge(props = {}) {
        const t = resolveTranslate(props.t)
        const api = props.api ?? baseApi
        const { readModel, subscribeModel } = props
        const idBase = useId()
        const panelId = `${idBase}-quota-panel`
        const tRef = useRef(t)
        tRef.current = t
        const mountedRef = useRef(true)
        const bagRef = useRef(null)
        if (bagRef.current === null) bagRef.current = createControllerBag()
        const modelSeqRef = useRef(0)
        const quotaSeqRef = useRef(0)
        const readInflightRef = useRef(null)
        const forceInflightRef = useRef(null)
        const lastForcedAtRef = useRef(0)
        const triggerRef = useRef(null)
        const panelRef = useRef(null)
        const focusedRef = useRef(false)
        const providerRef = useRef(undefined)
        const quotaStateRef = useRef(undefined)
        const syncModelRef = useRef(null)
        const readQuotaRef = useRef(null)
        const forceRefreshRef = useRef(null)

        const [provider, setProvider] = useState(undefined)
        const [phase, setPhase] = useState('idle')
        const [quotaState, setQuotaState] = useState(undefined)
        const [error, setError] = useState(undefined)
        const [open, setOpen] = useState(false)
        const [refreshing, setRefreshing] = useState(false)
        const [refreshError, setRefreshError] = useState(undefined)
        const [position, setPosition] = useState(null)
        providerRef.current = provider
        quotaStateRef.current = quotaState

        const syncModel = async (allowLoad = true) => {
          const seq = ++modelSeqRef.current
          let selection
          try {
            selection = typeof readModel === 'function'
              ? await readModel(allowLoad ? { load: true } : { load: false })
              : undefined
          } catch {
            selection = undefined
          }
          if (!mountedRef.current || seq !== modelSeqRef.current) return
          const next = selection !== null && selection !== undefined
            && typeof selection.provider === 'string' && selection.provider !== ''
            ? selection.provider
            : null
          setProvider(current => (current === next ? current : next))
        }
        syncModelRef.current = syncModel

        const applyQuotaState = (next) => {
          if (!mountedRef.current) return
          setQuotaState(next)
          setPhase('ready')
          setError(undefined)
          setRefreshError(undefined)
          if (next === null || typeof next !== 'object' || next.loggedIn !== true) setOpen(false)
        }

        const readQuota = async (options = {}) => {
          if (forceInflightRef.current !== null) return forceInflightRef.current
          if (readInflightRef.current !== null) return readInflightRef.current
          const silent = options.silent === true
          if (!silent && quotaStateRef.current === undefined) {
            setPhase(current => (current === 'ready' ? current : 'loading'))
          }
          const promise = (async () => {
            const seq = ++quotaSeqRef.current
            const controller = bagRef.current?.open()
            let result
            try {
              result = await api.getState(controller?.signal)
            } finally {
              bagRef.current?.release(controller)
            }
            if (!mountedRef.current || seq !== quotaSeqRef.current || result.aborted === true) return result
            if (result.ok === true) {
              applyQuotaState(result.state)
            } else {
              const message = describeFailure(tRef.current, result)
              if (quotaStateRef.current === undefined) {
                setError(message)
                setPhase('error')
              } else {
                setRefreshError(message)
              }
            }
            return result
          })()
          readInflightRef.current = promise
          try {
            return await promise
          } finally {
            if (readInflightRef.current === promise) readInflightRef.current = null
          }
        }
        readQuotaRef.current = readQuota

        const forceRefresh = async () => {
          if (forceInflightRef.current !== null) return forceInflightRef.current
          lastForcedAtRef.current = Date.now()
          setRefreshing(true)
          setRefreshError(undefined)
          const promise = (async () => {
            const seq = ++quotaSeqRef.current
            const controller = bagRef.current?.open()
            let result
            try {
              result = await api.refreshQuota()
            } finally {
              bagRef.current?.release(controller)
            }
            if (!mountedRef.current || seq !== quotaSeqRef.current) return result
            if (result.aborted === true) return result
            if (result.ok === true) {
              if (result.state !== undefined) {
                applyQuotaState(result.state)
              } else {
                setQuotaState(current => (current === null || current === undefined ? current : { ...current, quota: result.quota }))
                setPhase('ready')
                setError(undefined)
                setRefreshError(undefined)
              }
            } else {
              const message = describeFailure(tRef.current, result)
              setRefreshError(message)
              if (quotaStateRef.current === undefined) {
                setError(message)
                setPhase('error')
              }
            }
            return result
          })()
          forceInflightRef.current = promise
          try {
            return await promise
          } finally {
            if (forceInflightRef.current === promise) forceInflightRef.current = null
            if (mountedRef.current) setRefreshing(false)
          }
        }
        forceRefreshRef.current = forceRefresh

        useEffect(() => {
          mountedRef.current = true
          let disposed = false
          let unsubscribe
          function ensureSubscription() {
            if (disposed || typeof unsubscribe === 'function' || typeof subscribeModel !== 'function') return
            // The optional modelDirectories service may appear after this plugin
            // mounts; retry the subscription on each wake until it resolves.
            try {
              unsubscribe = subscribeModel(() => { reloadModel(false) })
            } catch {
              unsubscribe = undefined
            }
          }
          function reloadModel(allowLoad = true) {
            if (disposed) return
            ensureSubscription()
            void syncModelRef.current?.(allowLoad)
          }
          reloadModel(true)
          const onWake = () => {
            if (disposed) return
            reloadModel(true)
            if (providerRef.current === PROVIDER_ID) void readQuotaRef.current?.({ silent: true })
          }
          const onVisibility = () => {
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
            onWake()
          }
          const timer = setInterval(() => {
            if (disposed) return
            reloadModel(true)
            if (providerRef.current === PROVIDER_ID) void readQuotaRef.current?.({ silent: true })
          }, BADGE_POLL_MS)
          if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            window.addEventListener('focus', onWake)
          }
          if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
            document.addEventListener('visibilitychange', onVisibility)
          }
          return () => {
            disposed = true
            mountedRef.current = false
            clearInterval(timer)
            if (typeof unsubscribe === 'function') {
              try {
                unsubscribe()
              } catch {
                // The directory may already be disposed with its session scope.
              }
            }
            if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
              window.removeEventListener('focus', onWake)
            }
            if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
              document.removeEventListener('visibilitychange', onVisibility)
            }
            bagRef.current?.abortAll()
          }
        }, [])

        useEffect(() => {
          if (provider !== PROVIDER_ID) {
            setPhase('idle')
            setQuotaState(undefined)
            setError(undefined)
            setRefreshError(undefined)
            setRefreshing(false)
            setOpen(false)
            return undefined
          }
          setPhase('loading')
          setError(undefined)
          setRefreshError(undefined)
          void readQuotaRef.current?.({ silent: false })
          return undefined
        }, [provider])

        const hidden = provider !== PROVIDER_ID
          || (quotaState !== undefined && quotaState !== null && quotaState.loggedIn !== true)
        useEffect(() => {
          if (hidden && open) setOpen(false)
        }, [hidden, open])

        useEffect(() => {
          if (!open) return undefined
          const onKeyDown = (event) => {
            if (event.key !== 'Escape') return
            setOpen(false)
            try {
              triggerRef.current?.focus?.()
            } catch {
              // Focus return is best-effort.
            }
          }
          const onPointerDown = (event) => {
            const target = event.target
            const trigger = triggerRef.current
            const panel = panelRef.current
            if (trigger !== null && trigger !== undefined && typeof trigger.contains === 'function' && trigger.contains(target)) return
            if (panel !== null && panel !== undefined && typeof panel.contains === 'function' && panel.contains(target)) return
            setOpen(false)
          }
          if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
            document.addEventListener('keydown', onKeyDown)
            document.addEventListener('pointerdown', onPointerDown, true)
          }
          return () => {
            if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
              document.removeEventListener('keydown', onKeyDown)
              document.removeEventListener('pointerdown', onPointerDown, true)
            }
          }
        }, [open])

        useLayoutEffect(() => {
          if (!open) {
            setPosition(null)
            return undefined
          }
          const trigger = triggerRef.current
          const panel = panelRef.current
          if (trigger === null || trigger === undefined || panel === null || panel === undefined) return undefined
          const place = () => {
            const anchor = trigger.getBoundingClientRect()
            const rect = panel.getBoundingClientRect()
            const viewport = {
              width: typeof window !== 'undefined' && typeof window.innerWidth === 'number' ? window.innerWidth : 1024,
              height: typeof window !== 'undefined' && typeof window.innerHeight === 'number' ? window.innerHeight : 768,
            }
            const next = popoverPosition(anchor, rect, viewport)
            setPosition(previous => (
              previous !== null && previous.left === next.left && previous.top === next.top ? previous : next
            ))
          }
          place()
          if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            window.addEventListener('resize', place)
            window.addEventListener('scroll', place, true)
          }
          let observer
          if (typeof ResizeObserver === 'function') {
            observer = new ResizeObserver(place)
            try {
              observer.observe(trigger)
              observer.observe(panel)
            } catch {
              // Measurement follows the next resize event when observation fails.
            }
          }
          return () => {
            if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
              window.removeEventListener('resize', place)
              window.removeEventListener('scroll', place, true)
            }
            try {
              observer?.disconnect?.()
            } catch {
              // Ignore teardown races.
            }
          }
        }, [open])

        // Move focus into the measured popover once per open so keyboard users
        // begin inside the dialog; Escape/close return focus to the pill.
        useEffect(() => {
          if (!open) {
            focusedRef.current = false
            return
          }
          if (position === null || focusedRef.current) return
          focusedRef.current = true
          try {
            panelRef.current?.focus?.({ preventScroll: true })
          } catch {
            // Focus is best-effort; Tab still reaches the dialog's controls.
          }
        }, [open, position])

        if (provider !== PROVIDER_ID) return null
        if (quotaState !== undefined && quotaState !== null && quotaState.loggedIn !== true) return null

        const quota = quotaState?.quota ?? null
        const loading = quotaState === undefined && (phase === 'idle' || phase === 'loading')
        const failed = error !== undefined && quotaState === undefined
        const pillItems = pillBuckets(quota?.groups)
        const unavailable = quotaState !== undefined && (quota === null || quota.available === false || pillItems.length === 0)
        const low = !loading && !failed && !unavailable
          && pillItems.some(item => (remainingPercentOf(item.bucket) ?? 100) <= 10)
        const summary = loading
          ? t('badgeLoading')
          : failed
            ? t('badgeError')
            : unavailable
              ? t('badgeQuotaUnavailable')
              : pillItems.map(item => `${bucketPillLabel(item.bucket, t)} ${t('badgeRemainingValue', { percent: `${remainingPercentOf(item.bucket) ?? 0}%` })}`).join(', ')
        const ariaLabel = low ? t('badgeAriaLow', { summary }) : t('badgeAria', { summary })
        const pillState = loading ? 'loading' : failed ? 'error' : (unavailable || low) ? 'warn' : 'ready'
        const refreshingNow = refreshing || forceInflightRef.current !== null

        const toggleOpen = () => {
          if (open) {
            setOpen(false)
            return
          }
          setOpen(true)
          if (Date.now() - lastForcedAtRef.current >= FORCE_COOLDOWN_MS) {
            void forceRefreshRef.current?.()
          } else {
            void readQuotaRef.current?.({ silent: true })
          }
        }
        const closeAndFocus = () => {
          setOpen(false)
          try {
            triggerRef.current?.focus?.()
          } catch {
            // Focus return is best-effort.
          }
        }

        let popover = null
        if (open) {
          const fetchedAt = formatDateTime(quota?.fetchedAt)
          const stale = quota?.stale === true
          const errorText = refreshError !== undefined
            ? refreshError
            : (error !== undefined
              ? error
              : (typeof quota?.error === 'string' && quota.error !== '' ? quota.error : undefined))
          const groups = Array.isArray(quota?.groups) ? quota.groups : []
          const hasGroups = groups.some(group => group !== null && typeof group === 'object'
            && Array.isArray(group.buckets) && group.buckets.length > 0)
          const panel = h('div', {
            ref: panelRef,
            id: panelId,
            role: 'dialog',
            'aria-label': t('badgeQuotaTitle'),
            tabIndex: -1,
            className: 'dsh-gm-pop',
            style: position === null
              ? { left: 0, top: 0, visibility: 'hidden' }
              : { left: `${position.left}px`, top: `${position.top}px` },
          },
            h('div', { className: 'dsh-gm-pop-head' },
              h('h3', { className: 'dsh-gm-pop-title' }, t('badgeQuotaTitle')),
              h('button', {
                type: 'button',
                className: 'dsh-gm-pop-close',
                'aria-label': t('badgeClose'),
                onClick: closeAndFocus,
              }, '×')),
            h('div', { className: 'dsh-gm-pop-section' },
              h('p', { className: 'dsh-gm-meta' },
                fetchedAt === undefined ? t('badgeNeverUpdated') : t('badgeUpdatedAt', { time: fetchedAt }),
                stale ? ` · ${t('badgeStale')}` : '',
                low ? ` · ${t('badgeLow')}` : ''),
              errorText === undefined
                ? null
                : h('p', { className: 'dsh-gm-error', role: 'alert' },
                  refreshError !== undefined
                    ? t('badgeRefreshFailed', { message: errorText })
                    : t('badgeErrorDetail', { message: errorText }))),
            loading ? h('p', { className: 'dsh-gm-meta', role: 'status' }, t('badgeLoading')) : null,
            !loading && !hasGroups && errorText === undefined
              ? h('p', { className: 'dsh-gm-meta' }, t('badgeNoGroups'))
              : null,
            hasGroups ? renderQuotaGroups(groups, t) : null,
            h('div', { className: 'dsh-gm-pop-foot' },
              h('span', { className: 'dsh-gm-meta' }, t('badgeHint')),
              h('button', {
                type: 'button',
                className: 'dsh-gm-btn',
                disabled: refreshingNow,
                'aria-busy': refreshingNow ? true : undefined,
                onClick: () => { void forceRefreshRef.current?.() },
              }, refreshingNow ? t('badgeRefreshing') : t('badgeRefresh'))))
          popover = typeof document !== 'undefined' && document.body !== undefined && document.body !== null && typeof createPortal === 'function'
            ? createPortal(panel, document.body)
            : panel
        }

        return h(Fragment, null,
          h('style', { key: 'dsh-gm-badge-style' }, BADGE_CSS),
          h('span', { className: 'dsh-gm-badge' },
            h('button', {
              type: 'button',
              ref: triggerRef,
              className: 'dsh-gm-pill',
              'data-state': pillState,
              'data-low': low ? 'true' : 'false',
              'aria-haspopup': 'dialog',
              'aria-expanded': open,
              'aria-controls': open ? panelId : undefined,
              'aria-label': ariaLabel,
              title: ariaLabel,
              'aria-busy': loading || refreshingNow ? true : undefined,
              onClick: toggleOpen,
            },
              h('span', { className: 'dsh-gm-pill-dot', 'aria-hidden': true }),
              h('span', { className: 'dsh-gm-pill-brand' }, 'Gemini'),
              loading
                ? h('span', { className: 'dsh-gm-pill-muted' }, t('badgeLoading'))
                : failed
                  ? h('span', { className: 'dsh-gm-pill-warn' }, t('badgeError'))
                  : unavailable
                    ? h('span', { className: 'dsh-gm-pill-warn' }, t('badgeQuotaUnavailable'))
                    : pillItems.map((item, index) => h(Fragment, {
                      key: `${typeof item.bucket.id === 'string' ? item.bucket.id : 'bucket'}:${index}`,
                    },
                      index > 0 ? h('span', { className: 'dsh-gm-pill-sep', 'aria-hidden': true }, '·') : null,
                      h('span', { className: 'dsh-gm-pill-win' },
                        h('span', { className: 'dsh-gm-pill-win-label' }, bucketPillLabel(item.bucket, t)),
                        h('span', { className: 'dsh-gm-pill-win-value' }, t('badgeRemainingValue', { percent: `${remainingPercentOf(item.bucket) ?? 0}%` }))))),
              refreshingNow && !loading
                ? h('span', { className: 'dsh-gm-pill-muted', 'aria-hidden': true }, '…')
                : null),
            popover))
      }
    }

    // ---------------------------------------------------------------------
    // image_generate inline toolview
    // ---------------------------------------------------------------------

    /**
     * Read prompt, reference count, and display arguments from partial or
     * settled arguments (`args.value()` first, raw JSON fallback).
     * @param {object} block - tool call block.
     * @returns {{ prompt: string, fullPrompt: string, referenceCount: number, model: string, aspectRatio: string, imageSize: string }} call facts.
     */
    function readToolArgs(block) {
      let prompt = ''
      let referenceCount = 0
      let model = ''
      let aspectRatio = ''
      let imageSize = ''
      const args = block?.args
      if (args !== null && args !== undefined && typeof args === 'object') {
        try {
          let candidate
          if (typeof args.textPrefix === 'function') candidate = args.textPrefix('prompt', 400)
          if (typeof candidate !== 'string' || candidate === '') {
            if (typeof args.value === 'function') {
              const value = args.value('prompt')
              if (typeof value === 'string') candidate = value
            }
          }
          if (typeof candidate === 'string') prompt = candidate
          if (typeof args.value === 'function') {
            const references = args.value('referenceImages')
            if (Array.isArray(references)) referenceCount = references.length
            const modelValue = args.value('model')
            if (typeof modelValue === 'string') model = modelValue.trim()
            const aspectValue = args.value('aspectRatio')
            if (typeof aspectValue === 'string') aspectRatio = aspectValue.trim()
            const sizeValue = args.value('imageSize')
            if (typeof sizeValue === 'string') imageSize = sizeValue.trim()
          }
        } catch {
          // A malformed partial view still renders the row without its arguments.
        }
      }
      const raw = typeof block?.call?.argsRaw === 'string'
        ? block.call.argsRaw
        : (typeof block?.argsRaw === 'string' ? block.argsRaw : undefined)
      const needsRaw = prompt === '' || referenceCount === 0 || model === '' || aspectRatio === '' || imageSize === ''
      if (needsRaw && raw !== undefined && raw !== '') {
        try {
          const parsed = JSON.parse(raw)
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            if (prompt === '' && typeof parsed.prompt === 'string') prompt = parsed.prompt
            if (referenceCount === 0 && Array.isArray(parsed.referenceImages)) referenceCount = parsed.referenceImages.length
            if (model === '' && typeof parsed.model === 'string') model = parsed.model.trim()
            if (aspectRatio === '' && typeof parsed.aspectRatio === 'string') aspectRatio = parsed.aspectRatio.trim()
            if (imageSize === '' && typeof parsed.imageSize === 'string') imageSize = parsed.imageSize.trim()
          }
        } catch {
          // Malformed argument JSON never breaks the row.
        }
      }
      const collapsed = prompt.replace(/\s+/g, ' ').trim()
      return {
        prompt: collapsed.length > PROMPT_MAX ? `${collapsed.slice(0, PROMPT_MAX - 1)}…` : collapsed,
        fullPrompt: collapsed,
        referenceCount,
        model,
        aspectRatio,
        imageSize,
      }
    }

    /**
     * Whether a saved-path candidate looks like a filesystem path rather than a
     * sentence or URL from a model note.
     * @param {string} value - candidate bullet text.
     * @returns {boolean} path-like.
     */
    function looksLikeSavedPath(value) {
      if (typeof value !== 'string') return false
      const trimmed = value.trim()
      if (trimmed === '' || /^(https?|data|blob):/i.test(trimmed)) return false
      if (/^(\/|[A-Za-z]:[\\/]|\\\\)/.test(trimmed)) return true
      return /[\\/]/.test(trimmed) && /\.[A-Za-z0-9]{1,8}$/.test(trimmed)
    }

    /**
     * Collect saved paths only from the leading `Saved N image(s):` bullet
     * block: the block ends at the first blank line or non-bullet line, and
     * non-path bullets are skipped so model-note bullets never become paths.
     * @param {string} text - rendered tool output.
     * @returns {string[]} saved paths in source order.
     */
    function extractSavedPaths(text) {
      const lines = text.split('\n')
      const headerIndex = lines.findIndex(line => /^\s*Saved\s+\d+\s+image(?:\(s\))?:\s*$/i.test(line))
      if (headerIndex < 0) return []
      const paths = []
      for (let index = headerIndex + 1; index < lines.length; index += 1) {
        const line = lines[index]
        if (line.trim() === '') break
        const match = /^\s*[-*]\s+(.+?)\s*$/.exec(line)
        if (match === null) break
        const candidate = match[1].trim()
        if (looksLikeSavedPath(candidate) && !paths.includes(candidate)) paths.push(candidate)
      }
      return paths
    }

    /**
     * Extract the complete (possibly multi-line) model note after `Gemini:`.
     * @param {string} text - rendered tool output.
     * @returns {string} full note, or '' when absent.
     */
    function extractModelNote(text) {
      const lines = text.split('\n')
      for (let index = 0; index < lines.length; index += 1) {
        if (!/^Gemini:/.test(lines[index])) continue
        const first = lines[index].replace(/^Gemini:[ \t]?/, '')
        const rest = lines.slice(index + 1)
        return [first, ...rest].join('\n').replace(/[ \t]+$/gm, '').trimEnd()
      }
      return ''
    }

    /**
     * Extract the reusable `image_generate.referenceImages` JSON from the
     * rendered output, pretty-printed when it parses.
     * @param {string} text - rendered tool output.
     * @returns {string | undefined} displayable reference JSON.
     */
    function extractReusableReferences(text) {
      const match = /^Image references \(for image_generate\.referenceImages\):\s*(.*)$/m.exec(text)
      if (match === null) return undefined
      const payload = match[1].trim()
      if (payload === '') return undefined
      try {
        return JSON.stringify(JSON.parse(payload), null, 2)
      } catch {
        return payload
      }
    }

    /**
     * Extract generated image attachments, saved paths, error line, full model
     * note and reusable references from a settled ToolResultNode, tolerating
     * missing or malformed content.
     * @param {object} block - settled tool result block.
     * @returns {{ images: object[], paths: string[], joined: string, errorLine: string, note: string, references: string | undefined }} result facts.
     */
    function readToolResult(block) {
      const content = Array.isArray(block?.content) ? block.content : []
      const texts = []
      const images = []
      const seen = new Set()
      for (const part of content) {
        if (part === null || part === undefined || typeof part !== 'object') continue
        if (part.type === 'text' && typeof part.text === 'string' && part.text !== '') {
          texts.push(part.text)
        } else if (part.type === 'image' && part.attachment !== null && typeof part.attachment === 'object'
          && typeof part.attachment.attachmentId === 'string' && part.attachment.attachmentId !== '') {
          if (!seen.has(part.attachment.attachmentId)) {
            seen.add(part.attachment.attachmentId)
            images.push(part.attachment)
          }
        }
      }
      const joined = texts.join('\n')
      const firstLine = joined.split('\n').map(line => line.trim()).find(line => line !== '') ?? ''
      const errorFallback = block?.error !== null && block?.error !== undefined && typeof block.error === 'object'
        ? [block.error.name, block.error.code].filter(part => typeof part === 'string' && part !== '').join(': ')
        : ''
      return {
        images,
        paths: extractSavedPaths(joined),
        joined: joined.trim(),
        errorLine: firstLine !== '' ? firstLine : errorFallback,
        note: extractModelNote(joined),
        references: extractReusableReferences(joined),
      }
    }

    /**
     * @param {unknown} loadImage - owner-provided Gateway image loader.
     * @param {object} attachment - durable image reference.
     * @returns {string | null} synchronously cached URL, when the loader offers one.
     */
    function peekImageUrl(loadImage, attachment) {
      if (typeof loadImage !== 'function' || typeof loadImage.peek !== 'function') return null
      try {
        const cached = loadImage.peek(attachment)
        return typeof cached === 'string' && cached !== '' ? cached : null
      } catch {
        return null
      }
    }

    /**
     * One locally loaded generated-image tile with loading, retry, and
     * click-to-enlarge behavior.
     * @param {object} props - tile inputs.
     * @returns {object} tile element.
     */
    function LocalImageTile({ attachment, loadImage, t, onOpen }) {
      const [src, setSrc] = useState(() => peekImageUrl(loadImage, attachment))
      const [failed, setFailed] = useState(false)
      const [attempt, setAttempt] = useState(0)
      useEffect(() => {
        if (src !== null) return undefined
        if (typeof loadImage !== 'function') {
          setFailed(true)
          return undefined
        }
        let live = true
        setFailed(false)
        let pending
        try {
          pending = loadImage(attachment)
        } catch {
          setFailed(true)
          return undefined
        }
        Promise.resolve(pending).then((url) => {
          if (!live) return
          if (typeof url === 'string' && url !== '') setSrc(url)
          else setFailed(true)
        }).catch(() => {
          if (live) setFailed(true)
        })
        return () => { live = false }
      }, [attachment, loadImage, attempt, src])
      const name = typeof attachment?.name === 'string' && attachment.name !== '' ? attachment.name : t('toolImageAlt')
      if (failed) {
        return h('button', {
          type: 'button',
          className: 'dsh-gm-tool-figure',
          'data-state': 'error',
          title: t('toolImageLoadFailed'),
          onClick: () => {
            setFailed(false)
            setAttempt(value => value + 1)
          },
        }, h('span', { className: 'dsh-gm-tool-fail' }, t('toolImageLoadFailed')))
      }
      if (src === null) {
        return h('div', { className: 'dsh-gm-tool-figure', 'data-state': 'loading', role: 'status' },
          h('span', { className: 'dsh-gm-tool-placeholder' }, t('toolImageLoading')))
      }
      return h('button', {
        type: 'button',
        className: 'dsh-gm-tool-figure',
        'data-state': 'ready',
        title: t('toolImageView'),
        'aria-label': `${t('toolImageView')}: ${name}`,
        onClick: (event) => onOpen(src, name, event?.currentTarget ?? null),
      }, h('img', { className: 'dsh-gm-tool-img', src, alt: name, loading: 'lazy' }))
    }

    /**
     * Self-contained generated-image gallery with an optional click-to-enlarge
     * portal overlay. This is the primary renderer: DSH's built-in `read_image`
     * toolview already declares the shared `tool.call.images` child slot, so a
     * second declaration would throw on registration.
     * @param {object} props - gallery inputs.
     * @returns {object} gallery element.
     */
    function LocalGallery({ images, loadImage, t }) {
      const [preview, setPreview] = useState(null)
      const closeRef = useRef(null)
      const openerRef = useRef(null)
      useEffect(() => {
        if (preview === null) return undefined
        const opener = openerRef.current
        try {
          closeRef.current?.focus?.({ preventScroll: true })
        } catch {
          // Focus is best-effort; the lightbox still renders when focus is unavailable.
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            if (typeof event.stopPropagation === 'function') event.stopPropagation()
            if (typeof event.preventDefault === 'function') event.preventDefault()
            setPreview(null)
            return
          }
          if (event.key === 'Tab') {
            // Only the close control is focusable inside the lightbox, so keep
            // keyboard focus on it regardless of Shift.
            if (typeof event.preventDefault === 'function') event.preventDefault()
            try {
              closeRef.current?.focus?.({ preventScroll: true })
            } catch {
              // Focus trapping is best-effort.
            }
          }
        }
        let listening = false
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
          document.addEventListener('keydown', onKeyDown, true)
          listening = true
        }
        return () => {
          if (listening && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('keydown', onKeyDown, true)
          }
          // Restore focus to the tile that opened the lightbox on close/unmount.
          try {
            opener?.focus?.({ preventScroll: true })
          } catch {
            // The opener may have unmounted while the lightbox was open.
          }
        }
      }, [preview])
      const close = useCallback(() => { setPreview(null) }, [])
      let overlay = null
      if (preview !== null) {
        const lightbox = h('div', {
          className: 'dsh-gm-tool-lightbox',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': t('toolLightboxLabel'),
          onClick: close,
        },
          h('img', {
            className: 'dsh-gm-tool-lightbox-img',
            src: preview.src,
            alt: preview.alt,
            onClick: (event) => {
              if (typeof event?.stopPropagation === 'function') event.stopPropagation()
            },
          }),
          h('button', {
            type: 'button',
            ref: closeRef,
            className: 'dsh-gm-tool-lightbox-close',
            'aria-label': t('toolClose'),
            onClick: close,
          }, '×'))
        overlay = typeof document !== 'undefined' && document.body !== undefined && document.body !== null && typeof createPortal === 'function'
          ? createPortal(lightbox, document.body)
          : lightbox
      }
      return h(Fragment, null,
        h('div', { className: 'dsh-gm-tool-gallery' }, images.map((attachment, index) => h(LocalImageTile, {
          key: `${typeof attachment.attachmentId === 'string' ? attachment.attachmentId : 'image'}:${index}`,
          attachment,
          loadImage,
          t,
          onOpen: (src, alt, opener) => {
            openerRef.current = opener ?? null
            setPreview({ src, alt })
          },
        }))),
        overlay)
    }

    /**
     * Render generated images: prefer a host-provided `renderSlot` when one is
     * actually supplied (guarded), and otherwise use the local gallery.
     * @param {object} props - toolview props.
     * @param {object[]} images - durable image references.
     * @param {(key: string, params?: Record<string, unknown>) => string} t - translator.
     * @returns {object | null} gallery element.
     */
    function renderToolImages(props, images, t) {
      if (images.length === 0) return null
      if (typeof props?.renderSlot === 'function') {
        try {
          const node = props.renderSlot('tool.call.images', {
            images: images.map(attachment => ({ attachment })),
            loadImage: props.loadImage,
            align: 'start',
          })
          if (node !== null && node !== undefined && node !== false) return node
        } catch {
          // A host that does not authorize the child slot falls back locally.
        }
      }
      return h(LocalGallery, { images, loadImage: props?.loadImage, t })
    }

    /**
     * Keyed `image_generate` toolview: prompt title, running/error states, then
     * the inline gallery, saved paths, and model note once settled.
     * @param {object} [props] - toolview owner props plus locale seat.
     * @returns {object | null} tool row.
     */
    function ImageGenerateToolview(props = {}) {
      const t = resolveTranslate(props?.t)
      const block = props?.block
      if (block === null || block === undefined || typeof block !== 'object') return null
      const settled = block.phase === undefined && (typeof block.kind === 'string' || Array.isArray(block.content))
      const args = readToolArgs(block)
      const result = settled ? readToolResult(block) : undefined
      const isError = settled && block.isError === true
      const images = settled && !isError ? result.images : []
      const paths = settled && !isError ? result.paths : []
      const phase = typeof props?.phase === 'string'
        ? props.phase
        : (typeof block.phase === 'string' ? block.phase : 'start')
      const promptText = args.prompt !== '' ? args.prompt : t('toolPromptFallback')
      const runText = phase === 'preparing' ? t('toolPreparing') : t('toolRunning')
      const savedCount = Math.max(images.length, paths.length)
      // Running state is announced while busy; completion is announced when the
      // same live region text changes. Error results announce through role=alert.
      const liveText = !settled ? runText : isError ? '' : t('toolDoneStatus', { count: savedCount })
      const chips = []
      if (args.model !== '') {
        const label = t('toolArgModel', { value: args.model })
        chips.push(h('span', { key: 'model', className: 'dsh-gm-tool-chip', title: label }, label))
      }
      if (args.aspectRatio !== '') {
        const label = t('toolArgAspect', { value: args.aspectRatio })
        chips.push(h('span', { key: 'aspect', className: 'dsh-gm-tool-chip', title: label }, label))
      }
      if (args.imageSize !== '') {
        const label = t('toolArgSize', { value: args.imageSize })
        chips.push(h('span', { key: 'size', className: 'dsh-gm-tool-chip', title: label }, label))
      }
      const hasReferences = settled && !isError && result.references !== undefined
      const rawOutput = settled && !isError ? result.joined : ''
      const hasRawOutput = hasReferences || rawOutput !== ''
      return h(Fragment, null,
        h('style', { key: 'dsh-gm-tool-style' }, TOOL_CSS),
        h('div', {
          className: 'dsh-gm-tool',
          'data-state': !settled ? 'running' : isError ? 'error' : 'done',
          'aria-label': t('toolTitle'),
          'aria-busy': !settled ? true : undefined,
        },
          h('span', { className: 'dsh-gm-tool-sr', role: 'status', 'aria-live': 'polite' }, liveText),
          h('div', { className: 'dsh-gm-tool-head' },
            h('span', { className: 'dsh-gm-tool-icon', 'aria-hidden': true },
              h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'currentColor' },
                h('path', { d: 'M8 1.2l1.7 4.5 4.5 1.7-4.5 1.7L8 13.6 6.3 9.1 1.8 7.4l4.5-1.7L8 1.2z' }))),
            h('span', { className: 'dsh-gm-tool-title' }, t('toolTitle')),
            h('span', {
              className: 'dsh-gm-tool-prompt',
              'data-empty': args.prompt === '' ? 'true' : 'false',
              title: args.fullPrompt !== '' ? args.fullPrompt : undefined,
            }, promptText),
            args.referenceCount > 0
              ? h('span', { className: 'dsh-gm-tool-tag' }, t('toolRefs', { count: args.referenceCount }))
              : null),
          chips.length > 0 ? h('div', { className: 'dsh-gm-tool-args' }, chips) : null,
          !settled
            ? h(Fragment, null,
              h('p', { className: 'dsh-gm-tool-sub' }, runText),
              h('div', {
                className: 'dsh-gm-tool-progress',
                role: 'progressbar',
                'aria-label': t('toolProgressLabel'),
                'aria-valuetext': runText,
              }, h('span', { className: 'dsh-gm-tool-progress-bar' })))
            : null,
          settled && isError
            ? h('p', { className: 'dsh-gm-tool-error', role: 'alert' },
              result.errorLine !== '' ? result.errorLine : t('toolErrorFallback'))
            : null,
          settled && !isError
            ? h(Fragment, null,
              renderToolImages(props, images, t),
              images.length === 0 && paths.length > 0
                ? h('p', { className: 'dsh-gm-tool-sub' }, t('toolNoPreview'))
                : null,
              paths.length > 0 || images.length > 0
                ? h('p', { className: 'dsh-gm-tool-summary' }, t('toolSaved', { count: savedCount }))
                : null,
              paths.length > 0
                ? h('details', { className: 'dsh-gm-tool-paths' },
                  h('summary', null, `${t('toolPathsToggle')} (${paths.length})`),
                  h('ul', null, paths.map((path, index) => h('li', { key: `${path}:${index}` }, h('code', null, path)))))
                : null,
              result.note !== ''
                ? h('p', { className: 'dsh-gm-tool-note' }, t('toolModelNote', { text: result.note }))
                : null,
              hasRawOutput
                ? h('details', { className: 'dsh-gm-tool-raw' },
                  h('summary', null, t('toolFullOutput')),
                  h('div', { className: 'dsh-gm-tool-raw-body' },
                    hasReferences
                      ? h(Fragment, null,
                        h('p', { className: 'dsh-gm-tool-raw-label' }, t('toolReferencesLabel')),
                        h('pre', { className: 'dsh-gm-tool-raw-pre' }, result.references))
                      : null,
                    rawOutput !== ''
                      ? h(Fragment, null,
                        h('p', { className: 'dsh-gm-tool-raw-label' }, t('toolRawOutputLabel')),
                        h('pre', { className: 'dsh-gm-tool-raw-pre' }, rawOutput))
                      : null))
                : null)
            : null))
    }

    // ---------------------------------------------------------------------
    // Plugin apply
    // ---------------------------------------------------------------------

    /**
     * Active UI language from the locale service, restricted to the two
     * languages the Host login flow understands.
     * @param {object} ctx - client root context.
     * @returns {'zh' | 'en'} language tag.
     */
    function activeLanguage(ctx) {
      try {
        const snapshot = typeof ctx.locale?.getSnapshot === 'function'
          ? ctx.locale.getSnapshot()
          : (typeof ctx.locale?.getLocale === 'function' ? ctx.locale.getLocale() : undefined)
        const active = snapshot?.active
        if (typeof active === 'string' && active !== '') {
          // Only zh/en dictionaries ship; other active locales fall back to
          // English copy, so the Host's bilingual callback page matches.
          return active.toLowerCase().startsWith('zh') ? 'zh' : 'en'
        }
        return 'zh'
      } catch {
        return 'zh'
      }
    }

    /**
     * Register dictionaries, the Settings page, the composer quota pill, and
     * the `image_generate` toolview. The toolview deliberately declares no
     * child slot: DSH's built-in `read_image` toolview owns `tool.call.images`,
     * and a second declarer throws at registration time.
     * @param {object} ctx - client root context.
     */
    function apply(ctx) {
      const api = createApi()
      const labelT = typeof ctx.locale?.bind === 'function'
        ? ctx.locale.bind(NS)
        : (key => ZH[key] ?? EN[key] ?? key)
      const SettingsSection = createSettingsSection(api, () => activeLanguage(ctx))
      const QuotaBadge = createQuotaBadge(api)

      ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), 'dsh-plugin-gemini: dictionaries')

      ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'gemini',
        order: SETTINGS_ORDER,
        label: () => labelT('nav'),
        locale: NS,
        inject: () => ({ api, getLang: () => activeLanguage(ctx) }),
      }, SettingsSection)), 'dsh-plugin-gemini: settings section')

      ctx.effect(() => ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
        name: 'conversation.composer.dock',
        id: 'gemini-quota',
        order: BADGE_ORDER,
        locale: NS,
        inject: sessionId => ({
          api,
          readModel: options => readSessionModel(ctx, sessionId, options),
          subscribeModel: listener => subscribeSessionModel(ctx, sessionId, listener),
        }),
      }, QuotaBadge)), 'dsh-plugin-gemini: composer quota pill')

      ctx.effect(() => ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
        name: 'tool.call.toolview',
        key: IMAGE_TOOL_NAME,
        locale: NS,
      }, ImageGenerateToolview)), 'dsh-plugin-gemini: image_generate toolview')
    }

    return {
      inject: ['slots', 'locale'],
      apply,
    }
  },
})
