/**
 * Quantum Messenger — static configuration, defaults and the plugin Config schema.
 *
 * Config must be a Schemastery schema: the loader validates an entry's `config`
 * through the Standard Schema interface (`runtime.Config["~standard"].validate(...)`).
 * A plain JSON object has no `~standard` property and fails activation with
 * "Cannot read properties of undefined (reading 'validate')".
 *
 * The remote Quantum Secure Messaging platform registers the assistant under this
 * agent type. The embedded SDK (shared by TeleAgent and OpenClaw) fixes it to
 * "teleagent"; there is no "openclaw" agent type. Changing it breaks bind/verify.
 */
import z from "../vendor/node_modules/@deepseek-ai/schemastery/lib/index.mjs";

export const AGENT_TYPE = "teleagent";
export const DEFAULT_AGENT_NAME = "TeleAgent Quantum Assistant";
export const MAX_TEXT_LENGTH = 4096;

/** Deployment environments supported by the SDK. */
export const ENVIRONMENTS = ["production", "test", "new-test", "staging"];

/** Encryption strategies mirrored from TeleAgent's driver. */
export const ENCRYPTION_MODES = ["quantum_and_plain", "quantum_only"];

/**
 * Webhook 协议对外路径（同构：入站接收与出站推送共用同一请求形态，
 * 即 POST <origin>/im-external/v1/webhook/send?key=<key> + JSON 消息体）。
 */
export const WEBHOOK_PATH = "/im-external/v1/webhook/send";

export const DEFAULT_CONFIG = Object.freeze({
  env: "production",
  encryptionMode: "quantum_and_plain",
  autoConnect: true,
  webhook: {
    enabled: true,
    publicUrl: "",
    botName: "",
  },
  relay: {
    enabled: true,
    host: "0.0.0.0", // 所有网卡都监听，保证平台无论走哪个可达 IP 都能到达
    port: 1540,
    target: "127.0.0.1",
    targetPort: 0, // 0 = 自动跟随 DSH webServer 实际监听端口
    keyPath: "",
    certPath: "",
  },
  screenwatch: {
    enabled: true, // PC 端屏幕/窗口监控（内网群消息接入）默认开启，GUI 开关可持久化覆盖
    pollIntervalMs: 3000,
    procName: "中国电信", // 目标进程名；量子密信 PC 客户端进程名（实为「中国电信」程序进程）
    titleMatch: "中国电信", // 目标群聊窗口标题子串
    cropFromX: 0, // OCR 裁剪起点（0~1 窗口宽度比例，0 = 全窗口；如 0.52 只识别右半聊天区）
    requireMention: true, // 仅把 @机器人名 的新行触发会话回复；false 时未 @ 的新行也当作静默记录
    recordNonMention: true, // 未 @ 的普通聊天行（发送人：正文）也静默记录进群历史，作为后续 @ 时的上下文；false 则仅 @ 行入历史
    senderPrefix: "", // 发送人前缀（如 "发送人："），用于从行首剥离发送者
    groupKey: "jsnl-ai-test7", // 捕获的群消息归入哪个群（groupId）
    groupName: "结算能力中心ＡＩ测试(7)", // 对应「聊天群·X」的群名显示
    injectKeyPath: "", // 预留：可指向含注入 key 的本地文件；留空自动品读 credential 记录
  },
});

