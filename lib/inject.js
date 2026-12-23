/**
 * Quantum Messenger — 本地注入接口（内网障碍下的群消息接收入口）。
 *
 * 背景：DSH 运行于内网，无法接收平台公网 webhook 回调（见 MEMORY 关于 relay
 * 收不到真实回调的记录）。因此群消息改由「量子密信 PC 客户端屏幕/窗口监控」
 * 在本地捕获，再经本接口注入 DSH 的「聊天群·X」会话作为入站输入。
 *
 * 本模块提供一条**仅回环（loopback）**可达的本地 HTTP 接口：
 *   POST /liangzimixin/internal/inject?key=<localKey>
 *   body: { groupId, groupName, senderId, text, ts? }
 *
 * 端点会：
 *  1) 校验能力 key（存于 DSH Credential 记录 quantum-messenger/local-inject，
 *     非平台机密，仅用于回环防护，避免局域网内随意写入）；
 *  2) 归一化后交给 router.converse({ source:'local-inject', ... })——无论是否
 *     @ 机器人都静默记录到该群历史；@ 到机器人名才触发该群会话处理并回复。
 *
 * 同机监控程序（lib/screenwatch.js）既可直接调用 router，也按用户所选走本
 * HTTP 接口（相同进程内、经 loopback POST），二者解耦、可独立使用。
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import * as store from "./store.js";
import { normalizeOcrText } from "./ocrtext.js";

const LOG_PREFIX = "[quantum-messenger][inject]";
const BODY_MAX_BYTES = 1024 * 1024; // 1 MiB

/** CredentialKey 承载本地注入能力 key（回环防护令牌）。 */
export const LOCAL_INJECT_RECORD_KEY = "quantum-messenger/local-inject";

/** 本地注入接口对外路径（仅 loopback）。 */
export const INJECT_PATH = "/liangzimixin/internal/inject";

function sendJson(res, status, obj) {
  try {
    res.statusCode = status;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(JSON.stringify(obj));
  } catch { /* noop */ }
}

/** 解析请求体为 JSON（限制大小），非法时返回 null。 */
function readBody(req, warn) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on("data", (d) => {
      size += d.length;
      if (size > BODY_MAX_BYTES) {
        resolve(null);
        try { req.destroy(); } catch { /* noop */ }
        return;
      }
      chunks.push(d);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        resolve(null);
      }
    });
    req.on("error", () => resolve(null));
  });
}

/**
 * 创建本地注入服务。
 * @param {object} opts
 * @param {object} opts.ctx       DSH Cordis context
 * @param {object} opts.router    session router（拥有 converse）
 * @param {object} opts.store     store 模块引用
 * @returns {{ register:Function, ensureKey:Function, getKey:Function, handleRequest:Function, status:Function }}
 */
