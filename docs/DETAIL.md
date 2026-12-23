# 量子密信插件实现细节（DETAIL）

本文记录 `dsh-liangzimixin` 插件对接量子密信（Quantum Secure Messaging）的具体技术事实与设计依据。信息来自对已安装 TeleAgent 的 `liangzimixinPlugin` SDK 源码（逐字节一致的 vendored 副本）以及 DeepSeek Harness 运行时（`D:\DSH\resources\app.asar`）的实地校验。

## 1. SDK 来源与一致性

- TeleAgent 实际加载的独立 Node 模块为 `liangzimixinPlugin`（约 1.4 MB），通过 `quantum-sdk/index.cjs` + `quantum-sdk/libqss.wasm` 提供量子加密能力，`loadSdk()` 会把这些 sibling 文件一并拉起。
- 本插件 vendored 三个文件，与来源 SHA-256 完全一致：

  | 文件 | SHA-256 |
  | --- | --- |
  | `sdk/liangzimixinPlugin/index.cjs` | `1C3129F027219371A6897987641E91E33881D942E4FF3B39D06D9C498F2DF33B` |
  | `sdk/liangzimixinPlugin/quantum-sdk/index.cjs` | `0D043DB18FF496A826BF22414D8C2342674E2082786FD9622C4A9C874818FDCF` |
  | `sdk/liangzimixinPlugin/quantum-sdk/libqss.wasm` | `5F1DE23054375AEE1DB12DA9FBC8253C98A5DC275E5C6421BCFCC6CA1E4DFF77`（修复后） |

  > **修复记录（2026-11-24）**：初次 vendored 的 `libqss.wasm` 曾因文本往返损坏（头部多一个 `0A` 字节、尾部 `target_features` 段的 "call-indirect-overlong" 被截掉末尾 `g`），导致 SDK 在模块加载时异步 `WebAssembly.instantiate` 失败并以未捕获 rejection 使整个 DSH Host 在启动时崩溃（`expected magic word 00 61 73 6d, found 0a 00 61 73`，Host exit 1）。已按真实字节恢复（去头部 `0A`、补尾部 `0x67`），修复后 `WebAssembly.compile` 通过、SDK `require` 无未捕获异常、WASM 引擎可正常初始化并派生密钥（`qss_derive_ka_kek rc=0`）。损坏原件的备份在 `test/libqss.wasm.corrupt-20261124.bak`，其 SHA-256 为 `74E4C330C31B2C672757A6D153C314365A0B96F778AF14AB8B9F08A934A0CA1D`（即旧文档记录值，属损坏文件的哈希）。
  > 防御：`lib/sdk.js::loadSdk()` 在 `require` SDK 前校验 `libqss.wasm` 的 wasm 魔数（`00 61 73 6d`），损坏时抛同步可捕获错误，避免再次拖垮 Host。

- SDK 运行在纯 Node 上，无 Electron ABI 依赖。`isAsarEnvironment()` 判定 `__dirname` 是否含 `.asar`；非 asar 时 `getSdkWritableDir()` 返回 `path.resolve(__dirname, "quantum-sdk")`，即 vendored 包内的目录，因此 SDK 的 `quantum.json` 与日志可以落在包内（要求包以真实目录安装，而非打包进 asar）。

## 2. SDK 环境与 API 事实（已实地校验）

环境预设（`preset`）：

| env | auth/msg/file base URL | ws URL |
| --- | --- | --- |
| production | `https://imtwo.zdxlz.com/open-apis/v1` | `wss://imtwo.zdxlz.com/open-apis/v1` |
| test | `https://impre.zdxlz.com:18442/open-apis/v1` | 同前缀 wss |
| new-test | 同 test | 同 |
| staging | `https://whpre.zdxlz.com:18442/open-apis/v1` | 同 |

KMS 密钥管理地址：production/test/new-test → `https://cmsp.zdxlz.com:8552`；staging → `http://223.244.14.238:8552`。

