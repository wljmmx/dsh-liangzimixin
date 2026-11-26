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
import { WEBHOOK_PATH } from "./config.js";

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

/** Build the outbound body following the shared webhook protocol. */
export function buildOutboundBody(text, msgtype = "text") {
  const mt = msgtype === "markdown" || msgtype === "md" ? "markdown" : "text";
  const key = mt === "markdown" ? "markdown" : "text";
  return { msgtype: mt, [key]: { content: String(text) } };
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
  const msgtypeField = pick(root, ["msgtype", "msgType", "MsgType", "messageType", "type"]);
  let text = null;
  let contentObj = null;
  if (msgtypeField && typeof msgtypeField === "string") {
    const mt = msgtypeField.toLowerCase();
    if (mt === "text") contentObj = root.text ?? root.Text;
    else if (mt === "markdown" || mt === "md") contentObj = root.markdown ?? root.Markdown;
    else contentObj = root[mt] ?? root;
  } else {
    contentObj = root.text && typeof root.text === "object" ? root.text
      : root.markdown && typeof root.markdown === "object" ? root.markdown
      : null;
  }
  if (contentObj && typeof contentObj === "object") text = pick(contentObj, ["content", "text"]);
  else if (typeof contentObj === "string") text = contentObj;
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

  const SENDER_KEYS = ["senderId", "sender_id", "from", "fromUser", "fromUserName", "fromUserId", "sender", "user", "userId", "uid"];
  const senderRaw = pick(root, SENDER_KEYS) ?? pick(obj, SENDER_KEYS);
  const conversationRaw =
    pick(root, ["conversationId", "conversation_id", "chatId", "chat_id", "roomId", "room_id", "groupId", "group_id", "group", "toUserName", "toUser", "to"]) ??
    pick(obj, ["conversationId", "chatId", "groupId", "roomId"]);

  const senderId = senderRaw == null || senderRaw === "" ? undefined : String(senderRaw);
  const conversationId = conversationRaw == null || conversationRaw === "" ? "webhook" : String(conversationRaw);
  const messageType = msgtypeField && typeof msgtypeField === "string" ? msgtypeField.toLowerCase() : "text";

  return { text, senderId, conversationId, messageType, wrapped: Boolean(wrapped) };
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
export function createWebhook({ ctx, cfg, router }) {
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

  /** Ensure an inbound key exists (persisted in the credential record). */
  async function ensureKey() {
    const cap = await loadCap();
    if (cap.webhookKey) return cap.webhookKey;
    const saved = await saveCap((c) => ({ ...c, webhookKey: generateKey() }));
    return saved.webhookKey;
  }

  function runtimeSettings() {
    const st = store.getWebhookSettings() || {};
    const enabled = typeof st.enabled === "boolean" ? st.enabled : cfg.webhook.enabled !== false;
    const publicUrl = typeof st.publicUrl === "string" && st.publicUrl.trim()
      ? st.publicUrl.trim()
      : (cfg.webhook.publicUrl || "");
    return { enabled, publicUrl };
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
    };
    if (enabled && loopback) {
      st.notice =
        "当前解析到的 host 为本地回环地址，公网平台无法直接回调。请在官方配置回调/推送地址时填写公网可达的 publicUrl（或在 GUI 覆盖 host），并确保 DSH 端口对平台可达。";
    }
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
    return { ok: true, applied, status: await status() };
  }

  async function regenerateKey() {
    await saveCap((c) => ({ ...c, webhookKey: generateKey() }));
    return status();
  }

  /**
   * Send one message through the user-configured outbound pushUrl using the
   * shared webhook protocol. `msgtype` is 'text' (default) or 'markdown'.
   */
  async function sendText({ text, msgtype }) {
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
    const body = buildOutboundBody(text, msgtype);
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
      errcode: errcode ?? null,
      ok: okResp,
      len: text.length,
      msgtype: body.msgtype,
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
      if (!cap.webhookKey || !safeEqual(String(got || ""), cap.webhookKey)) {
        store.journal("webhook-in.log", "bad-key", { remote: String(req.socket?.remoteAddress || "") });
        sendJson(401, { errcode: 40013, errmsg: "invalid key" });
        return;
      }
      if (req.method === "GET" || req.method === "HEAD") {
        sendJson(200, { errcode: 0, errmsg: "ok", mode: "quantum-messenger webhook receive", path: WEBHOOK_PATH });
        return;
      }
      if (req.method !== "POST") {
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
      if (normalized.error) {
        sendJson(400, { errcode: 40000, errmsg: `bad request: ${normalized.error}` });
        return;
      }
      const { text, senderId, conversationId, messageType } = normalized;
      store.journal("webhook-in.log", "inbound", {
        conversationId: String(conversationId).slice(0, 64),
        senderId: String(senderId || "").slice(0, 64),
        messageType,
        len: text.length,
      });
      try {
        await router.converse({
          conversationId,
          text,
          message: { senderId: senderId || "webhook用户", isEncrypted: false, source: "webhook", messageType },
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
    baseOrigin,
    normalizeInbound,
    buildOutboundBody,
  };
}
