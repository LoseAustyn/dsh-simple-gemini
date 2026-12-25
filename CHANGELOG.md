# 变更日志

`dsh-plugin-gemini` 所有值得注意的用户可见变更。格式遵循
[Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)；版本号与
`package.json` 保持一致。

[English](CHANGELOG.en.md)

## [1.0.0] - 2026-12-25

首个版本。非官方集成，复用 Google Antigravity 桌面客户端内置的公开 OAuth 客户端与
`v1internal` 接口，需要符合条件的 Google AI Pro / Ultra 或其他有权限的订阅账号；
实时 Google 登录与配额等尚未经真实账号验证。

### 新增

- **Google OAuth 登录**：在 **更多 → 设置 → Gemini** 发起授权码 + PKCE S256 登录，固定回调 `http://localhost:51121/oauth-callback`，监听器仅绑定 `127.0.0.1:51121`；支持 10 分钟登录尝试、取消，以及端口被占用或回环不可达时的手动回调 URL 提交，自动与手动回调均校验 `state`。登录后完成 `loadCodeAssist` / 必要时 `onboardUser` 注册，读取账号邮箱、订阅档位与项目，并将会话保存到 `$DSH_HOME/plugins/gemini/auth.json`（`0600`）。
- **原生 `gemini` 提供方**：在模型选择器中发布账号目录可见的 `gemini-*` 模型，合并 `<模型>-<推理档位>` 变体并暴露推理强度选项（默认档位优先 `high`）；支持流式文本与思考、函数/工具调用（多轮往返、工具结果回填）、图片输入，以及 Gemini 3+ 工具调用的 thought signature 保存与回放；对 `gemini-3*`/`gemini-4*` 省略 `maxOutputTokens`。
- **`image_generate` 工具**：通过同一 OAuth 订阅调用 Gemini 图片模型，支持 `prompt`、`referenceImages`（1–5 个完整 DSH 图片引用，用于参考图编辑或作为源图）、`model`、`aspectRatio` 与 `imageSize`；生成图片保存到 `$DSH_HOME/plugins/gemini/images/`、作为附件加入会话，并在工具卡片中内联展示；`gemini-3-pro-image` 返回 `VALIDATION_REQUIRED` 时透出 Google 验证链接。
- **配额、用量与偏好**：**更多 → 设置 → Gemini** 展示账号、按分组归一化的订阅配额（剩余/已用比例、重置时间、禁用状态、缓存过期与错误）、本地用量（今日/7 天/30 天/总计与近 14 天柱状图）以及代理与默认图片模型偏好。登录前后均可访问高级设置；未登录或等待授权时，若存在本地历史也会展示本机用量，退出登录后历史保留。配额支持 **刷新额度** 手动刷新：首次读取失败且无缓存时显示 **读取额度失败**，已有缓存而刷新失败时保留缓存并提示 **刷新额度失败**；模型目录在登录后自动刷新并随页面状态加载。使用 Gemini 模型的会话在输入框区域显示配额药丸，明确标注剩余百分比，可展开全部配额组并刷新（打开时约每 60 秒最多合并刷新一次，药丸挂载期间约每分钟轮询）。
- **偏好与代理**：`Config` 提供 `proxy`、`imageModel`、`imageGenerate`、`clientVersion`；设置页的代理与图片模型覆盖可在登录前后保存（未登录时图片模型下拉框来自兜底目录）；代理优先级为设置页偏好 > profile 配置 > 环境变量（`HTTPS_PROXY` 等）> 直连，界面显示来源且不回显环境代理地址；所有 Google 请求经过统一代理感知 fetch；`clientVersion` 默认跟踪 Antigravity 更新清单并回退 `2.40.0`。
- **本地用量存储**：`usage.json` 仅保存按本地日期聚合的请求数、文本/图片请求数、token 与图片数，不含 prompt、回复、消息、图片内容或凭据；保存时清理早于 180 天的记录。
- **安全边界**：token、client secret 与上游授权头不返回浏览器；`/api/gemini/*` 路由通过 `ctx.connection.fetch.register` 注册并复用 DSH 同源、Cookie 与 owner 鉴权，响应带 `cache-control: no-store`；退出登录清除本地会话并尽力撤销 refresh token；上游错误脱敏并映射为 DSH 错误码；图片输入与内联展示依赖宿主 `attachments` 与 `tools` 能力。
- **界面**：浏览器端提供设置分区 `gemini`（登录卡片与等待授权卡片、使用 Google 登录、手动回调链接粘贴、刷新额度、退出登录、保存设置/清除覆盖等控件；登录前后均可访问高级设置，有本地历史时未登录也会展示本机用量；登录卡片提示无法访问 Google 时先配置代理，等待授权卡片提示远程主机需手动回调）、输入框配额药丸（明确标注剩余百分比）与 `image_generate` 内联工具视图（显示模型/比例/尺寸参数与运行进度、完整模型说明、可点击放大的自带内联图库与保存路径，以及含可复用图片引用 JSON 与完整文本的「完整输出」；不声明共享 `tool.call.images` child slot，避免与内置 `read_image` 冲突；宿主提供 `renderSlot` 时优先使用；灯箱支持焦点循环、Esc 关闭与焦点恢复），仅使用页面模块表中的 React、`--dsw-alias-*` 主题令牌与自带 CSS，未引入构建步骤。
- **打包与文档**：`dsh.bundle.patch`、`dsh.client`（`web`）、`locale/{zh,en}.json`（仅 `meta.title` / `meta.description`，详情页回退 README）、`icon.svg`、双语 README 与 CHANGELOG、MIT `LICENSE`；`docs/ARCHITECTURE.md` 记录协议、接口、存储与验收契约。
- **命名与徽章**：插件显示名改为 **简单 Gemini** / **Simple Gemini**（`meta.title`、设置页标题、README 标题与 `icon.svg` 无障碍名称同步；设置导航与模型提供方仍为 `Gemini`，包名 `dsh-plugin-gemini` 不变）；README 添加 MIT 与受支持 DSH 版本徽章（`0.3.0-rc.5+`，对应 `engines.dsh: ^0.3.0-rc.5`）。
- **图标（原创二创）**：`icon.svg` 改为原创矢量设计，以极简海浪与四角星芒（星芒位于海浪上方，如海面升起的灵感）的组合分别致意 DeepSeek 的深海/鲸鱼意象与 Gemini 的星芒意象；统一使用 `rgb(77, 107, 254)`，导出为 36×36 自包含 SVG（无位图、`<image>`、`<style>`、脚本或外部引用），未复用两者官方 logo 的路径或素材。README 的致谢与声明同步说明图标为原创衍生设计，且本插件与 DeepSeek、Google 均无关联或背书。
- **离线测试**：`test/protocol.test.mjs`、`test/auth-upstream.test.mjs`、`test/client.test.mjs`、`test/host.test.mjs`，使用注入 fake fetch、临时目录与记录式模块加载器，覆盖协议/目录、OAuth/token 刷新、配额解析、SSE 翻译、错误分类、Host 路由/工具与浏览器端渲染；`npm run check` 不联网、不依赖运行中的 DSH，也不需要浏览器。

