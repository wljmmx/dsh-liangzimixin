/**
 * Quantum Messenger — isomorphic webhook protocol (group-bot channel).
 *
 * 同构 Webhook：入站接收与出站推送共用同一请求形态
 *   POST {origin}/im-external/v1/webhook/send?key=<key>  +  JSON 消息体
 *
 *  - 入站：官方平台（或群聊机器人）把群内消息 POST 到本插件的接收地址
 *    （由 DSH 生成并展示，{host} 自动推断、可在 GUI 覆盖），经 key 校验后
 *    归一化为 { conversationId, senderId, text, messageType } 并通过既有
 *    session 路由（router.converse）灌入「量子密信·对接会话」，由模型回复。
 *  - 出站：用户在官方建立机器人后，把获得的推送消息地址（pushUrl，
 *    形如 https://…/im-external/v1/webhook/send?key=…）填入 GUI；插件按同一
 *    webhook 协议 POST 回复到该地址。
 *
 * 密钥卫生：入站 key 与出站 pushUrl（含其 key）都是能力令牌，只存于 DSH
 * Credential 记录（quantum-messenger/webhook），不写配置、状态、日志。
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import * as store from "./store.js";
import { WEBHOOK_PATH, DEFAULT_AGENT_NAME } from "./config.js";

const LOG_PREFIX = "[quantum-messenger][webhook]";
const BODY_MAX_BYTES = 1024 * 1024; // 1 MiB
const OUTBOUND_TIMEOUT_MS = 10_000;

/* ------------------------------------------------------------ small helpers */

function mask(id) {
  if (typeof id !== "string" || !id) return "";
  if (id.length <= 8) return "****";
  return `${id.slice(0, 3)}****${id.slice(-4)}`;
}

/** Safe-ish compare for the webhook key (constant time when lengths match). */
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/** 24 random bytes -> 48 hex chars; enough entropy for a webhook capability key. */
function generateKey() {
  return randomBytes(24).toString("hex");
}

function isLoopbackOrigin(origin) {
  try {
    const u = new URL(origin);
    const h = String(u.hostname || "").replace(/^\[|\]$/g, "").toLowerCase();
    return h === "localhost" || h === "::1" || /^127\.\d{1,3}(\.\d{1,3}){2}$/.test(h);
  } catch {
    return false;
  }
}

/**
 * Normalize a configured/derived base URL to { scheme, host, origin }.
 * Accepts "host.example.com", "https://10.0.0.2:8443", "http://localhost:1540".
 * Appends https:// when no scheme is present. Returns null on invalid input.
 */
function normalizeOrigin(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  let raw = value.trim();
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) raw = `https://${raw}`;
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const host = u.host; // hostname[:port]
  const origin = `${u.protocol}//${host}`;
  return { scheme: u.protocol.slice(0, -1), host, origin };
}

/** Build the outbound body following the platform's 对话机器人 reply dialect:
 *  POST {callBackUrl} with `{ type:"text", textMsg:{ content, groupId? } }`.
 *  `conversationId` (即平台 groupId) 给出时，回复会被平台路由回该群。
 *  （此前的 { msgtype, text, conversationId } 自定义形态是平台不认识的，
 *    平台校验参数[type]，故废弃。） */
export function buildOutboundBody(text, msgtype = "text", conversationId) {
  void msgtype; // 平台 im-external 仅支持 text/image/file；正文一律按 text 发送
  const inner = { content: String(text) };
  if (conversationId) inner.groupId = String(conversationId);
  return { type: "text", textMsg: inner };
}

function pick(obj, keys) {
  if (!obj || typeof obj !== "object") return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (v != null && v !== "") return v;
  }
  return undefined;
}

/**
 * Normalize an inbound webhook payload into { conversationId, senderId, text,
 * messageType } regardless of the exact wrapper the platform uses. Accepts:
 *   - raw text bodies;
 *   - `{ event: "message", data: { ... } }`-style wrappers;
 *   - direct `{ msgtype: "text", text: { content } }` / markdown shapes
 *     (the shared /webhook/send protocol itself, so the two sides stay 同构);
 *   - loose `{ content, senderId, conversationId }` objects.
 * Returns { error } when nothing usable can be extracted.
 */