/** Schemastery schema validated by the loader at plugin activation. */
export const Config = z.object({
  env: z
    .union(ENVIRONMENTS)
    .description("Quantum Secure Messaging deployment environment.")
    .default(DEFAULT_CONFIG.env),
  encryptionMode: z
    .union(ENCRYPTION_MODES)
    .description(
      "quantum_only forces encryption (fail closed, plaintext inbound dropped); quantum_and_plain degrades to plaintext when encryption is unavailable.",
    )
    .default(DEFAULT_CONFIG.encryptionMode),
  autoConnect: z
    .boolean()
    .description("Start the long connection automatically when credentials exist.")
    .default(DEFAULT_CONFIG.autoConnect),
  webhook: z
    .object({
      enabled: z
        .boolean()
        .description(
          "Enable the isomorphic webhook group-bot channel: registers POST /im-external/v1/webhook/send?key=<key> for inbound and lets replies go out through the user-filled push URL.",
        )
        .default(DEFAULT_CONFIG.webhook.enabled),
      publicUrl: z
        .string()
        .description(
          "Optional internet-reachable origin (scheme://host[:port]) used to build the receive webhook address. Leave empty to auto-derive from the advertised/local URL.",
        )
        .default(DEFAULT_CONFIG.webhook.publicUrl),
      botName: z
        .string()
        .description(
          "机器人名称：群消息文本含 @<此名> 才触发该群会话处理与回复，其余只静默记录。支持多个名字用逗号/顿号/斜杠分隔；留空自动取绑定账号的助理名。",
        )
        .default(DEFAULT_CONFIG.webhook.botName),
    })
    .default(DEFAULT_CONFIG.webhook),
  relay: z
    .object({
      enabled: z
        .boolean()
        .description(
          "启用 HTTP+HTTPS 双协议转发 relay：把公网回调地址（如 203.0.113.10:1540）透明透传到 DSH 本机端口，随插件启动自动运行。",
        )
        .default(DEFAULT_CONFIG.relay.enabled),
      host: z
        .string()
        .description("relay 对外监听地址；默认 0.0.0.0（所有网卡，保证平台无论走哪个可达 IP 都能到达），也可指定 203.0.113.10 等具体地址。")
        .default(DEFAULT_CONFIG.relay.host),
      port: z
        .number()
        .min(1)
        .description("relay 对外监听端口（如 1540）。")
        .default(DEFAULT_CONFIG.relay.port),
      target: z
        .string()
        .description("转发目标地址（DSH 本机，通常 127.0.0.1）。")
        .default(DEFAULT_CONFIG.relay.target),
      targetPort: z
        .number()
        .min(0)
        .description("转发目标端口；0 表示自动跟随 DSH webServer 当前实际监听端口。")
        .default(DEFAULT_CONFIG.relay.targetPort),
      keyPath: z
        .string()
        .description("relay TLS 私钥路径（PEM）；留空用 ~/.dsh/quantum-messenger/relay-key.pem。")
        .default(DEFAULT_CONFIG.relay.keyPath),
      certPath: z
        .string()
        .description("relay TLS 证书路径（PEM）；留空用 ~/.dsh/quantum-messenger/relay-cert.pem。")
        .default(DEFAULT_CONFIG.relay.certPath),
    })
    .default(DEFAULT_CONFIG.relay),
  screenwatch: z
    .object({
      enabled: z
        .boolean()
        .description("启用量子密信 PC 客户端屏幕/窗口监控（内网群消息本地接入）。")
        .default(DEFAULT_CONFIG.screenwatch.enabled),
      pollIntervalMs: z
        .number()
        .min(500)
        .description("轮询间隔（毫秒）。")
        .default(DEFAULT_CONFIG.screenwatch.pollIntervalMs),
      procName: z
        .string()
        .description("目标进程名（如 QuantumMessenger.exe），留空则按窗口标题匹配。")
        .default(DEFAULT_CONFIG.screenwatch.procName),
      titleMatch: z
        .string()
        .description("目标群聊窗口标题子串；留空 = 匹配进程下全部窗口。")
        .default(DEFAULT_CONFIG.screenwatch.titleMatch),
      cropFromX: z
        .number()
        .min(0)
        .max(0.99)
        .description("OCR 裁剪起点（0~1 窗口宽度比例，0 = 全窗口；如 0.52 只识别右半聊天区）。")
        .default(DEFAULT_CONFIG.screenwatch.cropFromX),
      requireMention: z
        .boolean()
        .description("仅把 @机器人名 的新行写入会话；false 时未 @ 的新行也当作静默记录。")
        .default(DEFAULT_CONFIG.screenwatch.requireMention),
      senderPrefix: z
        .string()
        .description("发送人前缀（如“发送人：”），用于从行首剥离发送者。")
        .default(DEFAULT_CONFIG.screenwatch.senderPrefix),
      groupKey: z
        .string()
        .description("捕获的群消息归入哪个群（groupId）。")
        .default(DEFAULT_CONFIG.screenwatch.groupKey),
      groupName: z
        .string()
        .description("对应「聊天群·X」的群名显示。")
        .default(DEFAULT_CONFIG.screenwatch.groupName),
    })
    .default(DEFAULT_CONFIG.screenwatch),
});

