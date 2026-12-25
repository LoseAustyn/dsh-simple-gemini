# 简单 Gemini（Simple Gemini）

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![支持的 DSH 版本: 0.3.0-rc.5+](https://img.shields.io/badge/DSH-0.3.0--rc.5%2B-4d6bfe)](https://www.npmjs.com/package/@deepseek-ai/dsh?activeTab=versions)

[English](README.en.md)

> **非官方集成，请先阅读。** 本插件不是 Google 官方产品，与 Google 无隶属、合作或背书关系。它复用 Google Antigravity 桌面客户端内置的公开 OAuth 客户端与 `v1internal`（Antigravity / Code Assist）接口，而不是 Google 官方第三方 API；需要拥有符合条件的 Google AI Pro / AI Ultra 或其他有权限的订阅账号。Google 可能随时更改或限制该接口，使用个人订阅账号访问该接口也可能带来账号风控或服务条款风险；请仅在你本人拥有且符合条件的账号上自行评估使用，并遵守 Google 的服务条款。

简单 Gemini（Simple Gemini）是适用于 DSH 的 Google Gemini 订阅插件（包名 `dsh-plugin-gemini`，bundle 行 `gemini`）。完成 Google OAuth 登录后，插件把已订阅的 Gemini 接入 DSH：

- **原生 `gemini` 提供方**：在模型选择器中列出账号可见的 `gemini-*` 模型，支持流式文本与思考、按模型分组的推理强度、函数/工具调用（含多轮往返与结果回填）、图片输入，以及 Gemini 3+ 的工具调用 thought signature 回放。
- **`image_generate` 工具**：通过同一 OAuth 订阅调用 Gemini 图片模型，支持参考图编辑、画面比例与分辨率档位；结果保存在本地插件数据目录、作为附件加入会话，并在工具卡片中内联展示。
- **配额、本地用量与偏好**：**更多 → 设置 → Gemini** 展示账号信息、订阅配额分组、本地用量与高级设置（代理、图像生成模型）；登录前也可先配置代理，退出登录后本地用量历史仍会保留。当前会话使用 Gemini 模型时，输入框区域会显示配额药丸，可展开查看全部配额并刷新。
- **账号与会话存储**：OAuth 会话保存在 `$DSH_HOME/plugins/gemini/auth.json`（未设置 `DSH_HOME` 时为 `~/.dsh/plugins/gemini/auth.json`；权限 `0600`），不写入 profile 配置，也不会发送给浏览器。

## 环境要求

- DSH `^0.3.0-rc.5`、Node.js `^24.22.3 || >=26.13.1`（以 `package.json` 的 `engines` 为准）；本插件面向 DSH Web profile，开发与验证基线为 DSH `0.3.0-rc.5`、Node `26.15.0`。
- 一个具备 Gemini 访问权限的 Google 账号（Google AI Pro / AI Ultra 或其他有权限的订阅；可用模型与配额由账号资格决定）。
- 浏览器可访问 Google 登录页并完成授权；默认 OAuth 回调监听本机 `127.0.0.1:51121`。若端口被占用或浏览器无法访问回环地址，需要手动粘贴回调地址（仍需要浏览器完成 Google 登录）。
- 运行时依赖 `undici`、`@deepseek-ai/schemastery` 与宿主 peer 依赖（`@deepseek-ai/dsh-home-paths`、`@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-tools`），首次使用前需执行 `npm install`。
- 宿主能力：`llm` 为必需；`connection` 用于设置页、配额药丸与 `/api/gemini/*` 路由；`tools` 用于注册 `image_generate`；`attachments` 用于图片输入与将生成图片附加到会话。缺少这些可选服务时，对应能力不可用或会报错。

## 安装

仓库地址：[LoseAustyn/dsh-simple-gemini](https://github.com/LoseAustyn/dsh-simple-gemini)。克隆仓库并安装依赖（若已在本地插件目录，可直接在该目录执行 `npm install`）：

```sh
git clone https://github.com/LoseAustyn/dsh-simple-gemini.git
cd dsh-simple-gemini
npm install
```

若 npm 官方源尚未同步本插件使用的 DSH `0.3.0-rc.5` 包，可改用镜像源：`npm install --registry=https://registry.npmmirror.com`。

如果 profile 以 `link:` 指向本地插件目录，DSH 会直接使用插件目录下的 `node_modules`，因此必须先完成依赖安装。

随后任选一种方式将本地目录安装到 DSH：

- **DSH Web 插件页面**：打开 **插件 → 添加插件**，在添加方式中选择 **本地目录**，填入或选择本插件目录。若运行中的 profile 启用了 HMR，安装后会立即重组生效。
- **命令行**：执行以下命令，然后重启一次 DSH 使已运行的进程加载新插件：
  ```sh
  dsh plugin --profile web add /absolute/path/to/dsh-simple-gemini
  ```
- **通过 DSH agent**：调用 `plugin_manager` 的 `install_bundle`，`target` 传入本地目录绝对路径。

安装结果以返回 `application=applied` 且 `warnings=[]` 为准。通过本地目录安装时，后续修改 `client.js`、`locale/*.json` 或 `icon.svg` 后刷新页面即可；修改 Host 端代码（`index.js`、`lib/*`）后需要重新组合（如先移除再安装同一目录，或调用 `set_plugin`）或重启 DSH。

## 使用

### 登录 Google 账号

1. 打开 DSH Web 的 **更多 → 设置 → Gemini**。
2. 点击 **使用 Google 登录**。插件会生成带 PKCE 与 `state` 的 Google 授权链接并尝试在新标签页打开；若弹窗被拦截，页面会保留可点击的 **打开 Google 登录页面** 链接。
3. 在 Google 同意页完成授权后，浏览器会跳转回 `http://localhost:51121/oauth-callback`，本机监听器自动完成换取 token、读取账号信息与 Code Assist 注册（必要时开通项目）；随后设置页切换为已登录状态，并自动刷新模型目录与配额。
4. **手动回调兜底**：当 `51121` 端口被占用、监听失败，或浏览器无法访问 DSH 主机回环地址（例如 DSH 运行在远程主机）时，自动回调不可用或无法到达本机；此时请使用手动方式。在 Google 同意页授权后，浏览器地址栏会停在一个 `http://localhost:51121/oauth-callback?code=...&state=...` 地址（页面可能无法加载，这不影响操作）；展开设置页的 **无法自动回调？手动粘贴回调链接**，在 **回调链接** 中粘贴**完整地址**并点击 **完成登录**。登录尝试 10 分钟后过期，可随时点击 **取消登录**；取消不会影响已有的登录会话。
5. 登录成功后，**Google 账号**卡片会显示邮箱、订阅档位（如 Google AI Pro / Google AI Ultra）与项目信息。若刷新 token 被 Google 永久拒绝（例如授权被撤销），插件会清除本地会话并提示重新登录。

若浏览器无法访问 Google（例如当前网络需要代理），可先在设置页下方的 **高级设置** 中保存代理，再回到登录卡片点击登录；等待授权时若 DSH 运行在远程主机，页面也会提示展开下方的手动回调。

同一 DSH 实例同一时间只维护一个 Google 账号；要切换账号，请先退出登录再重新登录。

### 选择并对话

登录后，模型选择器会出现 **Gemini** 提供方及账号目录中的 `gemini-*` 模型：

- **模型目录**：登录后从 `fetchAvailableModels` 拉取，仅发布 `gemini-*` 模型；`chat_*`、`tab_*` 等内部 id 与已禁用模型会被隐藏。未登录时模型选择器不显示 Gemini 提供方，登录成功后自动出现；目录缓存 10 分钟并随设置页状态加载。目录拉取失败时使用内置兜底目录（设置页的默认图片模型也使用该兜底）。
- **推理强度**：Antigravity 以 `<模型>-<档位>` 提供变体（`minimal`、`low`、`medium`、`high`、`xhigh`、`max`）。同一模型族会被合并为一个模型条目，并暴露该模型实际提供的推理强度档位；默认档位优先 `high`，其次 `medium`、`low`、`xhigh`、`max`、`minimal`。
- **文本与思考**：流式输出文本与思考内容，并按 DSH 用量字段上报输入、输出与推理 token。
- **工具调用**：将 DSH 传入的工具声明为 Gemini `functionDeclarations`，支持多轮工具往返；Gemini 3+ 要求的 thought signature 会随分块保存并在后续请求中回放。
- **图片输入**：带图片的消息会通过宿主 `attachments` 读取并作为 `inlineData` 发送；缺少 `attachments` 时含图片的请求会明确报错。
- **输出上限**：Antigravity 接口不接受 Gemini 3/4 的 `maxOutputTokens`，因此对 `gemini-3*`、`gemini-4*` 模型不发送该字段。

### 生成与编辑图片

`image_generate` 工具默认启用（配置 `imageGenerate: false` 可关闭）。在对话中直接描述想要的图片，模型会调用该工具：

- `prompt`（必填）：画面内容，或对参考图的编辑要求。
- `referenceImages`（可选）：1–5 个完整 DSH 图片引用，用于参考图编辑或作为源图；引用来自 `read_image` 的结果或先前的 `image_generate.images`。本地文件需先用 `read_image` 导入，不能直接传路径或 URL。
- `model`（可选）：图片模型 id，须为当前图片目录中的模型；省略时使用当前默认图片模型。
- `aspectRatio`（可选）：`1:1`、`2:3`、`3:2`、`3:4`、`4:3`、`4:5`、`5:4`、`9:16`、`16:9`、`21:9`。
- `imageSize`（可选）：`1K`、`2K`、`4K`；更高档位可能消耗更多配额。

生成结果会保存到 `$DSH_HOME/plugins/gemini/images/`，并作为附件加入当前会话；工具卡片显示模型/比例/尺寸参数、生成进度、可点击放大的内联图库、保存路径与完整模型说明，并在可展开的 **完整输出** 中给出可复制的图片引用 JSON 与完整文本。部分账号调用 `gemini-3-pro-image` 会收到 `403 VALIDATION_REQUIRED`：错误信息会附带 Google 验证链接，完成验证或改用默认的 `gemini-3.1-flash-image` 即可。

### 配额、本地用量与偏好

**更多 → 设置 → Gemini** 提供以下卡片；Google 账号与订阅额度在登录后显示，本机用量与高级设置（包括代理）在未登录时也可查看和修改，卡片顺序会随登录状态变化：

- **未登录**：登录卡片（提示「无法访问 Google？请先在下方配置代理。」）→ **高级设置** → **本机用量**（仅当存在本地历史时）→ 非官方集成说明。
- **等待授权**：等待卡片（提示「若 DSH 运行在远程主机，浏览器无法自动回调；请展开下方手动回调。」）→ **高级设置** → **本机用量**（有历史时）→ 非官方集成说明。
- **已登录**：**Google 账号** → **订阅额度** → **本机用量** → **高级设置** → 非官方集成说明。

各卡片内容：

- **Google 账号**（已登录）：邮箱、订阅档位、项目与 **退出登录**。
- **订阅额度**（已登录）：按分组展示账号返回的配额桶（例如每周、5 小时窗口或按模型划分的配额），显示剩余/已用比例、重置时间与禁用状态；支持点击 **刷新额度** 手动刷新，显示上次更新时间与缓存过期提示。首次读取失败且没有缓存时显示 **读取额度失败**；已有缓存但刷新失败时保留缓存并提示 **刷新额度失败**。
- **本机用量**：今日、最近 7 天、最近 30 天与总计的请求数、token 与图片数，以及近 14 天柱状图。数据来自本插件的 `usage.json`，与 Google 控制台或账单口径无关；退出登录不会清除历史，有历史时未登录或等待授权也会显示。
- **高级设置**（登录前后均可使用）：设置代理地址与图像生成模型，点击 **保存设置** 后对下一次上游请求生效；**清除覆盖** 可恢复默认来源。未登录时也可先配置代理（登录卡片会提示无法访问 Google 时先配置），图片模型下拉框来自兜底图片模型列表。

使用 Gemini 模型的会话会在输入框区域显示 **Gemini 配额药丸**：显示最多两个配额窗口的剩余百分比（例如 `5h 剩 73%`、`周 剩 82%`），点击可展开全部配额分组、刷新时间与错误，并在浮层内手动刷新。药丸仅在当前会话的模型提供方为 `gemini` 时出现，未登录或切换离开 Gemini 模型后隐藏。配额自动缓存 2 分钟；打开浮层时刷新会合并请求（约每 60 秒最多一次），药丸挂载期间约每分钟轮询一次。

### 退出登录

在 **更多 → 设置 → Gemini** 点击退出登录。本地会话会立即清除，插件会尽力调用 Google 撤销端点撤销 refresh token；若撤销失败会显示提示，但本地仍会退出，浏览器不会收到任何 token。本机用量历史会保留，设置页继续显示 **本机用量**（有历史时）、**高级设置** 与说明。退出后模型选择器不再显示 Gemini；若某个会话仍选中 Gemini 模型，下一次请求会提示重新登录。

## 配置

所有配置项均为可选。如需通过 profile 配置，在 profile 的 `cordis.patch.yml`（默认 Web profile 为 `~/.dsh/profiles/web/cordis.patch.yml`）中按行 id 覆盖；`config` 会整体替换而非合并，因此需写出要保留的全部字段：

```yaml
- id: gemini
  name: dsh-plugin-gemini
  config:
    proxy: http://127.0.0.1:7890
    imageModel: gemini-3.1-flash-image
    imageGenerate: true
    clientVersion: 2.40.0
```

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `proxy` | string | `""` | 出站 HTTP(S) 代理 URL（`http://` 或 `https://`，例如 `http://127.0.0.1:7890`），不能包含路径、查询、片段或用户名/密码。仅用于本插件的 Google 请求。 |
| `imageModel` | string | `""` | 默认图片模型 id；为空时跟随账号目录默认值（优先 `gemini-3.1-flash-image`，否则目录中第一个图片模型）。配置的 id 不在当前目录中时会回退到目录默认值；在设置页保存时会校验 id 必须存在。 |
| `imageGenerate` | boolean | `true` | 是否注册 `image_generate` 工具。设为 `false` 时不注册该工具，文本提供方与配额界面不受影响。 |
| `clientVersion` | string | `""` | 覆盖请求头中使用的 Antigravity 客户端版本；为空时自动读取公开更新清单（最多每 6 小时刷新），读取失败回退到 `2.40.0`。 |

**偏好优先级**：

- **代理**：**更多 → 设置 → Gemini** 中保存的代理 > profile `config.proxy` > 环境变量 `HTTPS_PROXY`（或 `https_proxy`）> `HTTP_PROXY`（或 `http_proxy`）> `ALL_PROXY`（或 `all_proxy`）> 直连；环境变量代理同时遵循 `NO_PROXY`（或 `no_proxy`）。设置页会显示当前代理来源，以及是否检测到环境变量代理；环境变量中的代理地址本身不会回显到浏览器。需要用户名/密码的认证代理请通过环境变量配置；设置页与 `config.proxy` 不接受带凭据的 URL，避免凭据进入浏览器状态与页面。
- **图片模型**：**更多 → 设置 → Gemini** 中保存的图片模型 > profile `config.imageModel` > 账号目录默认值。设置页保存时会拒绝不在当前图片目录中的 id；留空表示清除界面覆盖。
- **界面偏好存储**：**高级设置** 中保存的 `{proxy, imageModel}` 写入 `$DSH_HOME/plugins/gemini/preferences.json`，不会改写 profile 的 `cordis.patch.yml`。
- 代理修改后，下一次上游请求即切换到新的请求通道；图片模型修改后，后续 `image_generate` 调用立即采用新的默认值。
- 无效的代理配置会在插件启动时报错；设置页也会拒绝无效或带凭据的代理。

## 存储与隐私

### 数据位置

`$DSH_HOME` 未设置时默认为 `~/.dsh`。插件数据位于 `$DSH_HOME/plugins/gemini/`：

| 路径 | 内容 | 权限 |
|---|---|---|
| `auth.json` | OAuth 会话：access token、refresh token、过期时间、账号邮箱/名称、项目、订阅档位、登录时间 | `0600` |
| `cache.json` | 最近一次模型目录（原始条目与获取时间）与配额快照（归一化分组与获取时间） | `0600` |
| `usage.json` | 本地聚合用量：按本地日期的请求数、文本/图片请求数、输入/输出/推理 token 与图片数 | `0600` |
| `preferences.json` | 设置页保存的 `{proxy, imageModel}` 覆盖 | `0600` |
| `images/` | `image_generate` 保存的生成图片文件 | — |
| `models.json` | 预留，当前版本未使用 | — |

所有 JSON 写入采用同目录临时文件加原子 `rename`；`auth.json`、`cache.json`、`usage.json`、`preferences.json` 以 `0600` 创建或写入。

### 隐私与安全边界

- **Token 只留在 Host**：OAuth access/refresh token 只由 Node 侧读取并用于 Google 请求。`/api/gemini/*` 返回的只有账号展示字段、归一化配额/用量数字、目录信息与偏好来源，绝不包含 token、client secret 或上游原始授权头；上游错误在回传给浏览器前会脱敏。
- **浏览器路由复用宿主鉴权**：所有 `/api/gemini/*` 路由都通过 `ctx.connection.fetch.register` 注册为精确路径，复用 DSH 的同源校验、Cookie 鉴权与 owner 授权，响应带 `cache-control: no-store`；插件不自建鉴权，也不注册裸 `webServer` 路由。
- **登录回调仅绑定回环**：OAuth 回调监听器只绑定 `127.0.0.1:51121`，登录尝试 10 分钟过期；自动回调与手动回调都会校验 `state` 与 PKCE，失败不会建立会话。
- **凭据不写入配置**：token 不写入 `cordis.patch.yml` 或 profile 设置。OAuth client secret 是 Antigravity 桌面客户端内置的公开值（并非机密），源码中仅以 base64 存放以避免推送保护误报；用户 refresh token 仍按机密处理。
- **本地用量不含内容**：`usage.json` 只保存聚合计数，不保存 prompt、回复、消息、图片数据或凭据；保存时会清理早于 180 天的按日记录。
- **统一的代理感知请求**：所有 Google 请求（登录、token 刷新、目录、配额、文本、图片）都经由同一个代理感知 fetch，遵循上面的代理优先级，不会绕过代理直连。
- **Google 权限与请求标识**：登录通过 Google OAuth 同意页申请 Antigravity 接口所需权限（`cloud-platform`、`userinfo.email`、`userinfo.profile`、`cclog`、`experimentsandconfigs`）。请求会带上 Antigravity 客户端自己的 User-Agent 与 `X-Client-*` 请求头（这是该接口的要求），因此无法在其中附加 DSH 标识。
- **无第三方遥测**：插件不向 Google 接口与 Antigravity 版本更新清单以外的地址发起请求，也不内置遥测或分析上报。
- **本机文件**：`images/` 下生成的图片保存在本机，并按会话附件引用；`auth.json` 所在目录应仅限当前用户访问。同一 DSH 数据目录被多人共用时，应视为共享同一个 Google 账号连接。
- **退出与撤销**：退出登录会清除本地会话，并尽力撤销 refresh token；如需彻底断开，还可在 Google 账号的「第三方应用与权限」中移除本应用授权。

## 限制与已知问题

- **非官方接口与账号风险**：复用 Antigravity 公开 OAuth 客户端与 `v1internal` 接口并非 Google 官方支持；Google 可能更改、限制或关闭该接口或客户端版本，导致登录、配额或请求失败，账号也可能受到风控或限制。请仅用于你本人拥有且符合条件的订阅账号，并自行评估相关风险。
- **订阅资格**：需要具有 Gemini 访问权限的 Google 账号（Google AI Pro / AI Ultra 或其他有资格的订阅）；可用模型、配额与图片模型由账号资格决定。
- **单一账号**：同一 DSH 实例一次只维护一个 OAuth 会话；切换账号需先退出再登录。
- **登录方式限制**：登录入口仅存在于 DSH Web 的 **设置 → Gemini**，不支持无 Web 界面的纯 headless/CLI OAuth 流程；回调固定为 `http://localhost:51121/oauth-callback`，端口被占用或回环不可达时必须手动粘贴回调地址。远程部署仍需要用户在浏览器中完成 Google 登录。
- **Pro 图片模型验证**：部分账号调用 `gemini-3-pro-image` 会返回 `403 VALIDATION_REQUIRED`；需访问错误中的 Google 验证链接，或改用默认的 `gemini-3.1-flash-image`。
- **模型范围**：登录后只发布账号目录中的 `gemini-*` 模型；非 Gemini 模型、内部 id 与禁用模型不显示。未登录时模型选择器不显示 Gemini；目录拉取失败时使用内置兜底模型列表。
- **Gemini 3/4 输出上限**：`gemini-3*`/`gemini-4*` 请求不发送 `maxOutputTokens`（Antigravity 接口会拒绝该字段），DSH 侧的最大输出 token 设置对这些模型不生效。
- **图片生成**：参考图最多 5 张，比例与尺寸仅支持工具枚举值；更高分辨率可能消耗更多配额；内容安全过滤或拒绝会返回错误。生成图片保存在本地，目前不会自动删除，可手动清理 `$DSH_HOME/plugins/gemini/images/`。
- **超时与图片预算**：对话与图片生成请求最多等待 60 秒首包；流式响应超过 120 秒无新数据会中止并报错，插件卸载/重载时也会中止在途生成。图片输入按内联预算（约 15 MB base64、最多 20 张）校验：超出时返回 DSH 的 `IMAGE_OFFLOAD_REQUIRED`，由 DSH 图片 offload 机制移除最旧图片后重试；单次生图的参考图总 base64 预算约 12 MB，超出会提示减少或缩小图片。
- **配额与用量口径**：配额分组与窗口名称来自 Google 接口，可能为空或与 Google 控制台显示不同；配额接口失败时会显示最近缓存（若存在）并标记过期，或显示错误。本地用量仅统计本插件经手的请求，不等同于 Google 账单。
- **宿主能力依赖**：缺少 `connection` 时无法使用设置页、配额药丸与登录/配额 API；缺少 `tools` 时不会注册 `image_generate`；缺少 `attachments` 时含图片的请求会报错，生成图片也无法附加到会话内联显示。
- **客户端版本与代理**：请求头中的 Antigravity 版本默认跟踪公开更新清单；若上游因版本过旧拒绝请求，可用 `clientVersion` 覆盖。代理仅支持 HTTP(S)，不支持 SOCKS；认证代理请用环境变量配置（见上）。
- **错误提示语言**：Host 与 Google 上游返回的系统错误信息为英文，按原样展示，通常附带处理建议（例如前往 **设置 → Gemini** 重新登录、验证 Google 账号或更换图片模型）。
- **尚未经真实账号验证**：见下一节。

## 验证状态

截至 `1.0.0` 交付时：

- **离线检查**：`npm run check`（语法检查 + 157 项离线测试）通过，`npm pack --dry-run` 清单完整（26 个文件）。全部测试使用注入的假 fetch、假时钟与临时目录，不访问 Google，也不依赖运行中的 DSH。
- **依赖安装**：在临时副本中通过 `npm install --registry=https://registry.npmmirror.com` 验证了 `@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-home-paths`（均为 `0.3.0-rc.5`）、`@deepseek-ai/schemastery` 与 `undici` 的解析与安装。
- **安装与实时挂载**：重新执行 `remove_bundle` → `install_bundle` 后安装到当前 DSH Web profile（`link:` 指向插件目录并写入 `dsh.profile.bundles`），返回 `application: applied`、`warnings: []`；`list_plugins` 显示 `include:gemini` 为 active，Config Schema 含 `proxy`、`imageModel`、`imageGenerate`、`clientVersion`；`cordis_inspect` 确认 `settings.section`（occupant `gemini`，order 13）、`conversation.composer.dock`（occupant `gemini-quota`，order 10）与 `tool.call.toolview`（key `image_generate`）均已激活，`tool.call.images` 仍由内置 `read_image` 独占；`image_generate` 已出现在会话工具列表中，`include:image-offload` 为 active；未认证访问 `GET /api/gemini/state` 返回 HTTP 401。
- **评审与回归**：已由独立的 UX reviewer 与代码/安全 reviewer 完成只读评审；高/中优先级问题（OAuth 刷新竞态、生成超时/取消、图片预算、代理凭据回显、未登录设置页可达性、工具视图与可访问性等）已修复并记录在 CHANGELOG 的“修复与评审改进”中，随后通过完整离线回归；少量低优先级建议保留为后续改进。评审未发现阻塞交付的 Critical 问题。
- **待真实账号验证**：Google OAuth 登录与手动回调、Code Assist 注册、配额查询、实时模型目录、流式文本/思考/工具调用、图片输入、`image_generate`（含参考图编辑）、配额药丸与内联图片展示，均尚未使用真实订阅账号验证；需要用户本人在运行中的 DSH Web 中登录后确认。
- **待人工确认**：设置页、配额药丸与内联图库在浅色/深色主题和窄屏下的视觉与交互，以及插件管理页标题、简介与图标的渲染。本环境没有浏览器截图控制，只完成了资源、文案与实时 slot 注册检查，未做截图级视觉验收。

## 开发

| 路径 | 职责 |
|---|---|
| `index.js` | Host 入口：Config Schema、`gemini` 适配器注册、`image_generate` 工具注册、`/api/gemini/*` 路由挂载与资源清理 |
| `lib/constants.js` | 标识、OAuth 客户端与端点、缓存/登录超时、兜底模型与图片参数等常量 |
| `lib/protocol.js` | 纯协议：模型目录合并、请求体构建、SSE 解析、流式分块翻译、图片提取、配额归一化、工具 schema 清洗 |
| `lib/errors.js` | 上游错误分类、脱敏与 DSH `LlmError` 映射 |
| `lib/http.js` | 代理感知 Google fetch 与 Antigravity 请求头 |
| `lib/version.js` | Antigravity 客户端版本跟踪（更新清单与兜底版本） |
| `lib/auth-store.js`、`lib/google-auth.js` | `auth.json` 原子存储、OAuth PKCE 登录/回调/刷新/退出与安全状态 |
| `lib/upstream.js` | 模型目录、配额、流式对话与图片生成的上游调用和缓存 |
| `lib/adapter.js` | DSH `LlmAdapter`：`gemini` 提供方、模型解析与流式响应映射 |
| `lib/image-tool.js` | `image_generate` 工具定义、参考图解析、图片落盘与附件提交 |
| `lib/usage.js` | 本地用量聚合存储与快照 |
| `lib/state.js`、`lib/routes.js`、`lib/preferences.js` | 浏览器安全状态组装、`/api/gemini/*` 路由、界面偏好存储与优先级解析 |
| `client.js` | 浏览器端：设置页、配额药丸、`image_generate` 内联视图与中英文字典 |
| `locale/*.json` | 插件详情页标题与简介 |
| `cordis.patch.yml` | Bundle 自激活行（`id: gemini`） |
| `test/*.test.mjs` | 基于 `node:test` 的离线单元测试 |
| `docs/ARCHITECTURE.md` | 设计记录与集成契约（权威规格，本地目录可查阅；当前未打入 npm 包） |

常用检查命令：

```sh
npm install          # 首次拉取 undici、schemastery 与宿主 peer 依赖
npm run check        # 语法检查 + 全部离线单元测试
npm test             # 仅运行离线单元测试（test/*.test.mjs）
npm run check:syntax # 仅运行 node --check 语法检查
npm run check:pack   # npm pack --dry-run，核对打包文件清单
```

单元测试使用注入的 fake fetch 与临时目录，完全离线运行，不访问 Google、不依赖运行中的 DSH，也不需要浏览器。测试覆盖协议与目录、OAuth 与 token 刷新、配额解析、请求体与 SSE 翻译、错误分类、Host 路由与工具、以及浏览器端渲染。

本地联调提示：

- 修改 `client.js`、`locale/*.json` 或 `icon.svg` 后刷新浏览器页面；若命中浏览器缓存可强制刷新。
- 修改 `index.js` 或 `lib/*` 后，运行中的 DSH 仍持有旧模块，需重新组合插件（如 `remove_bundle` → `install_bundle`，或对已启用行调用 `set_plugin`）或重启 DSH。
- 修改 `package.json`、`cordis.patch.yml` 或 `dsh.client.inject` 后，同样需要重装或重启，并核对安装返回 `application=applied`、`warnings=[]`。
- 架构细节、接口契约与验证清单见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 致谢与声明

本插件的 OAuth 流程、Antigravity 请求格式、配额接口与错误处理参考了以下开源项目的公开实现与经验，在此致谢：

- [V1ki/dsh-plugin-subscriptions](https://github.com/V1ki/dsh-plugin-subscriptions)
- [hyqhyq3/dsh-gemini-oauth-bridge](https://github.com/hyqhyq3/dsh-gemini-oauth-bridge)
- [router-for-me/CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)

本插件与上述项目、DeepSeek 以及 Google 均无隶属、合作或背书关系，也不代表它们的立场。Google、Gemini、Antigravity 等名称与标识归 Google LLC 所有，DeepSeek 名称与标识归其权利人所有；本插件仅在描述兼容目标时提及这些名称，不表示任何关联或授权。插件图标为原创衍生设计：以极简海浪与四角星芒的组合分别致意 DeepSeek 的深海/鲸鱼意象与 Gemini 的星芒意象，未复用两者官方 logo 的路径或素材；相关名称与标识仍归各自权利人所有。本项目仅供个人在自有 DSH 环境中使用，请遵守 Google 的服务条款，勿将个人订阅用于共享或转售。

## License

MIT，见 [LICENSE](LICENSE)。