### 修复与评审改进

以下问题在发布前通过代码审查与 UX 评审发现并修复，已包含在 `1.0.0` 中：

- **OAuth 与凭据**：`state` 比较改用恒定时间（`timingSafeEqual`）；旧刷新失败不再清除或覆盖随后建立的新会话（refresh 竞态保护）；登录后的目录/配额预热改为并发、单飞并限制 15 秒，避免阻塞登录响应；退出或重新认证时清理上游缓存，避免上一账号的目录/配额残留。
- **协议与回放**：回放 thought signature 时，若 `response.model` 存在则要求与当前线路（wire）模型一致；切换推理强度导致线路模型变化时丢弃旧签名，并让 function call 回退到 `SKIP_THOUGHT_SIGNATURE`；递归解析旧版 `tool-result` 内容中的图片。
- **超时、取消与图片预算**：生成请求增加 60 秒首包超时与 120 秒空闲看门狗（逐块重置），插件卸载/重载时中止在途生成请求；对话图片输入按约 15 MB base64、最多 20 张校验，超出时返回 DSH `IMAGE_OFFLOAD_REQUIRED`，交由 DSH 内建图片 offload 移除最旧图片后重试；单次 `image_generate` 的参考图共享约 12 MB base64 预算。
- **代理与隐私**：`config.proxy` 与设置页保存的代理拒绝带用户名/密码的 URL（认证代理请用环境变量），代理校验错误不回显凭据；设置页状态只显示代理来源与是否检测到环境变量代理，不回显环境代理地址。
- **未登录与设置页**：未登录时模型选择器不再列出 Gemini 模型（状态仍向设置页提供兜底目录）；登录前与等待授权时也可访问高级设置（可先配置代理）和（有本地历史时的）本机用量，退出登录保留用量历史；登录卡片提示无法访问 Google 时先配置代理，等待授权卡片提示远程主机需手动回调。
- **配额反馈**：首次读取失败且无缓存时显示 **读取额度失败**；已有缓存时刷新失败保留缓存并显示 **刷新额度失败**（无缓存时不显示过期提示）；配额药丸明确标注剩余百分比（如 `5h 剩 85%`、`5h 85% left`）。
- **`image_generate` 视图与可访问性**：工具视图在存在时显示模型/比例/尺寸参数与运行进度（`aria-busy`），完整展示模型说明，保存路径只从初始保存块解析（不把说明文字当路径）；可折叠 **完整输出** 提供可复用图片引用 JSON 与完整文本；自带内联图库不声明共享 `tool.call.images` child slot（避免与内置 `read_image` 冲突），仅当宿主提供 `renderSlot` 时优先使用；灯箱支持点击放大、焦点循环、Esc 关闭与焦点恢复。
- **界面细节与文档**：配额浮层 `.dsh-gm-pop` 背景直接使用 `--dsw-alias-bg-layer-1`，避免浅色主题下 `--dsw-alias-bg-overlay` 过浅；README 开头移除与参考项目的关系说明，保留末尾致谢。