export function normalizeInbound(input) {
  let obj = input;
  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) return { error: "empty-body" };
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        obj = JSON.parse(trimmed);
      } catch {
        obj = trimmed;
      }
    } else {
      return {
        text: trimmed,
        senderId: undefined,
        conversationId: "webhook",
        messageType: "text",
        wrapped: false,
      };
    }
  }
  if (obj == null || typeof obj !== "object") {
    return { error: "unparseable-payload" };
  }

  const wrapped = !Array.isArray(obj) && obj.event != null && (obj.data != null || obj.message != null || obj.payload != null);
  const root = wrapped ? (obj.data ?? obj.message ?? obj.payload ?? {}) : obj;
  if (!root || typeof root !== "object" || Array.isArray(root)) {
    return { error: "unparseable-payload" };
  }

  // messageType + content object.
  // 官方 IM → 对话机器人 的提问载荷使用托管方言：
  //   { type:"text", callBackUrl, callBackMethod, phone, groupId, tenantId,
  //     robotId, textMsg:{ content } | imageMsg:{ fileId } | fileMsg:{ fileId } }
  // 本地探测/同构回读使用 { msgtype, text:{ content } } 等宽松形态；两者都收。
  const msgtypeField = pick(root, ["msgtype", "msgType", "MsgType", "messageType", "type"]);
  let text = null;
  let contentObj = null;
  const mtLower = msgtypeField && typeof msgtypeField === "string" ? msgtypeField.toLowerCase() : "";
  if (mtLower) {
    if (mtLower === "text") contentObj = root.textMsg ?? root.text ?? root.Text;
    else if (mtLower === "image") contentObj = root.imageMsg ?? root.image;
    else if (mtLower === "file" || mtLower === "media") contentObj = root.fileMsg ?? root.file;
    else if (mtLower === "markdown" || mtLower === "md") contentObj = root.textMsg ?? root.markdown ?? root.Markdown;
    else contentObj = root[mtLower] ?? root;
  } else {
    contentObj = root.textMsg ?? root.text;
    if (contentObj && typeof contentObj === "object") contentObj = contentObj;
    else contentObj = root.text && typeof root.text === "object" ? root.text
      : root.markdown && typeof root.markdown === "object" ? root.markdown
      : null;
  }
  if (contentObj && typeof contentObj === "object") text = pick(contentObj, ["content", "text", "fileId", "url", "name"]);
  else if (typeof contentObj === "string") text = contentObj;
  // 图片/文件消息没有可读正文：给一个占位文本，别兜底 dump 整包。
  if (text == null && contentObj && typeof contentObj === "object") {
    const fileId = contentObj.fileId ?? contentObj.mediaId ?? contentObj.file_url;
    if (fileId) text = `[${mtLower || "media"}消息 fileId=${String(fileId).slice(0, 60)}]`;
  }
  if (text == null) text = pick(root, ["content", "text", "msg", "body", "message"]);
  if (text == null) text = pick(obj, ["content", "text", "msg"]);
  if (typeof text !== "string") {
    const hasKeys = root && typeof root === "object" && Object.keys(root).length > 0;
    if (!hasKeys) return { error: "no-text" };
    try {
      text = JSON.stringify(root);
    } catch {
      return { error: "no-text" };
    }
  }
  text = String(text).trim();
  if (!text) return { error: "empty-content" };

  const SENDER_KEYS = ["senderId", "sender_id", "from", "fromUser", "fromUserName", "fromUserId", "sender", "user", "userId", "uid", "phone", "mobile", "fromPhone", "userPhone"];
  const senderRaw = pick(root, SENDER_KEYS) ?? pick(obj, SENDER_KEYS);
  const GROUP_NAME_KEYS = ["groupName", "group_name", "roomName", "room_name", "chatName", "chat_name", "chatroomName", "chatroom_name", "groupTitle", "title"];
  const groupName = pick(root, GROUP_NAME_KEYS) ?? pick(obj, GROUP_NAME_KEYS);
  const conversationRaw =
    pick(root, ["conversationId", "conversation_id", "chatId", "chat_id", "roomId", "room_id", "groupId", "group_id", "group", "toUserName", "toUser", "to"]) ??
    pick(obj, ["conversationId", "chatId", "groupId", "roomId"]);

  const senderId = senderRaw == null || senderRaw === "" ? undefined : String(senderRaw);
  const conversationId = conversationRaw == null || conversationRaw === "" ? "webhook" : String(conversationRaw);
  const messageType = msgtypeField && typeof msgtypeField === "string" ? msgtypeField.toLowerCase() : "text";

  // 显式 mention 标记（供群聊 @机器人名 判定优先使用）。
  const mentionFlags = {};
  for (const k of ["mention", "mentioned", "isMention", "isMentioned", "atMe", "at_me", "is_at_me", "mentionedBot", "isMentionMe", "atBot", "mentionedBotName", "mentionedBotNames", "mentionedNames", "atBots", "at_list", "mention_list", "mentionedList"]) {
    const v = pick(root, [k]);
    if (v !== undefined) mentionFlags[k] = v;
  }

  return {
    text,
    senderId,
    conversationId,
    messageType,
    wrapped: Boolean(wrapped),
    name: groupName == null || groupName === "" ? undefined : String(groupName).slice(0, 120),
    mentionFlags,
    // 官方 IM → 对话机器人 载荷里的回填路由信息（供回复与诊断透传）。
    meta: {
      callBackUrl: pick(root, ["callBackUrl", "callbackUrl", "callback_url"]),
      callBackMethod: pick(root, ["callBackMethod", "callbackMethod", "callback_method"]),
      tenantId: pick(root, ["tenantId", "tenant_id"]),
      robotId: pick(root, ["robotId", "robot_id"]),
    },
  };
}