可通过环境变量覆盖：`LZMX_ENV`、`LZMX_WS_URL`、`LZMX_AUTH_URL`、`LZMX_MSG_URL`、`LZMX_FILE_URL`、`LZMX_ENCRYPTION_KEY`、`QUANTUM_SDK_DATA_DIR`。

SDK 导出（与 TeleAgent/OpenClaw 共享的同一 `index.cjs`）：

```
default, quantumImPlugin, setEnvironment, setLoggerFactory, buildPluginConfig,
AccountConfigSchema, EncryptionStrategy, QUANTUM_IM_CONFIG_JSON_SCHEMA,
generateQrCode, cancelQrCode, verifyCredentials, initPlugin,
getConnectStatus, getUserStatus, unbindCredentials, downloadFile
```

### agentType 固定为 "teleagent"

SDK（`/agent/bind/qrcode`、`/agent/credentials/validate`）使用 `agentType` 作为**远端平台注册名**；TeleAgent 与 OpenClaw 共享此 SDK，且 SDK 内部将 `agentType` 固定发送为 `teleagent`（`src/sdk-api.ts` 的绑定/校验请求体即如此）。不存在 `openclaw` 之类的其它取值，改动会破坏绑定/校验。本插件因此固定 `AGENT_TYPE = "teleagent"`。

### 关键 API 签名

- **绑定** `generateQrCode({ agentType, onResult })`：
  - POST `${apiBaseUrl}/agent/bind/qrcode`，body `{ agentType }`，返回并轮询。
  - 轮询成功返回：`{ code: 200, message: "success", data: { qrCodeId, qrData, expiresAt } }`；失败返回 `{ code: -1, message, data: { qrCodeId:"", qrData:"", expiresAt: 0 } }`。
  - `onResult` 终态回调：
    - `{ status:"confirmed", appId, appSecret, quantumAccount, imUserId, agentId, agentName, message:"success" }`
    - `{ status:"expired", message }` / `{ status:"failed"|"error", message }`
- **校验** `verifyCredentials({ agentType, appId, appSecret })` → POST `/agent/credentials/validate`；`data.agentId` 与 `data.imUserId` 同时存在即视为有效。实测错误码 `46012 AppId 不存在`。
- **初始化** `initPlugin(accountConfig)`：校验 `appId/appSecret/agentType/agentId/imUserId` 非空（`assertValid` 否则抛错）；`quantumAccount` 缺失时通过 `/agent/credentials/validate` 自动补全。返回实例 `{ config, tokenManager, cryptoEngine, onMessage(cb), sendMessage(msg), start(), shutdown(), uploadFile(filePath), downloadFile(...) }`。
- **连接状态** `getConnectStatus(appId, appSecret)` → `/agent/connection/status`；`getUserStatus(appId, appSecret)` → `/agent/user/status` 返回 `{ code, data:{ receiveId, userStatus } }`；`unbindCredentials({ appId, appSecret })` → `/agent/connection/disconnect`。

### 出站发送字段映射（重要）

SDK 的 `sendMessage` 走的是**面向用户**实现（`src/quantum/...` 中 `sendMessage`，字段集与类式 `msgType/chatId` 实现不同）：

```
sendMessage({ messageType, content, conversationId?, senderId?, encrypt? })
```

- `messageType ∈ { text, markdown, image, file, voice, video }`（`ALL_MSG_TYPES`），需先通过 `validateOutboundMessage`。
- `content`：markdown/text 时 `JSON.stringify({ content: "<文本>" })`。
- `targetId = msg.conversationId || msg.senderId || accountConfig.imUserId`。
- 文件类型（image/file/...）要求 `content` 为包含 `filePath` 的 JSON；本插件当前仅发送文本/富文本。
- 加密：`encrypt: true` 时引擎用 `cryptoIv`+`sessionId` 构造 `extraContent`，与对方公钥会话加密。