### 验证状态

- 离线检查：`npm run check`（语法 + 157/157 项离线测试，32 个套件）通过，`npm pack --dry-run` 清单完整（26 个文件）。
- 安装与挂载：重新执行 `remove_bundle` → `install_bundle` 后安装到当前 DSH Web profile（`link:` 写入 `dsh.profile.bundles`），返回 `application: applied`、`warnings: []`；`list_plugins` 显示 `include:gemini` 为 active，Config Schema 含 `proxy`、`imageModel`、`imageGenerate`、`clientVersion`；`settings.section`（occupant `gemini`，order 13）、`conversation.composer.dock`（occupant `gemini-quota`，order 10）、`tool.call.toolview`（key `image_generate`）均已实时激活，`tool.call.images` 仍由内置 `read_image` 独占；`image_generate` 已出现在会话工具列表，`include:image-offload` 为 active；未认证访问 `GET /api/gemini/state` 返回 HTTP 401。
- 真实 Google 账号的 OAuth 登录与手动回调、Code Assist 注册、配额查询、实时模型目录、流式文本/思考/工具调用、图片输入、`image_generate`（含参考图编辑）、配额药丸与内联图片展示尚未使用真实订阅账号验证，需用户在运行中的 DSH Web 中确认。
- 设置页、配额药丸、内联图库在浅色/深色主题与窄屏下的视觉与交互，以及插件详情页中英文标题、简介与图标，仍需在浏览器中人工确认；本环境没有浏览器截图控制，未进行实时浏览器刷新与视觉验收。

### 说明

- 非官方集成，与 Google 无隶属、合作或背书关系；需要符合条件的 Google AI Pro / Ultra 或其他有权限的订阅账号，Google 更改或限制 Antigravity 接口/客户端版本可能导致插件失效。
- 本构建不支持纯 headless/CLI OAuth：登录只能从 DSH Web 的设置页发起，回调固定为 `http://localhost:51121/oauth-callback`。
- Host 与 Google 上游系统错误信息以英文展示。