function maskPushUrl(url) {
  if (typeof url !== "string" || !url) return "";
  try {
    const u = new URL(url);
    let changed = false;
    for (const k of ["key", "secret", "token", "appSecret", "appsecret"]) {
      const v = u.searchParams.get(k);
      if (v) {
        u.searchParams.set(k, mask(v));
        changed = true;
      }
    }
    return changed ? u.toString() : url;
  } catch {
    return mask(url);
  }
}

function readBody(req, maxBytes) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on("data", (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > maxBytes) {
        done = true;
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", () => {
      if (done) return;
      done = true;
      resolve(null);
    });
  });
}

/* ---------------------------------------------------------------- service  */

/**
 * Create the webhook channel. Call `register(webServerCtx)` inside the
 * ["connection","webServer"] inject to mount the HTTP route; the returned
 * object is handed to RPC and tools.
 */
export function createWebhook({ ctx, cfg, router, relay }) {
  let webServer = null;
  let webApp = null;
  let memoryCap = null; // { webhookKey, pushUrl } fallback when credentials are absent

  const warn = (msg, meta) => { try { ctx.logger?.warn(msg, meta); } catch { /* noop */ } };
  const log = (msg, meta) => { try { ctx.logger?.info(msg, meta); } catch { /* noop */ } };

  function credentials() {
    try {
      return ctx.get("credentials");
    } catch {
      return undefined;
    }
  }

  async function loadCap() {
    const creds = credentials();
    if (creds) {
      const rec = await store.readWebhookRecord(creds);
      if (rec && (rec.webhookKey || rec.pushUrl)) {
        return { webhookKey: rec.webhookKey || "", pushUrl: rec.pushUrl || "" };
      }
    }
    if (memoryCap) return memoryCap;
    memoryCap = { webhookKey: generateKey(), pushUrl: "" };
    return memoryCap;
  }

  async function saveCap(mutate) {
    const current = await loadCap();
    const next = await mutate(current);
    if (!next || typeof next !== "object") return current;
    const creds = credentials();
    if (creds) {
      const written = await store.writeWebhookRecord(creds, () => ({ ...next }));
      if (written) memoryCap = null;
      return written || next;
    }
    memoryCap = { ...next };
    return memoryCap;
  }

  async function capRecord() {
    const creds = credentials();
    if (!creds) return null;
    const rec = await store.readWebhookRecord(creds);
    return rec && (rec.webhookKey || rec.pushUrl) ? rec : null;
  }

  /** Ensure an inbound key exists (persisted in the credential record). */
  async function ensureKey() {
    const cap = await loadCap();
    if (cap && cap.webhookKey) {
      // Persist idempotently so an in-memory first-generation key survives
      // restarts; skip when the credential record already holds this key.
      const rec = await capRecord();
      if (!rec || rec.webhookKey !== cap.webhookKey) {
        await saveCap((c) => ({ ...c, webhookKey: cap.webhookKey }));
      }
      return cap.webhookKey;
    }
    const saved = await saveCap((c) => ({ ...c, webhookKey: generateKey() }));
    return saved.webhookKey;
  }

  function runtimeSettings() {
    const st = store.getWebhookSettings() || {};
    const enabled = typeof st.enabled === "boolean" ? st.enabled : cfg.webhook.enabled !== false;
    const publicUrl = typeof st.publicUrl === "string" && st.publicUrl.trim()
      ? st.publicUrl.trim()
      : (cfg.webhook.publicUrl || "");
    const botName = typeof st.botName === "string" && st.botName.trim()
      ? st.botName.trim()
      : (cfg.webhook.botName || "");
    return { enabled, publicUrl, botName };
  }

  /**
   * 当前机器人名（用于群消息 @机器人名 判定）。
   * 优先级：webhook 运行时覆盖（GUI/工具写入）→ 配置 webhook.botName → 绑定账号 assistant 名 → 默认名。
   * 该名只用于 @ 检测，不视为敏感信息，但仍只读输出、不进状态外泄。
   */
  function getBotName() {
    const { botName } = runtimeSettings();
    if (botName) return botName;
    try {
      const account = store.getAccount();
      if (account && typeof account.agentName === "string" && account.agentName.trim()) {
        return account.agentName.trim();
      }
    } catch { /* store unavailable */ }
    return DEFAULT_AGENT_NAME;
  }

  /** Effective base origin: explicit override > advertised URL > local origin. */
  function baseOrigin() {
    const { publicUrl } = runtimeSettings();
    const explicit = normalizeOrigin(publicUrl);
    if (explicit) return explicit;
    const adv = webApp?.getAdvertisedUrl?.();
    const advNorm = typeof adv === "string" ? normalizeOrigin(adv) : null;
    if (advNorm && !isLoopbackOrigin(advNorm.origin)) return advNorm;
    const local = webServer?.getOrigin?.();
    const localNorm = typeof local === "string" ? normalizeOrigin(local) : null;
    if (localNorm) return localNorm;
    return null;
  }

  /** Live status for the GUI, RPC and tools (secrets masked). */
  async function status() {
    const cap = await loadCap();
    const { enabled, publicUrl } = runtimeSettings();
    const base = baseOrigin();
    const keySet = Boolean(cap.webhookKey);
    const loopback = Boolean(base && isLoopbackOrigin(base.origin));
    const receiveUrl = enabled && keySet && base ? `${base.origin}${WEBHOOK_PATH}?key=${cap.webhookKey}` : "";
    const st = {
      enabled,
      publicUrl,
      path: WEBHOOK_PATH,
      host: base ? base.host : "",
      loopback,
      keySet,
      keyMasked: mask(cap.webhookKey || ""),
      pushUrlSet: Boolean(cap.pushUrl),
      pushUrlMasked: maskPushUrl(cap.pushUrl || ""),
      receiveUrl,
      botName: getBotName(),
      // 群对接模型：webhook 群消息只对 @机器人名 触发回复，其余静默记录。
      mentionFilter: true,
    };
    if (enabled && loopback) {
      st.notice =
        "当前解析到的 host 为本地回环地址，公网平台无法直接回调。请在官方配置回调/推送地址时填写公网可达的 publicUrl（或在 GUI 覆盖 host），并确保 DSH 端口对平台可达。";
    }
    try {
      st.groups = store.listGroups();
    } catch {
      st.groups = [];
    }
    st.relay =
      typeof relay?.status === "function"
        ? relay.status()
        : { enabled: false, running: false, error: "relay unavailable" };
    return st;
  }

  /** Apply runtime changes: pushUrl (credential), enabled/publicUrl (state). */
  async function set(changes = {}) {
    const applied = {};
    if (Object.prototype.hasOwnProperty.call(changes, "enabled")) {
      const enabled = Boolean(changes.enabled);
      store.setWebhookSettings({ enabled });
      applied.enabled = enabled;
      if (enabled) await ensureKey();
    }
    if (typeof changes.publicUrl === "string") {
      const value = changes.publicUrl.trim();
      if (value && !normalizeOrigin(value)) {
        return { ok: false, message: "publicUrl 不是合法的 http(s) 地址（形如 https://bot.example.com 或 https://10.0.0.2:8443）。" };
      }
      store.setWebhookSettings({ publicUrl: value });
      applied.publicUrl = value;
    }
    if (typeof changes.pushUrl === "string") {
      const value = changes.pushUrl.trim();
      if (value && !normalizeOrigin(value)) {
        return { ok: false, message: "推送消息地址不是合法的 http(s) 地址（应在量子密信官方建立机器人后获得）。" };
      }
      await saveCap((c) => ({ ...c, pushUrl: value }));
      applied.pushUrl = value;
    }
    if (typeof changes.botName === "string") {
      const value = changes.botName.trim();
      store.setWebhookSettings({ botName: value });
      applied.botName = value;
    }
    return { ok: true, applied, status: await status() };
  }

  async function regenerateKey() {
    await saveCap((c) => ({ ...c, webhookKey: generateKey() }));
    return status();
  }

  /**
   * Send one message through the user-configured outbound pushUrl using the
   * shared webhook protocol. `msgtype` is 'text' (default) or 'markdown'.
   * `conversationId` (可选) 表示回复目标是哪个聊天群：给出时随同构 body 一并
   * 带上（body.conversationId），由站点/平台路由回该群。
   */
  async function sendText({ text, msgtype, conversationId }) {
    if (typeof text !== "string" || !text.trim()) {
      return { ok: false, message: "发送内容不能为空", code: "bad-request" };
    }
    const cap = await loadCap();
    if (!cap.pushUrl) {
      return {
        ok: false,
        message: "未设置推送消息地址（pushUrl）。请先在量子密信官方建立机器人，把获得的 webhook 地址填入设置页。",
        code: "no-push-url",
      };
    }
    if (typeof fetch !== "function") {
      return { ok: false, message: "当前运行时无 fetch，无法发起出站 Webhook 请求", code: "no-fetch" };
    }
    const convId = conversationId ? String(conversationId).slice(0, 512) : null;
    const body = buildOutboundBody(text, msgtype, convId);
    let resp;
    let raw = "";
    let data = null;
    try {
      resp = await fetch(cap.pushUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(OUTBOUND_TIMEOUT_MS),
      });
      raw = await resp.text();
    } catch (err) {
      store.journal("webhook-out.log", "send-failed", {
        httpStatus: null,
        conversationId: convId,
        error: String(err?.message || err),
      });
      return { ok: false, message: `请求推送地址失败：${err.message || err}`, code: "request-error" };
    }
    try {
      data = raw ? JSON.parse(raw) : null;
    } catch {
      data = null;
    }
    const errcode = data?.errcode;
    const okResp = resp.status >= 200 && resp.status < 300 && (errcode == null || Number(errcode) === 0);
    store.journal("webhook-out.log", okResp ? "sent" : "send-failed", {
      httpStatus: resp.status,
      conversationId: convId,
      errcode: errcode ?? null,
      ok: okResp,
      len: text.length,
      body: body,
    });
    return {
      ok: okResp,
      httpStatus: resp.status,
      errcode: errcode ?? null,
      errmsg: data?.errmsg || data?.message || (okResp ? "ok" : "平台返回非成功"),
      result: data,
    };
  }

  /** Mount the HTTP route on the injected web context. Returns the disposer. */
  function register(webContext) {
    const isContext = webContext != null && typeof webContext.extend === "function" && typeof webContext.get === "function";
    webServer = isContext ? webContext.get("webServer") : webContext?.webServer;
    try {
      webApp = isContext ? webContext.get("webApp") : webContext?.webApp;
    } catch {
      webApp = undefined;
    }
    if (!webServer || typeof webServer.register !== "function") {
      warn(`${LOG_PREFIX} webServer unavailable; webhook route skipped`);
      return () => {};
    }
    void ensureKey().catch((err) => warn(`${LOG_PREFIX} ensureKey failed`, { error: err.message }));
    log(`${LOG_PREFIX} mounting route`, { path: WEBHOOK_PATH });
    let disposer = () => {};
    try {
      disposer = webServer.register({
        kind: "exact",
        path: WEBHOOK_PATH,
        handler: (req, res) => void handleRequest(req, res),
      });
    } catch (err) {
      warn(`${LOG_PREFIX} route register failed (already owned?)`, { error: err.message });
    }
    return () => {
      try {
        disposer?.();
      } catch {
        /* noop */
      }
    };
  }

  async function handleRequest(req, res) {
    const sendJson = (status, obj) => {
      try {
        const raw = JSON.stringify(obj);
        res.writeHead(status, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": Buffer.byteLength(raw),
        });
        res.end(raw);
      } catch {
        /* response already sent */
      }
    };
    try {
      const { enabled } = runtimeSettings();
      if (!enabled) {
        sendJson(404, { errcode: 40400, errmsg: "webhook disabled" });
        return;
      }
      const cap = await loadCap();
      let url;
      try {
        url = new URL(req.url || "/", "http://localhost");
      } catch {
        sendJson(400, { errcode: 40000, errmsg: "bad request" });
        return;
      }
      const got = url.searchParams.get("key") || url.searchParams.get("token") || req.headers["x-webhook-key"];
      const keyOk = !!(cap.webhookKey && safeEqual(String(got || ""), cap.webhookKey));
      const badKey = () => {
        store.journal("webhook-in.log", "bad-key", { remote: String(req.socket?.remoteAddress || "") });
        sendJson(401, { errcode: 40013, errmsg: "invalid key" });
      };
      if (req.method === "GET" || req.method === "HEAD") {
        if (!keyOk) { badKey(); return; }
        sendJson(200, { errcode: 0, errmsg: "ok", mode: "liangzimixin webhook receive", path: WEBHOOK_PATH });
        return;
      }
      if (req.method !== "POST") {
        if (!keyOk) { badKey(); return; }
        sendJson(405, { errcode: 40500, errmsg: "method not allowed" });
        return;
      }
      const rawBody = await readBody(req, BODY_MAX_BYTES);
      if (rawBody == null) {
        sendJson(413, { errcode: 41300, errmsg: "body too large" });
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        parsed = rawBody;
      }
      const normalized = normalizeInbound(parsed);
      // 官方提问容错：平台可能剥离/改写注册地址的 ?key=。只要 body 是官方提问形态
      // （有 groupId+发送方 + 官方 text/image/file/media 类型 + 带 callBackUrl），
      // 视为可信的一次回调放行并单独记账，避免一次性注册后因 key 小失配丢掉真实回调。
      let receivedAs = "inbound";
      if (!keyOk) {
        const mt = normalized.messageType || "";
        const officialShape =
          !normalized.error &&
          normalized.conversationId && normalized.conversationId !== "webhook" &&
          (normalized.meta?.callBackUrl || normalized.senderId) &&
          ["text", "image", "file", "media"].includes(mt);
        if (!officialShape) {
          store.journal("webhook-in.log", "bad-key", {
            remote: String(req.socket?.remoteAddress || ""),
            err: normalized.error || "not-official-question",
          });
          sendJson(401, { errcode: 40013, errmsg: "invalid key" });
          return;
        }
        receivedAs = "inbound-official-nokey";
      }
      if (normalized.error) {
        sendJson(400, { errcode: 40000, errmsg: `bad request: ${normalized.error}` });
        return;
      }
      const { text, senderId, conversationId, messageType, name, mentionFlags, meta } = normalized;
      store.journal("webhook-in.log", receivedAs, {
        conversationId: String(conversationId).slice(0, 64),
        senderId: String(senderId || "").slice(0, 64),
        messageType,
        len: text.length,
        groupName: name ? String(name).slice(0, 64) : undefined,
      });
      // 官方平台只会把「面向机器人本人的提问/@」推送过来，群内到达即表示点名；
      // 显式标记以防文本里 @名 写法与平台显示名不一致时被静默吞掉。
      const flags = conversationId !== "webhook"
        ? { ...mentionFlags, isMentioned: true, atMe: true }
        : mentionFlags;
      try {
        await router.converse({
          conversationId,
          text,
          message: {
            senderId: senderId || "webhook用户",
            isEncrypted: false,
            source: "webhook",
            messageType,
            name,
            groupName: name,
            mentionFlags: flags,
            meta,
          },
        });
      } catch (err) {
        store.journal("webhook-in.log", "routing-failed", {
          conversationId: String(conversationId).slice(0, 64),
          error: String(err?.message || err),
        });
      }
      sendJson(200, { errcode: 0, errmsg: "ok" });
    } catch (err) {
      warn(`${LOG_PREFIX} request error`, { error: err?.message || err });
      sendJson(500, { errcode: 50000, errmsg: "internal error" });
    }
  }

  return {
    register,
    handleRequest,
    status,
    set,
    regenerateKey,
    sendText,
    ensureKey,
    runtimeSettings,
    getBotName,
    baseOrigin,
    normalizeInbound,
    buildOutboundBody,
  };
}