本插件的 `bridge.sendText` 使用：`{ messageType:"markdown", content: JSON.stringify({content:text}), encrypt:true, conversationId?, senderId? }`。

### 入站消息形状

`instance.onMessage(cb)` 回调收到：

```
{ messageId, conversationId, senderId, messageType, content, timestamp, isEncrypted, fileEncryptionMeta }
```

- `conversationId` 即内部 `chatId`。
- `content` 是 **JSON 字符串**：文本消息形如 `{"content":"..."}`；图片/文件消息形如 `{"fileId":...,"altText":...}` 等（SDK 已对 image/file 注入 `fileName`）。
- `bridge.handleInbound` 会先尝试解析 `content` 为 JSON 再取 `.content`（文本），得到纯文本供会话路由使用。
- 内部链路：`MessagePipe.onMessage` → 验签 → 解密 → 解析 → 回调；本插件 `initPlugin` 返回实例上的 `onMessage` 即此用户侧回调。

## 3. 日志桥接（setLoggerFactory）

- SDK `setLoggerFactory(factory)` 只保存 `_factory`；`createLogger(namespace)` 在**首次调用日志方法时**惰性 `resolve()`：`_factory(namespace)` 返回的 logger 需具备 `.debug/.info/.warn/.error(msg, ...args)` 方法。
- 因此适配器必须按 **namespace → {debug,info,warn,error}** 形状返回，把 `msg + 对象args` 折进 DSH `ctx.logger`（`lib/sdk.js` 的 `setLoggerFactory`）。已在 `bridge.prepare()` 中先于任何 SDK 调用设置，SDK 内部的 winston 文件 logger（写 `~/.liangzimixin/logs`）因此不再被触碰，日志全部桥接进 DSH。

## 4. DSH 集成契约（已从运行时 asar 校验）

- Host 唯一会话入口 `ctx.get("sessionController")`（或 `inject:["sessionController"]`）：
  - `create(request: SessionCreateRequest): Promise<SessionCreateValue>` — 创建/复用具名空白会话，返回 `{ sessionId, agentPreset? }`。请求体禁止同时给 `workspaceId` 与 `cwd`。
  - `prompt(request: SessionPromptRequest, signal): Promise<SessionPromptValue>` — 要求会话已显式恢复；`content` 必须含非空白文本或附件，否则抛 `gateway/bad-request`。`content` 元素类型：`PromptContentPart = { type:'text', text:string } | { type:'image', mediaType, data, name? } | { type:'file', receiptId }`。
  - `wait(request: SessionWaitRequest, signal): Promise<SessionWaitValue>` — 等待会话静止/待输入并返回有界的助手输出。
  - `resolveAgent(sessionId)` — 解析或恢复一个普通会话供其它 Host 域使用。
- 入站路由（`lib/messages.js`）：对每个 `conversationId` 取/建一个会话（`store.bindConversation` 维护双向映射），以 `{ type:'text', text }` 内容 `prompt`，让模型真正跑起来。
- 出站工具（`lib/tools.js`）：`ctx.get("tools").register(ToolDefinition)`，`definition`/`text`/`JSON_OBJECT_OUTPUT` 为 Host 插件内联的本地小工具（同 `dsh-mnemon` 宿主内定义）。工具名选用 `quantum_messenger_*`，避开保留名/重名。

## 5. 凭据与状态存储

- **密钥**：`appSecret`（连同 `appId/quantumAccount/agentId/agentName/imUserId`）写入 DSH Credential 记录 `quantum-messenger/binding`（`store.writeCredentialRecord` 经 `modifyRecord` 幂等写 `{kind:"grant",payload}`）。程序运行期不触碰文件密钥副本。
- **同构 Webhook 能力令牌**：入站 `key` 与出站 `pushUrl`（含其自带 key）同属敏感能力令牌，写入另一条凭据记录 `quantum-messenger/webhook`（`store.readWebhookRecord/writeWebhookRecord/deleteWebhookRecord`，同样 `<scope>/<id>` 两段键；无凭据服务时降级为进程内 `memoryCap`）。