/** Normalize raw config into the resolved effective config. */
export function normalizeConfig(raw = {}) {
  const env = ENVIRONMENTS.includes(raw.env) ? raw.env : DEFAULT_CONFIG.env;
  const encryptionMode = ENCRYPTION_MODES.includes(raw.encryptionMode)
    ? raw.encryptionMode
    : DEFAULT_CONFIG.encryptionMode;
  const rawWebhook = raw.webhook && typeof raw.webhook === "object" ? raw.webhook : {};
  const rawRelay = raw.relay && typeof raw.relay === "object" ? raw.relay : {};
  const rawSw = raw.screenwatch && typeof raw.screenwatch === "object" ? raw.screenwatch : {};
  return {
    env,
    encryptionMode,
    autoConnect: raw.autoConnect !== false,
    webhook: {
      enabled: rawWebhook.enabled !== false,
      publicUrl: typeof rawWebhook.publicUrl === "string" ? rawWebhook.publicUrl.trim() : "",
      botName: typeof rawWebhook.botName === "string" ? rawWebhook.botName.trim() : "",
    },
    relay: {
      enabled: rawRelay.enabled !== false,
      host:
        typeof rawRelay.host === "string" && rawRelay.host.trim()
          ? rawRelay.host.trim()
          : DEFAULT_CONFIG.relay.host,
      port:
        Number.isFinite(Number(rawRelay.port)) && Number(rawRelay.port) > 0
          ? Number(rawRelay.port)
          : DEFAULT_CONFIG.relay.port,
      target:
        typeof rawRelay.target === "string" && rawRelay.target.trim()
          ? rawRelay.target.trim()
          : DEFAULT_CONFIG.relay.target,
      targetPort:
        Number.isFinite(Number(rawRelay.targetPort)) && Number(rawRelay.targetPort) > 0
          ? Number(rawRelay.targetPort)
          : 0,
      keyPath: typeof rawRelay.keyPath === "string" ? rawRelay.keyPath.trim() : "",
      certPath: typeof rawRelay.certPath === "string" ? rawRelay.certPath.trim() : "",
    },
    screenwatch: {
      enabled: rawSw.enabled !== false,
      pollIntervalMs: Number(rawSw.pollIntervalMs) || DEFAULT_CONFIG.screenwatch.pollIntervalMs,
      procName:
        typeof rawSw.procName === "string" && rawSw.procName.trim()
          ? rawSw.procName.trim()
          : DEFAULT_CONFIG.screenwatch.procName,
      titleMatch:
        typeof rawSw.titleMatch === "string" && rawSw.titleMatch.trim()
          ? rawSw.titleMatch.trim()
          : DEFAULT_CONFIG.screenwatch.titleMatch,
      cropFromX: Number(rawSw.cropFromX) || DEFAULT_CONFIG.screenwatch.cropFromX,
      requireMention: rawSw.requireMention !== false,
      senderPrefix: typeof rawSw.senderPrefix === "string" ? rawSw.senderPrefix : "",
      groupKey: typeof rawSw.groupKey === "string" && rawSw.groupKey.trim() ? rawSw.groupKey.trim() : DEFAULT_CONFIG.screenwatch.groupKey,
      groupName: typeof rawSw.groupName === "string" && rawSw.groupName.trim() ? rawSw.groupName.trim() : DEFAULT_CONFIG.screenwatch.groupName,
    },
  };
}
