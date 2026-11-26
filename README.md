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
- **专用对接会话**：所有量子密信入站消息统一渲染到固定的 DSH 会话
  「量子密信·对接会话」，由模型在该会话内生成回复；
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
  dsh-liangzimixin:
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
| `quantum_messenger_webhook_status` | 同构 Webhook 状态：接收地址、host、pushUrl、是否回环 |
| `quantum_messenger_webhook_send` | 按同构协议经用户填写的 pushUrl 向群聊机器人发送文本 |

## 收发记录（你的"已收到 / 已发送"台账）

- 已收：`~/.dsh/quantum-messenger/inbound.log`
- 已发：`~/.dsh/quantum-messenger/sent.log`
- Webhook 收/发：`~/.dsh/quantum-messenger/webhook-in.log` / `webhook-out.log`
- 入站原始包/加密丢弃痕迹：`~/.dsh/quantum-messenger/inbound-debug.log`
- 非机密账号事实与会话映射：`~/.dsh/quantum-messenger/state.json`

日志为追加 JSON 行（单文件 ≤512 KiB / 500 行，自动裁剪），落盘失败也不影响消息流。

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
│   ├── messages.js     # 专用会话路由 + sessionController.prompt
│   ├── tools.js        # 全部 Agent 工具
│   ├── store.js        # 状态 / 会话映射 / 收发日志
│   ├── sdk.js          # SDK 装载
│   ├── rpc.js          # GUI ⇄ Host 的 RPC 通道
│   ├── webhook.js      # 同构 Webhook 群机器人通道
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

## 许可

- 本插件代码：MIT，见 [LICENSE](LICENSE)。
- 内置第三方组件与归因见 [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES.md)。