> **启动崩溃根因（已修复）**：DSH 的 `dsh-credentials` 要求记录键为 `<scope>/<id>` 两段（`parseCredentialKey` 对单段键抛 `TypeError`）。本插件最初用单段键 `quantum-messenger` 写入凭据记录，导致 `credentials` 插件在启动解析 `.credentials.yaml` 时抛错、无法激活，DSH 报 `DesktopHostFatalError: 1 required plugin did not activate` 而无法启动。修复为上文两段键 `quantum-messenger/binding`（`lib/store.js` 的 `RECORD_KEY`），并在 `test/smoke.test.mjs` 增加正则回归断言。若旧版本已在 `.credentials.yaml` 写入非法单段键，删除该记录后即可恢复启动。
- **非密状态**：`~/.dsh/quantum-messenger/state.json` 保存：
  - `account`（不含 secret 的公开投影，供工具状态输出）
  - `conversations`（conversationId → {sessionId, createdAt, updatedAt}）
  - `sessionToConversation`（反向）
  - `webhook`（非密钥的运行时覆盖 `{ enabled?, publicUrl? }`；`store.getWebhookSettings/setWebhookSettings/clearWebhookSettings`），覆盖缺省时回落插件配置 `webhook.*`（`cfg.webhook.enabled` / `cfg.webhook.publicUrl`）
- 所有状态读取为惰性加载 + 150ms 防抖写盘（`persist()`），写盘失败仅告警、不阻断插件。

## 6. 激活与失败语义

- `apply()` 永不因缺少绑定而以异常退出（否则 Cordis 激活回滚）：SDK 加载延迟到首次使用（`bridge.prepare()`），`autoConnect` 仅在有凭证时静默重连。
- `config` 由 `normalizeConfig` 兜底非法值；`Config` 为 Schemastery schema（loader 通过 `Config["~standard"].validate` 校验行配置），由 vendored `@deepseek-ai/schemastery` 构建（`vendor/node_modules/`，本地链接安装时仍可解析）。

## 7. Web GUI RPC 通道挂载（405 根因与修复）

- **症状**：Client（settings.section / plugins.bundle.config）调用 `/liangzimixin/bind.manual` 失败，报 `transport failure for /liangzimixin/bind.manual: HTTP 405`。
- **根因**：**不是网络问题**，是 Host 端 `/liangzimixin` RPC 通道未挂载到 webServer。未挂载的 POST 落到静态 fallback 返回 405；挂载成功且需认证的通道返回 401（`dsh-client-connection` 的 `rpcFetchHandler`）。对照探针：`POST /dsh-mnemon-settings/descriptor → 401`（mnemon 挂载成功），`POST /liangzimixin/status → 405`（本插件未挂载）。
- **挂载链路**（`dsh-client-connection/lib/index.js`）：`connection.rpc.handle(channel, handler)` → `register(owner=client-connection ctx, channel, handler)` → `owner.effect(() => owner.webServer.register(route))`。所以 host 插件必须拿到 `connection` 服务并注入 `webServer`（`dsh-mnemon` 参照的注入为 `ctx.inject(["connection","webServer"], ...)`）。
- **修复**（`index.js`）：
  1. 注入列表由 `["connection"]` 改为 `["connection","webServer"]`（与 dsh-mnemon 对齐）。
  2. 连接实例解析采用「Context 能力检查」双分支：真 Context（有 `extend`/`get`）时 `webContext.extend({webServer: webContext.get("webServer")}).connection`，否则回退 `webContext?.connection`。bundle 无法 import `@deepseek-ai/cordis`（profile 顶层无此包，mnemon 也未依赖它），故用能力检查替代 `Context.is` 品牌判断。
  3. 修改后须触发 host fiber 重载装载新代码：profile 插件「禁用→启用」（`plugin_manager set_plugin include:liangzimixin enabled=false → true`）reconcile。仅编辑工作区文件不够，host 进程持有旧模块。
