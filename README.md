# dsh-liangzimixin · 量子密信接入 DeepSeek Harness

把 [DeepSeek Harness](https://deepseek.com) 接入
[量子密信](https://imtwo.zdxlz.com)（量子安全即时通信）的 DSH 原生插件。
对接方式参考 **TeleAgent** 的量子里密信插件（编入 `liangzimixinPlugin` SDK）与
**OpenClaw** 的 `liangzimixin` 渠道：

- 复用同一套官方 `liangzimixinPlugin` SDK（内置 `quantum-sdk` WASM 量子加密引擎），
  与 TeleAgent 官方版本逐字节一致；
- 支持**扫码快速绑定**与 **appId/appSecret 手动绑定**两种方式；
- 支持 `quantum_and_plain`（默认，加密优先、失败降级明文）与 `quantum_only`
  （强制加密、明文入站直接丢弃）两种加密模式；
- **专用对接会话**：所有量子密信 SDK/IPM 私聊入站统一渲染到固定的 DSH 会话
  「量子密信·对接会话」，由模型在该会话内生成回复；
- **每群独立会话**：同构 Webhook 群聊为每个聊天群自动建**独立 DSH 会话窗口**
  「聊天群·群名」，保存该群的全部消息；非 @ 机器人名 的消息**只静默记录不回复**，
  @ 机器人名 的消息才由该群会话按内容处理并答复；
- **收/发记录**：收到与发出的每一笔都落盘为可查日志（`inbound.log` / `sent.log`），
  并提供 `quantum_messenger_journal` 工具随时查询。

> 该插件是 **Host 端原生插件**，不使用 MCP：量子密信 SDK 无法把入站消息推到 MCP
> 会话，入站必须走 Host 的 `sessionController` 路由。

---

## 特性一览

- **专用会话渲染**：入站消息（明文）→ 自动路由到固定会话「量子密信·对接会话」→
  模型回复；模型回复可通过 `quantum_messenger_send` 自动回发回量子密信 App。
- **收发日志**：`~/.dsh/quantum-messenger/inbound.log`（已收）、`sent.log`（已发）
  —— 每笔含时间、会话、是否加密、长度与成败。
- **加密失败安全关闭**：当量子加密服务（KMS / 寻址网关）不可达时，
  `quantum_and_plain` 降级为"明文收发 + 加密入站丢弃"；`quantum_only` 强制加密、
  明文入站直接丢弃。降级状态下插件会在日志中留下 `raw-inbound` / `encrypted-dropped`
  痕迹以便排查。
- **安全边界**：`appSecret` 存入 DSH Credentials 记录，不写入插件源码或工作区；
  `~/.dsh/quantum-messenger/state.json` 只保存非机密账号事实与会话映射。

## 安装

### 方式一：本地目录安装（推荐，可离线）

1. 克隆或下载本项目到本地（例如 `D:\projects\dsh-liangzimixin`）；
2. 在 DSH 的 **插件 → 添加插件（Add plugin）** 中选择该**项目目录**，
   或由有权限的 Agent 调用 `plugin_manager` 的 `install_bundle`，`target` 传该目录的
   **绝对路径**；
3. 在 **插件** 列表启用 `dsh-liangzimixin`（条目 id：`liangzimixin`）。

### 方式二：tar 包 / 发布包安装

`pnpm pack`（或 `npm pack`）生成 `dsh-liangzimixin-<version>.tgz`，通过插件市场
/ 安装机制指向该文件；发布到 npm 后可用 `dsh-liangzimixin` 直接安装。
> 本仓库无网络环境时同样可用方式一离线安装。

## 首次使用

1. 在量子密信开放平台创建并绑定一个**智能助理**（Agent）：
   - 扫码绑定：启用插件后调用 `quantum_messenger_bind`（不带参数）→ 用量子密信
     App 扫描二维码，确认后自动完成绑定；
   - 手动绑定：调用 `quantum_messenger_bind` 并传 `appId` / `appSecret`。
2. 绑定成功后插件自动建立长连接（`autoConnect: true` 时），并自动创建专用会话
   「量子密信·对接会话」。
3. 从量子密信 App 给助理发消息即可在 DSH 的专用会话中看到并得到回复。

## 配置

在插件详情页（或 cordis 配置）可设置：

```yaml
plugins:
  liangzimixin:                     # 条目 id（bundle 补丁插入，见 cordis.patch.yml）
    config:
      env: production               # production | test | new-test | staging
      encryptionMode: quantum_and_plain   # 或 quantum_only
      autoConnect: true
      webhook:
        enabled: true
        publicUrl: ""               # 可选，自动推导时留空
```

| 配置项 | 说明 |
| --- | --- |
| `env` | SDK 部署环境，默认 `production` |
| `encryptionMode` | `quantum_and_plain`（默认，加密优先、失败降级）/ `quantum_only`（强制加密） |
| `autoConnect` | 有凭据时是否自动连上长连接，默认 `true` |
| `webhook.enabled` | 是否启用同构 Webhook 群机器人通道（`POST /im-external/v1/webhook/send`） |
| `webhook.publicUrl` | 可选的对外可达源地址，用于生成接收 Webhook 地址 |
| `webhook.botName` | 可选的群内机器人名字（可多个，逗号/顿号分隔）；留空取绑定账号的助理名 |
| `screenwatch.enabled` | 是否启用 PC 客户端窗口监控（内网群消息本地接入），默认关闭 |
| `screenwatch.pollIntervalMs` | 窗口轮询间隔（默认 3000ms，≥500） |
| `screenwatch.procName` | 目标进程名（如 `QuantumMessenger.exe`）；留空按窗口标题匹配 |
| `screenwatch.titleMatch` | 目标群聊窗口标题子串；留空 = 匹配进程下全部窗口 |
| `screenwatch.requireMention` | 仅把 `@机器人名` 的新行写入会话；`false` 时未 @ 的新行也静默记录 |
| `screenwatch.senderPrefix` | 发送人前缀（如 `发送人：`），用于从行首剥离发送人 |
| `screenwatch.groupKey` / `groupName` | 捕获的群消息归属 groupId / 群名显示（默认 pc-screen / PC端监控） |

> 全部配置项都有 Schemastery 校验，未填使用默认值。

## 工具列表

| 工具 | 说明 |
| --- | --- |
| `quantum_messenger_status` | 查询绑定/连接/加密模式/账号公开信息（不含密钥），含专用会话信息 |
| `quantum_messenger_bind` | 扫码或手动绑定量子密信智能助理 |
| `quantum_messenger_send` | 向量子密信 App 发送文本消息（自动解析目标会话） |
| `quantum_messenger_unbind` | 断开并解绑，清除保存的密钥（不可撤销） |
| `quantum_messenger_journal` | 查看 inbound/sent（含 webhook 收/发）最近收发记录 |
| `quantum_messenger_selftest` | 自测：向「量子密信·对接会话」注入一条【DSH自测】合成入站，验证 routing→prompt→渲染链路 |
| `quantum_messenger_webhook_status` | 同构 Webhook 状态：接收地址、host、pushUrl、机器人名、是否回环 |
| `quantum_messenger_webhook_send` | 按同构协议经用户填写的 pushUrl 向群聊机器人发送文本（可带 `conversationId` 指定群） |
| `quantum_messenger_webhook_groups` | 已对接的聊天群独立窗口列表：群 ID / 会话 / 标题 / 消息数 / 最近活跃 |
| `quantum_messenger_group_search` | 查找/检索已记录的群消息：关键字、群 ID、发送者、时间范围、是否 @机器人；按时间倒序 |
| `quantum_messenger_group_backup` | 一键生成群消息完整文件备份（JSON） |
| `quantum_messenger_group_backups` | 备份管理：`list` 列表 / `read` 预览 / `restore` 恢复 / `delete` 删除 |
| `quantum_messenger_screenwatch` | PC 端窗口监控控制：`start` 启动 / `stop` 停止 / `status` 查看状态与统计 |
| `quantum_messenger_screen_capture` | 一次性抓取量子密信 PC 客户端匹配窗口可见文本，用于调校监控参数 |

## 收发记录（你的"已收到 / 已发送"台账）

- 已收：`~/.dsh/quantum-messenger/inbound.log`
- 已发：`~/.dsh/quantum-messenger/sent.log`
- Webhook 收/发：`~/.dsh/quantum-messenger/webhook-in.log` / `webhook-out.log`
- 入站原始包/加密丢弃痕迹：`~/.dsh/quantum-messenger/inbound-debug.log`
- 非机密账号事实与会话映射：`~/.dsh/quantum-messenger/state.json`
- 群消息完整备份：`~/.dsh/quantum-messenger/backups/backup-<时间戳>.json`

日志为追加 JSON 行（单文件 ≤512 KiB / 500 行，自动裁剪），落盘失败也不影响消息流。

## 同构 Webhook（群聊机器人）

除长连接会话外，本插件还提供一条**与官方平台同构**的 Webhook 通道，用于群聊机器人场景：官方平台把群内消息 POST 到你的**入站接收地址**，你的回复经**出站推送地址**（官方建立机器人后分配的地址）按同一协议发出。

### 使用入口

| 入口 | 做什么 |
| --- | --- |
| 插件详情页「同构 Webhook（群聊机器人）」卡片 | 查看接收地址、启用/禁用、覆盖 host、管理 key 与 pushUrl、配置机器人名、查看聊天群独立窗口列表 |
| `quantum_messenger_webhook_status` | 查询接收地址、host、推送状态、机器人名（key 脱敏） |
| `quantum_messenger_webhook_send` | 按同构协议经 pushUrl 发送文本/ Markdown（可带 `conversationId` 指定群） |
| `quantum_messenger_webhook_groups` | 已对接群列表（含各群独立 DSH 会话 ID） |

### 接收消息地址（入站）

- 默认形如 `https://{host}/im-external/v1/webhook/send?key=<48位十六进制key>`。**{host} 自动推导**：
  优先用你覆盖的 `publicUrl`，其次 DSH 对外广告地址，再回落到本地监听源；
- `{host}` 可在 GUI/`webhook.publicUrl` 中**覆盖为公网可达地址**。DSH webServer 默认只监听
  回环（127.0.0.1），本地无反向代理/端口映射时公网平台无法直接回调（GUI 会给出提示）；
- 入站请求体兼容多种形态（原始文本 / 本协议 `{msgtype,text|markdown:{content}}` /
  `{event,data}` 事件包裹 / 企业微信风格 / 松散 `{content,senderId,conversationId}`），
  含可选的 `senderId` / `name` / `groupName` / `mentionFlags`。
- **每个聊天群独立 DSH 会话窗口**：入站按 `conversationId`（即群 ID）区分，首条消息到达
  时自动创建/重命名独立会话「聊天群·群名」（无群名则用群 ID），该群全部消息持久化到
  `state.json` 的 `groupSessions` / `groupHistory`，供该群会话作为历史上下文。
- **@ 机器人名才回复**：消息文本含（或 `mentionFlags` 标记）机器人名才把该消息带群历史
  prompt 进对应群会话并生成回复；未 @ 的消息只**静默记录**（写入该群历史 + `webhook-in.log`），
  不触发模型、不回复。机器人名取配置 `webhook.botName`（可多个，逗号/顿号分隔），留空时
  取绑定账号的助理名，支持中文 `@名` 与前缀别名（如 `(正式版)`、`【别名】` 后缀）。

### 推送消息地址（出站）

在量子密信官方建立群聊机器人后，把官方分配的推送地址（含其自身 key）粘贴到
GUI `推送消息地址` 保存；`quantum_messenger_webhook_send` 即按同构协议向该地址发送，
回复群内消息时由该群会话调用它（入站提示语会如此建议，并自动带上 `conversationId` 指回
来源群，供既有同构协议按群路由）。

### 密钥卫生

入站 `key` 与出站 `pushUrl` 只存于 DSH Credential 记录（`quantum-messenger/webhook`），
RPC / 工具 / 日志只返回脱敏值；`state.json` 只存非密钥的可选覆盖（`publicUrl` / `enabled`）。
「重新生成 key」会更换入站 key，需同步把新的接收地址配置到平台侧。

### 内网 / 公网部署要点

量子密信的群聊机器人跑在**公网**，它的回调必须能访问到 DSH 的 `-im-external/v1/webhook/send` 路由。
DSH webServer 默认只监听回环 `127.0.0.1`。若本机在**内网**（无公网 IP），请先做内网穿透/端口映射：

1. 在本机跑一个内网穿透客户端（cpolar / 花生壳 / natapp / ngrok / cloudflared quick tunnel / 自建 frp），
   得到一个公网 HTTPS 域名，并把该域名根路径转发到 `127.0.0.1:1540`（DSH webServer 端口）；
2. 插件 Webhook 卡片的 `host`（publicUrl）填 `https://你的公网域名`，**不要带路径**；
3. 卡片会拼出完整接收地址 `https://你的公网域名/im-external/v1/webhook/send?key=<48位key>`，
   直接复制填到量子密信控制台的**回调地址**；[「重新生成 key」后地址会变，需同步更新]；
4. 官方建立机器人后返回的**推送地址**（含其自身 key）再粘贴到卡片「推送消息地址」。

无需穿透的部分：向官方推送地址**发送**消息是 DSH 主动出站，内网即可完成，不要求公网可达本机。
若要在局域网其他主机上做反向代理而不是本机穿透，需让 webServer 绑定一个**具体的局域网 IP**
（DSH 拒绝 `0.0.0.0` 通配绑定），且把该 IP + 端口映射/代理到公网。

## PC 客户端监控 + 本地注入（内网群消息接入）

DSH 在内网、收不到平台公网回调时，可用**与 DSH 同一台 Windows 上的量子密信 PC 客户端**
作为群消息来源：本插件用 UIAutomation 读取群聊窗口的**可见文本**，把新增的
`@机器人名` 消息经**仅回环可达**的本地 HTTP 接口注入 DSH 的「聊天群·X」会话作为入站
（未 @ 的新消息只静默记录，不再重复入站）。

- 接入链路（仅本机回环）：
  `PC 客户端群聊窗口 → screenwatch(PowerShell UIAutomation 抓取可见文本) → POST /liangzimixin/internal/inject?key=<本地key> → router.converse(source:'local-inject') → 「聊天群·X」会话；@机器人名 的回复仍走已有的 webhook pushUrl 出站。`
- 本地注入 key 存于 DSH Credential 记录 `quantum-messenger/local-inject`（仅回环令牌，防局域网乱写），
  工具/界面只返回脱敏展示。
- 首次使用先用 `quantum_messenger_screen_capture` 抓一份当前窗口文本，据此调校
  `screenwatch.procName`（进程名）或 `titleMatch`（窗口标题子串）与 `senderPrefix`（发送人前缀，形如 `发送人：`）。
- 窗口文本按"新增行"判新消息（启发式），配合短去重窗口避免同一文本重复入群；不同群按窗口标题对应。
- 轮询默认 3000ms，可配置 `screenwatch.pollIntervalMs`；`screenwatch.enabled=true` 则开机自启。

### 群消息查找与备份

- `quantum_messenger_group_search` 在已落盘的群历史中检索（关键字/群 ID/发送者/时间范围/@标记），按时间倒序。
- `quantum_messenger_group_backup` 一键生成**完整文件备份**：全部群 + 全部消息写入
  `~/.dsh/quantum-messenger/backups/backup-<时间戳>.json`。
- `quantum_messenger_group_backups` 管理已有备份：`list`（最新在前）、`read`（预览）、
  `restore`（合并回群历史，按时间重排并应用群容量上限）、`delete`。

## 从旧版本迁移

若之前安装过以 `@local/dsh-quantum-messenger` 命名的旧包，请先**卸载旧包**
再安装本包，避免两个实例争抢同一账号与状态。本包沿用同一运行时状态目录
（`~/.dsh/quantum-messenger/`），因此绑定、专用会话映射与收发台账会自动延续。

## 故障排查

- **`cryptoReady: false` /「量子加密服务不可用…明文降级」**：KMS / 寻址网关
  （如 `cmsp.zdxlz.com:8552`）不可达。消息面收发不受影响；加密入站按安全策略丢弃
  （fail-closed），恢复需平台提供可达的加密网关。
- **入站"收到了但专用会话里没有"**：先看 `inbound.log` 是否出现 `prompt-accepted`
  或 `prompt-failed`；再用 `quantum_messenger_selftest` 复现并对照。
- **回复没有自动发出**：专用会话默认 `approval` 为 `ask`，模型调用
  `quantum_messenger_send` 时会先出现审批卡，批准后才外发（有意的安全确认）。

## 目录结构

```
dsh-liangzimixin/
├── index.js            # Host 插件入口（apply / Config / inject）
├── client.js           # Web GUI（设置 → 量子密信 页面，与 Host RPC 互通）
├── lib/
│   ├── bridge.js       # 量子密信 SDK 桥接（收发、降级、事件）
│   ├── messages.js     # 专用会话路由 + 每群独立会话 + sessionController.prompt
│   ├── mentions.js     # 群内 @ 机器人名 识别（多名字 / 中文别名 / 前缀匹配）
│   ├── tools.js        # 全部 Agent 工具
│   ├── store.js        # 状态 / 会话映射 / 收发日志 / 群消息检索与备份
│   ├── sdk.js          # SDK 装载
│   ├── rpc.js          # GUI ⇄ Host 的 RPC 通道
│   ├── webhook.js      # 同构 Webhook 群机器人通道
│   ├── inject.js       # 本地注入接口（仅回环 POST /liangzimixin/internal/inject）
│   ├── screenwatch.js  # PC 客户端窗口/文本监控（UIAutomation 抓取 → 注入）
│   ├── qr.mjs          # 二维码 SVG 渲染
│   └── config.js       # 配置 Schema（Schemastery）
├── sdk/liangzimixinPlugin/   # 官方 SDK（vendored，字节一致）
├── vendor/node_modules/      # @deepseek-ai/{schemastery,cosmokit}（运行时依赖）
├── locale/             # meta 标题/描述/详情 + 界面文案
├── docs/DETAIL.md      # 插件详情页文档
├── tests/              # 自含式测试（无需 DSH 进程）
├── icon.svg
├── cordis.patch.yml    # bundle 补丁（插件条目声明）
└── package.json        # bundle 清单
```

## 测试

```bash
node tests/webhook.test.mjs      # 协议归一化 + headless 集成测试
```

## 发布到 GitHub（wljmmx/dsh-liangzimixin）

在联网且装有 git 的机器上，从本目录初始化并推送：

```bash
git init -b main
git add .
git commit -m "feat: dsh-liangzimixin - 量子密信 × DeepSeek Harness 对接插件"
git remote add origin git@github.com:wljmmx/dsh-liangzimixin.git
git push -u origin main
```

对应当地在线可直接用 `plugin_manager` 的 `install_bundle`，或 GUI **插件 → 添加插件**
选择本目录（离线也能装）。发布到 npm 后即可 `dsh-liangzimixin` 直接安装。

## 许可

- 本插件代码：MIT，见 [LICENSE](LICENSE)。
- 内置第三方组件与归因见 [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES.md)。