export function createInject({ ctx, router, webhook }) {
  const log = (msg, meta) => { try { ctx.logger?.info(msg, meta); } catch { /* noop */ } };
  const warn = (msg, meta) => { try { ctx.logger?.warn(msg, meta); } catch { /* noop */ } };

  /**
   * 取得（不存在则生成并保存）本地注入能力 key。存于 Credential 记录：
   * 从记录安全性上讲是能力令牌，故与 webhook key 一样放进 credentials。
   */
  async function ensureKey() {
    const credentials = ctx.credentials;
    if (!credentials || typeof credentials.readRecord !== "function") {
      throw new Error("credentials service unavailable");
    }
    let payload = null;
    try {
      const rec = await credentials.readRecord(LOCAL_INJECT_RECORD_KEY);
      if (rec && rec.kind === "grant" && rec.payload && typeof rec.payload === "object") {
        payload = rec.payload;
      }
    } catch { /* no such record */ }
    if (payload?.key) return String(payload.key);
    const key = randomBytes(24).toString("hex"); // 48 hex chars
    if (typeof credentials.modifyRecord === "function") {
      const updated = await credentials.modifyRecord(LOCAL_INJECT_RECORD_KEY, async (current) => {
        if (current && current.kind === "grant" && current.payload?.key) {
          return undefined; // keep untouched
        }
        return { kind: "grant", payload: { key } };
      });
      if (updated && updated.kind === "grant" && updated.payload?.key) {
        return String(updated.payload.key);
      }
    }
    return key;
  }

  /** 读取当前 key（不触发写入）；供状态/界面展示。 */
  async function getKey() {
    const credentials = ctx.credentials;
    if (!credentials || typeof credentials.readRecord !== "function") return "";
    try {
      const rec = await credentials.readRecord(LOCAL_INJECT_RECORD_KEY);
      if (rec && rec.kind === "grant" && rec.payload && typeof rec.payload === "object") {
        return String(rec.payload.key || "");
      }
      return "";
    } catch {
      return "";
    }
  }

  function safeEqual(a, b) {
    if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
    const ba = Buffer.from(a);
    const bb = Buffer.from(b);
    if (ba.length !== bb.length) return false;
    return timingSafeEqual(ba, bb);
  }

  /**
   * 处理一次本地注入请求（独立于 HTTP 框架，便于测试）。
   * @returns {Promise<object>} 结果对象
   */
  async function handleRequest({ query = {}, body, keyHint }) {
    const provided = query?.key || keyHint;
    const expected = await getKey();
    if (!expected || !provided || !safeEqual(String(provided), expected)) {
      return { error: { code: `unauthorized`, message: "本地注入 key 无效" } };
    }
    if (!body || typeof body !== "object") {
      return { error: { code: "bad-request", message: "请求体必须是 JSON 对象" } };
    }
    const groupId = String(body.groupId ?? body.conversationId ?? body.groupKey ?? "").trim();
    // OCR 会给中文逐字加空格（"结 算 助 手"→"结算助手"），进会话前统一清洗，
    // 避免正文带噪声空格写入群历史、也避免文本匹配出现偏差。
    const text = normalizeOcrText(String(body.text ?? body.content ?? "")).trim();
    if (!groupId) return { error: { code: "bad-request", message: "缺少 groupId" } };
    if (!text) return { error: { code: "bad-request", message: "缺少 text" } };

    const conversationId = groupId;
    const message = {
      source: "local-inject",
      senderId: String(body.senderId ?? body.from ?? "PC端").slice(0, 128),
      groupName: String(body.groupName ?? body.name ?? "").trim().slice(0, 60) || undefined,
      messageType: body.messageType === "markdown" ? "markdown" : "text",
    };
    // PC 端屏幕监控（screenwatch）已对 OCR 文本做过 @机器人名 判定，
    // 显式携带 mention 标记可避免 OCR 错字/空格残留导致二次判定失败
    // （那会让 @ 消息只静默记录而不触发模型回复）。
    if (body.mention === true) message.mentionFlags = { mention: true };

    try {
      const result = await router.converse({ conversationId, text, message });
      store.journal("inbound.log", "local-inject-ok", {
        conversationId: String(conversationId).slice(0, 64),
        senderId: message.senderId,
        len: text.length,
        silent: result?.silent,
        sessionId: result?.sessionId || null,
      });
      log(`${LOG_PREFIX} injected`, {
        conversationId,
        senderId: message.senderId,
        len: text.length,
        silent: result?.silent,
      });
      return { ok: true, silent: Boolean(result?.silent), sessionId: result?.sessionId || null };
    } catch (err) {
      warn(`${LOG_PREFIX} inject failed`, { conversationId, error: err.message });
      store.journal("inbound.log", "local-inject-failed", {
        conversationId: String(conversationId).slice(0, 64),
        error: String(err?.message || err),
      });
      return { error: { code: "internal", message: err.message || "内部错误" } };
    }
  }

  /**
   * 把 HTTP 路由挂到 DSH webServer（connection/webServer inject 内）。
   */
  function register(webContext) {
    const webServer = webContext?.webServer ?? webContext?.get?.("webServer");
    if (!webServer) {
      warn(`${LOG_PREFIX} webServer unavailable; local inject route not mounted`);
      return () => {};
    }
    let route = null;
    try {
      route = webServer.route(
        INJECT_PATH,
        async (req, res) => {
          try {
            // 仅允许回环来源，避免局域网随意写入。
            const remote = req.socket?.remoteAddress || "";
            const host = String(remote).replace(/^::ffff:/, "");
            if (host !== "127.0.0.1" && host !== "::1" && host !== "localhost") {
              return sendJson(res, 403, { errcode: 40300, errmsg: "loopback only" });
            }
            if (req.method !== "POST") {
              return sendJson(res, 405, { errcode: 40500, errmsg: "method not allowed" });
            }
            const url = new URL(req.url || "", "http://127.0.0.1");
            const body = await readBody(req, warn);
            const result = await handleRequest({ query: Object.fromEntries(url.searchParams), body });
            if (result.error) {
              return sendJson(res, 400, { errcode: 40000, errmsg: result.error.message });
            }
            return sendJson(res, 200, { errcode: 0, ...result });
          } catch (err) {
            warn(`${LOG_PREFIX} request error`, { error: err?.message || err });
            return sendJson(res, 500, { errcode: 50000, errmsg: "internal error" });
          }
        },
      );
    } catch (err) {
      warn(`${LOG_PREFIX} route mount failed`, { error: err?.message || err });
      return () => {};
    }
    return () => {
      try {
        route?.close?.();
      } catch { /* noop */ }
    };
  }

  function status() {
    return { path: INJECT_PATH };
  }

  return { register, ensureKey, getKey, handleRequest, status };
}