- **复验**：fiber 重载后 `POST /liangzimixin/status` 与 `/liangzimixin/bind.manual` 均从 405 → 401（与 mnemon 行为一致），GUI settings.section `liangzimixin` occupant active，4 个 Host 工具正常，smoke(17)/QR 测试全绿。

## 8. 测试

- `test/smoke.test.mjs`：17 项不联网断言 —— config 归一化、store 双向映射、bridge 状态不含密钥、入站文本解析、`quantum_only` 丢明文、未连接发送报错、无 sessionController 时路由不抛、四个工具注册与输出 schema 无密钥泄漏、Config 实现 `~standard` 且校验合法配置。
- `test/verify-logger.mjs`：启动真实 SDK（联网读取环境信息），验证日志通过 `setLoggerFactory` 进入 DSH logger，且不创建 `~/.liangzimixin` 目录。
- `tests/webhook.test.mjs`：29 项不联网断言 —— 同一文件内跑两段：① 协议归一化（原始文本 / 本协议 text·markdown 体 / event 包裹 / 企业微信风格 / 松散对象 / 空与非对象报错 / 出站体形状）；② 服务集成（隔离 `DSH_HOME` 临时目录 + 桩 fetch）：state 状态、pushUrl 保存并脱敏、publicUrl 校验与 host 推导、接收地址拼接、出站发送命中精确 pushUrl 且体为同构协议、平台错误码透传、未配置 pushUrl 报错、key 重生成变更、禁用持久化。

## 9. 同构 Webhook（群聊机器人）设计事实

- **动机/约束**：量子密信官方平台在「群聊机器人」场景下以 HTTP webhook 回调/推送群内消息，DSH 需一个**可生成的入站接收地址**与**可填写的出站推送地址**。SDK（`liangzimixinPlugin`）只提供长连接（TeleAgent 会话）通道，**不含任何 webhook 代码** —— webhook 是本插件的 Host 侧功能（与长连接并行、互不替代）。
- **路由挂载**（`lib/webhook.js::createWebhook().register(webContext)`，在 `index.js` 的 `["connection","webServer"]` inject 内调用）：经同一 is-a-Context 能力检查解析 `webContext.get("webServer")`，再 `webServer.register({ kind:"exact", path: WEBHOOK_PATH, handler })` 挂到 webServer 路由表；返回的 disposer 与 RPC disposer 一起随 inject 效果销毁。`WEBHOOK_PATH = "/im-external/v1/webhook/send"`（`lib/config.js`）。
- **host 推导（{host} 的生成）**：`baseOrigin()` 按优先级取 ① GUI/RPC 覆写 `publicUrl`（`normalizeOrigin`：自动补 `https://`，仅收 http/https，返回 `{scheme, host, origin}`）→ ② `webApp.getAdvertisedUrl()`（跳过回环）→ ③ `webServer.getOrigin()`（本地监听）。`host` = origin 去掉 scheme；接收地址 = `${origin}${WEBHOOK_PATH}?key=<hex48>`。webServer 默认仅监听回环，公网回调需 publicUrl 覆盖 + 反代（README 有说明，`status().notice` 在回环时给提示）。
- **入站 key**：`crypto.randomBytes(24).toString("hex")`（48 位十六进制），首次启用时生成并持久化到 `quantum-messenger/webhook` 凭据记录；HTTP 校验用 `timingSafeEqual`（长度不等先短路），key 取 URL 查询参数 `key`/`token` 或头 `x-webhook-key`。GET/HEAD 仅在 key 正确且启用时回 200（连通性探测用）；POST 无 key → 401 `40013`；禁用时一律 404。
- **入站归一化**（`normalizeInbound`，纯函数可测）：容忍原始文本、`{msgtype,text|markdown:{content}}`（本协议自身）、`{event,data|message|payload}` 事件包裹、企业微信风格 `fromUserName/toUserName/msgtype/text.content`、松散 `{content,senderId,conversationId}`。`conversationId` 缺失回退常量 `webhook`。体上限 1 MiB（超限 413）。归一化后经 `store.journal("webhook-in.log", …)` 落盘并调用既有 `router.converse({conversationId,text,message:{senderId,isEncrypted:false,source:"webhook",messageType}})` 灌入「量子密信·对接会话」；`messages.js` 对 `source==="webhook"` 的提示语改为建议 `quantum_messenger_webhook_send` 回复。
- **出站推送**（同构）：`sendText()` 读取凭据里的 `pushUrl`，按 `buildOutboundBody` 构造 `{msgtype, text|markdown:{content}}`，`fetch` POST 到 pushUrl（`AbortSignal.timeout(10s)`）；`errcode === 0`（或缺失）且 2xx 视为成功，非零 `errcode`（如 45009）透传给调用方；写 `webhook-out.log`。用户可先在 GUI「发送测试消息」验证。
- **RPC/工具/GUI**：`rpc.js` 新增 `webhook.status`（masked 状态，含 `receiveUrl/host/loopback/notice`）、`webhook.set`（enabled/publicUrl→state，pushUrl→凭据记录，非法 URL 拒绝）、`webhook.regenerate`、`webhook.send`；`tools.js` 新增 `quantum_messenger_webhook_status`/`quantum_messenger_webhook_send`，并让 `quantum_messenger_journal` 附带 webhook 收/发记录；`client.js` 新增「同构 Webhook（群聊机器人）」卡片（启用开关、接收地址展示+复制、publicUrl 覆盖保存、key 显示/重生成、pushUrl 保存/测试、回环提示），中文与英文 locale 均已补齐。
- **密钥卫生**：入站 key 与出站 pushUrl 只在凭据记录 `quantum-messenger/webhook`；RPC/工具/GUI 只返回脱敏值（`mask`/`maskPushUrl` 掩盖 key/secret/token/appSecret 等查询参数）；state.json 只存非密钥覆盖。

## 10. 本地注入（内网群消息接入）与 PC 客户端窗口监控

### 10.1 背景与链路

DSH 处于内网、收不到平台公网 webhook 回调时，群消息改由**与 DSH 同一台 Windows 上的量子密信 PC 客户端**作为来源。新链路为：

```
PC 客户端群聊窗口可见文本
  → lib/screenwatch.js（PowerShell + UIAutomation 读取窗口文本）
  → 本地仅回环 HTTP：POST /liangzimixin/internal/inject?key=<本地key>
  → lib/inject.js::handleRequest → router.converse(message.source='local-inject')
  → DSH「聊天群·X」会话；
    @机器人名 → 回复仍走既有 webhook pushUrl 出站。
```

此链路与既有长连接 SDK、同构 Webhook **三者并行**，互相独立：任一来源的群消息都归一化为 `source ∈ {'webhook','sdk-group','local-inject'}` 进入同一套「聊天群」会话路由（`lib/messages.js` 的 `groupSources`）。`local-inject` 使用更短的去重窗口（`LOCAL_INJECT_DEDUPE_MS=5000`），因为窗口文本差分会产生字面相同的行；其余路由/提示/静默记录逻辑完全一致。

### 10.2 本地注入接口（`lib/inject.js`）

- 路径常量 `INJECT_PATH = "/liangzimixin/internal/inject"`，**仅 POST**；来源校验：`req.socket.remoteAddress` 去掉 `::ffff:` 前缀后必须为 `127.0.0.1` / `::1` / `localhost`，否则 403（防局域网任意写入）。
- 能力 key = `crypto.randomBytes(24).toString("hex")`（48 位十六进制），存于 DSH Credential 记录 `quantum-messenger/local-inject`（`ensureKey/getKey`），校验用 `timingSafeEqual`（长度不等先短路）。key 经 URL 查询参数 `key` 传入。
- 请求体：`{ groupId, groupName?, senderId?, text, ts? }`（`groupId` 缺省回退 `groupKey`/`conversationId`，`text` 缺省回退 `content`）。体上限 1 MiB。
- 归一化后调用 `router.converse({ conversationId: groupId, text, message:{ source:'local-inject', senderId, groupName, messageType } })`；写 `inbound.log`（`local-inject-ok`/`local-inject-failed`）。
- `register(webContext)` 在 `webServer` 上挂 exact 路由；挂载失败仅告警，不影响插件其余功能。

### 10.3 窗口/屏幕监控（`lib/screenwatch.js`）

- `dumpWindowText({titleMatch, procName, maxChars, timeoutMs})`：生成 PowerShell 脚本，`Add-Type` UIAutomationClient/UIAutomationTypes，枚举 `Process.GetProcesses()` 中 `MainWindowHandle!=0` 且标题/进程名匹配的顶层窗口，用 `AutomationElement` 遍历子树（深度 ≤30）收集所有 `TextPattern.DocumentRange.GetText(2000)`，UTF-8 输出；无匹配窗口输出空串（视为 idle）。PowerShell 通过 `child_process.spawn`（`-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command`) 运行，超时（默认 15s）强杀。
- 文本按行差分：`splitLines` 折叠空白去空行；新增行才进入判定；`seen` 集合上限 `MAX_SEEN_LINES=6000`，过期 60s 以上回收，避免无界增长。
- 消息行判定（`looksLikeMessage`）：`hasMention` 命中机器人名一定认可；未命中时若 `requireMention=true`（默认）不注入；否则仅认「发送人：正文」形状且正文 ≤240 字，作为静默记录候选。`parseSender`/`stripSender` 剥离发送人前缀（`senderPrefix`，如 `发送人：`）得到 `senderId` 与纯文本。
- 配置 `config.screenwatch`（默认关闭）：`enabled / pollIntervalMs(3000) / procName / titleMatch / requireMention / senderPrefix / groupKey('pc-screen') / groupName('PC端监控')`；`enabled=true` 时插件生效即开始轮询。
- 轮询统计与状态固化在 `status()`：`{ running, lastRunAt, lastError, stats:{captures,injected,silent,newLines}, seenSize, botName, config }`；RPC `screenwatch.*` 与 GUI 卡片展示。

### 10.4 群消息查找与备份（`lib/store.js`）

- `searchGroupMessages({ query, groupKey, senderId, from, to, mentioned, limit })`：对已落盘的各群历史做大小写不敏感子串匹配（命中正文或发送者），支持时间范围（`parseFilterTime` 接受 ISO 时间/纪元毫秒）、@ 标记过滤、按时间倒序、`limit` 归一到 1..500（默认 100）；返回结果附带群名/会话信息。
- `createBackup()`：写 `~/.dsh/quantum-messenger/backups/backup-<时间戳>.json`（含 `kind/version/createdAt/groups/messages`），随后 `persist()` 同步落盘；`listBackups()`（最新在前）、`readBackup(name)`、`deleteBackup(name)`、`restoreBackup(name)`（合并回 `groupSessions`+`groupHistory`，按时间重排，并应用 `GROUP_HISTORY_MAX`/`GROUP_TEXT_MAX` 容量约束）。
- 文件级备份路径与收发日志并列于 `~/.dsh/quantum-messenger/`；备份不含任何密钥。

### 10.5 外部依赖与边界

- 本机须运行量子密信 PC 客户端且群聊窗口处于可见会话（支持远程桌面会话中的窗口）。
- 窗口可见文本差分属**启发式**：不同客户端版本布局不同，需先用 `quantum_messenger_screen_capture` 抓取当前文本，据 `procName`/`titleMatch`/`senderPrefix` 调校后再启用 `screenwatch.enabled`。
- 本地注入 key 与 webhook key 同为能力令牌，仅存 Credential 记录；RPC/GUI 只返回脱敏值。
