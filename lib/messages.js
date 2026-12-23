/**
 * Quantum Messenger — session routing: 智能助理窗口 + 每群独立对话窗口.
 *
 * 双窗口模型：
 *  - 智能助理窗口「量子密信·对接会话」（每个账号一个）：承接 SDK/IPM 私聊入站，
 *    每条消息都渲染为用户回合并触发模型（保持原行为）。
 *  - 群对话窗口「聊天群·X」（每个群一个）：承接同构 Webhook 群聊入站，
 *    首次接触自动创建该群独立 DSH 会话（sessionController.create + rename），
 *    群会话映射与群消息历史持久化到 state.json。
 *       * 未 @机器人名 的消息：只静默记录到该群历史（groupHistory），不触发模型、不回复；
 *       * 已 @机器人名 的消息：带群上下文（最近若干条静默历史）灌入该群会话处理，
 *         由模型经 quantum_messenger_webhook_send（同构协议、带本群 conversationId）回复。
 *
 * Every attempt and result is appended to ~/.dsh/quantum-messenger/inbound.log
 * (one JSON line per event) so delivery is provable from disk when the in-memory
 * host logger has no persistent file.
 */
import * as store from "./store.js";
import { hasMention } from "./mentions.js";

const LOG_PREFIX = "[quantum-messenger]";

/** Fixed title for the dedicated 量子密信 conversation session. */
export const DEDICATED_TITLE = "量子密信·对接会话";

/** Group conversation title prefix (per group, webhook). */
export const GROUP_TITLE_PREFIX = "聊天群·";

/** Recent silent history injected into the prompt when the bot is @'d. */
const GROUP_CONTEXT_WINDOW = 10;

/** Webhook 群聊精确去重窗口：同群+同发送者+同文本 重复即平台重试。 */
const WEBHOOK_DEDUPE_MS = 800;

/** 本地注入(屏幕监控)精确去重窗口：屏幕轮询可能重复扫到同一条，静默吞掉。 */
const LOCAL_INJECT_DEDUPE_MS = 5000;

/** Lower bound that also serves as a sane "one per 20s" guard for unknown remotes. */
const INBOUND_RATE_LIMIT_MS = 300;

export function createSessionRouter({ bridge, ctx, getBotName }) {
  const sessionController = () => ctx.get("sessionController");
  const logger = ctx.logger;
  /** Resolver for the current 机器人名 (webhook runtime settings override → config → account.agentName → default). */
  const resolveBotName = typeof getBotName === "function" ? getBotName : () => "";
  /** Per-conversation last-inbound timestamp, so bursts in one chat never
   *  suppress messages from another chat (SDK/IPM path only). */
  const lastByConversation = new Map();
  /** Webhook 群聊精确去重：groupKey|senderId|text → ts（吞平台重试，不漏真心消息）。 */
  const webhookDedupe = new Map();

  function log(msg, meta) {
    try { logger?.info(msg, meta); } catch { /* noop */ }
  }
  function warn(msg, meta) {
    try { logger?.warn(msg, meta); } catch { /* noop */ }
  }

  function scOrNull() {
    const sc = sessionController();
    if (!sc) {
      warn(`${LOG_PREFIX} sessionController unavailable; dropping inbound`);
      store.journal("inbound.log", "no-session-controller", {});
      return null;
    }
    return sc;
  }

  /**
   * Create (once) and return the dedicated 量子密信 conversation session.
   * Persisted in store.js so it survives reloads; idempotent.
   * @returns {Promise<{sessionId:string,title:string}>}
   */
  async function ensureDedicatedSession() {
    const existing = store.getDedicated();
    if (existing?.sessionId) {
      return { sessionId: existing.sessionId, title: existing.title || DEDICATED_TITLE };
    }
    const sc = sessionController();
    if (!sc) throw new Error("sessionController unavailable");
    const created = await sc.create({});
    const sessionId = created.sessionId;
    let title = DEDICATED_TITLE;
    try {
      const renamed = await sc.rename({ sessionId, title });
      title = renamed?.title || title;
    } catch (err) {
      warn(`${LOG_PREFIX} dedicated rename failed`, { sessionId, error: err.message });
      store.journal("inbound.log", "dedicated-rename-failed", { sessionId, error: err.message });
    }
    store.setDedicated({ sessionId, title });
    store.journal("inbound.log", "dedicated-created", {
      sessionId,
      title,
      preset: created.agentPreset || null,
    });
    log(`${LOG_PREFIX} dedicated conversation ready`, { sessionId, title });
    return { sessionId, title };
  }

  /**
   * Create (once) and return this 聊天群's own DSH conversation window.
   * Persisted in store.js (groupSessions) so it survives reloads and stays the
   * same across restarts; idempotent. Title「聊天群·<群名|群ID>」.
   * @returns {Promise<{sessionId:string,title:string}>}
   */
  async function ensureGroupSession(groupKey, { name, conversationId } = {}) {
    const key = String(groupKey || "webhook");
    const existing = store.getGroupSession(key);
    if (existing?.sessionId) {
      // Refresh last touch + name when it arrives later in a payload.
      if (name || existing.name !== store.getGroupSession(key).name) {
        store.setGroupSession({ groupKey: key, sessionId: existing.sessionId, title: existing.title, name: name ?? existing.name, conversationId: conversationId ?? existing.conversationId });
      }
      return { sessionId: existing.sessionId, title: existing.title || `${GROUP_TITLE_PREFIX}${name || key}` };
    }
    const sc = sessionController();
    if (!sc) throw new Error("sessionController unavailable");
    const base = (name || key).toString().slice(0, 40);
    const title = `${GROUP_TITLE_PREFIX}${base}`;
    const created = await sc.create({});
    const sessionId = created.sessionId;
    let finalTitle = title;
    try {
      const renamed = await sc.rename({ sessionId, title });
      finalTitle = renamed?.title || title;
    } catch (err) {
      warn(`${LOG_PREFIX} group rename failed`, { groupKey: key, sessionId, error: err.message });
      store.journal("inbound.log", "group-rename-failed", { groupKey: key, sessionId, error: err.message });
    }
    store.setGroupSession({ groupKey: key, sessionId, title: finalTitle, name: name ?? "", conversationId: conversationId ?? key });
    store.journal("inbound.log", "group-created", {
      groupKey: key,
      sessionId,
      title: finalTitle,
      preset: created.agentPreset || null,
    });
    log(`${LOG_PREFIX} group conversation ready`, { groupKey: key, sessionId, title: finalTitle });
    return { sessionId, title: finalTitle };
  }

  /**
   * Handle one webhook 群聊 inbound: ensure this group's own conversation,
   * durably record the message, then — only when the message @'s the bot —
   * prompt that group session with recent group context so the model replies
   * (via quantum_messenger_webhook_send). Non-@ messages are silent: recorded,
   * never prompted, never replied to.
   * @returns {Promise<{silent:boolean, sessionId:string|null}>}
   */
  async function converseGroup({ conversationId, text, message, replyVia = "webhook" }) {
    const sc = scOrNull();
    if (!sc) return { silent: true, sessionId: null };
    const groupKey = String(conversationId ?? "webhook").slice(0, 128);
    const groupName = String(message?.name || message?.groupName || "").trim().slice(0, 60) || null;
    const senderId = String(message?.senderId || "群成员").slice(0, 128);
    const botName = resolveBotName() || "";
    const mention = hasMention({ text: String(text ?? ""), name: botName, flags: message?.mentionFlags || {} });

    // 1. This group's own conversation window (auto-provision on first contact).
    let session;
    try {
      session = await ensureGroupSession(groupKey, { name: groupName, conversationId });
    } catch (err) {
      warn(`${LOG_PREFIX} group session failed`, { groupKey, error: err.message });
      store.journal("inbound.log", "group-session-failed", { groupKey, error: String(err?.message || err) });
      return { silent: true, sessionId: null };
    }

    // 2. Durable record — every inbound (silent or @) is saved to this group's history.
    store.appendGroupMessage(groupKey, {
      senderId,
      messageType: message?.messageType || "text",
      mention,
      text: String(text ?? ""),
    });

    if (!mention) {
      // 3a. Silent record only — no model run, no reply. The message stays in
      // groupHistory and will surface as context on a later @ prompt.
      store.journal("inbound.log", "group-silent", {
        conversationId: groupKey,
        sessionId: session.sessionId,
        senderId,
        len: String(text ?? "").length,
        botName,
      });
      log(`${LOG_PREFIX} group silent-recorded`, { conversationId: groupKey, sessionId: session.sessionId });
      return { silent: true, sessionId: session.sessionId };
    }

    // 3b. The bot is @'d: prompt THIS group's session with recent history.
    store.journal("inbound.log", "group-prompted", {
      conversationId: groupKey,
      sessionId: session.sessionId,
      senderId,
      len: String(text ?? "").length,
      botName,
    });
    const recent = store.getGroupHistory(groupKey, GROUP_CONTEXT_WINDOW);
    const contextBlock = recent.length
      ? "群内最近消息（未@你的消息只记录不回复，下面标注了是否@了你）:\n" +
        recent
          .map((m) => `${m.t.slice(11, 16)} [${m.senderId || "?"}]${m.mention ? "(@了你)" : ""}: ${m.text}`)
          .join("\n")
      : "（该群暂无历史消息）";
    try {
      const requestId = `qmx-group-${session.sessionId}-${Date.now()}`;
      const replyHint =
        replyVia === "sdk"
          ? `如需回复请调用 quantum_messenger_send({ text: "你的回复", conversationId: "${groupKey}" })（SDK 长连接回复将推送到本群）`
          : `如需回复请调用 quantum_messenger_webhook_send({ text: "你的回复", conversationId: "${groupKey}" })` +
            `（同构 webhook 协议，回复将推送到本群；不要在 conversationId 里拼路径或多余字符）`;
      const promptText =
        `【群聊】${session.title}\n群 ID: ${groupKey}\n\n${contextBlock}\n\n` +
        `当前消息（@了机器人）：${senderId}: ${text}\n\n` +
        `（来源：量子密信${replyVia === "sdk" ? "群聊消息(SDK长连接)" : "Webhook 群聊消息"}；${replyHint}）`;
      const accepted = await sc.prompt(
        {
          requestId,
          sessionId: session.sessionId,
          mode: "queue",
          content: [{ type: "text", text: promptText }],
        },
        new AbortController().signal,
      );
      store.journal("inbound.log", "group-prompt-accepted", {
        conversationId: groupKey,
        sessionId: session.sessionId,
        requestId,
        accepted: accepted?.accepted === true,
      });
      log(`${LOG_PREFIX} prompted group session`, { conversationId: groupKey, sessionId: session.sessionId, requestId });
      return { silent: false, sessionId: session.sessionId };
    } catch (err) {
      warn(`${LOG_PREFIX} group prompt failed`, { conversationId: groupKey, sessionId: session.sessionId, error: err.message });
      store.journal("inbound.log", "group-prompt-failed", {
        conversationId: groupKey,
        sessionId: session.sessionId,
        error: String(err?.message || err),
      });
      return { silent: false, sessionId: session.sessionId };
    }
  }

  /**
   * Handle one inbound from 量子密信. Webhook 群聊 messages are routed to a
   * per-group conversation (silent record unless @'d); SDK/IPM private messages
   * keep the dedicated 智能助理 conversation.
   * @returns {Promise<string | {silent:boolean, sessionId:string|null} | undefined>}
   */
  async function converse({ conversationId, text, message }) {
    const isEncrypted = Boolean(message?.isEncrypted);
    store.journal("inbound.log", "inbound-arrived", {
      conversationId: String(conversationId ?? "").slice(0, 64),
      isEncrypted,
      len: String(text ?? "").length,
    });
    const sc = scOrNull();
    if (!sc) return;

    // Webhook 群聊 / SDK 长连接群聊(callback:group) / 本地注入(local-inject,
    // 屏幕监控捕获的 PC 端群消息) → 每群独立对话窗口（静默记录 / @触发）。
    // 群聊是高频场景：不做按群的限流（会误吞不同成员/不同时刻的合法消息），只对
    // 「同群 + 同发送者 + 同文本」在短时间内重复的（平台重试 / 屏幕重复扫描）做精确去重。
    const groupSources = ["webhook", "sdk-group", "local-inject"];
    if (groupSources.includes(message?.source)) {
      const dedupeKey = `${String(conversationId ?? "")}|${String(message?.senderId ?? "")}|${String(text ?? "")}`;
      const now = Date.now();
      const dLast = webhookDedupe.get(dedupeKey) ?? 0;
      const dedupeMs = message?.source === "local-inject" ? LOCAL_INJECT_DEDUPE_MS : WEBHOOK_DEDUPE_MS;
      if (dLast !== 0 && now - dLast < dedupeMs) {
        log(`${LOG_PREFIX} ${message?.source} duplicate dropped`, { conversationId });
        return { silent: true, sessionId: null };
      }
      webhookDedupe.set(dedupeKey, now);
      if (webhookDedupe.size > 512) {
        for (const [k, ts] of webhookDedupe) {
          if (Date.now() - ts > 10_000) webhookDedupe.delete(k);
        }
      }
      return await converseGroup({
        conversationId,
        text,
        message,
        // 本地注入（PC 端屏幕监控捕获）回复走同构 webhook 出站；同构协议只需配置 pushUrl。
        replyVia: message?.source === "sdk-group" ? "sdk" : "webhook",
      });
    }

    // SDK/IPM 私聊：按会话限流，避免对端突发时逐条 echo。
    const now = Date.now();
    const lastAt = lastByConversation.get(conversationId) ?? 0;
    if (lastAt !== 0 && now - lastAt < INBOUND_RATE_LIMIT_MS) {
      log(`${LOG_PREFIX} inbound rate-limited`, { conversationId });
      return;
    }
    lastByConversation.set(conversationId, now);
    // Keep the map bounded: drop stale stamps beyond 10s.
    if (lastByConversation.size > 256) {
      for (const [conv, ts] of lastByConversation) {
        if (now - ts > 10_000) lastByConversation.delete(conv);
      }
    }

    // 1. Dedicated conversation — one stable session renders ALL messages.
    let dedicated;
    try {
      dedicated = await ensureDedicatedSession();
    } catch (err) {
      warn(`${LOG_PREFIX} dedicated session failed`, { conversationId, error: err.message });
      store.journal("inbound.log", "dedicated-failed", { conversationId, error: err.message });
      return;
    }
    const sessionId = dedicated.sessionId;

    // Keep the conversation<->session map pointing at the dedicated session so
    // conversationSession()/sessionConversation() and outbound auto-target stay
    // consistent (this supersedes the earlier "bind to the live GUI session" fix).
    if (store.conversationSession(conversationId) !== sessionId) {
      store.bindConversation(conversationId, sessionId);
    }

    store.journal("inbound.log", "routed", {
      conversationId: String(conversationId ?? "").slice(0, 64),
      sessionId,
      dedicated: true,
      isEncrypted,
      len: String(text ?? "").length,
    });

    // 2. Render + model run: prompt the dedicated session. The controller resumes
    // the session Agent, then follows up, so the user turn and the assistant reply
    // commit to the session log and render in the GUI conversation.
    try {
      const requestId = `quantum-${sessionId}-${Date.now()}`;
      const sender = message?.senderId || "量子密信用户";
      const viaWebhook = message?.source === "webhook";
      const replyHint = viaWebhook
        ? "如需回复请调用 quantum_messenger_webhook_send（经同构 webhook 协议推送到群聊）"
        : "如需回复请调用 quantum_messenger_send";
      const promptText = isEncrypted
        ? `${text}\n\n（来源：量子密信加密消息，发送者 ${sender}）`
        : `${text}\n\n（来源：${viaWebhook ? "量子密信 Webhook 群聊消息" : "量子密信消息"}，发送者 ${sender}；${replyHint}）`;
      const accepted = await sc.prompt(
        {
          requestId,
          sessionId,
          mode: "queue",
          content: [{ type: "text", text: promptText }],
        },
        // sessionController.prompt(request, signal) calls signal.throwIfAborted()
        // immediately; the Remote layer injects the signal, but a direct host
        // call must supply one (a bare single-argument call crashes with
        // "Cannot read properties of undefined (reading 'throwIfAborted')").
        new AbortController().signal,
      );
      store.journal("inbound.log", "prompt-accepted", {
        conversationId: String(conversationId ?? "").slice(0, 64),
        sessionId,
        requestId,
        accepted: accepted?.accepted === true,
      });
      log(`${LOG_PREFIX} prompted dedicated session`, { conversationId, sessionId, requestId });
      return sessionId;
    } catch (err) {
      // Now visible on disk: rejected prompts (e.g. session/agent-busy) were the
      // silent-drop root cause when targeting the already-running live GUI session.
      warn(`${LOG_PREFIX} prompt failed`, { conversationId, sessionId, error: err.message });
      store.journal("inbound.log", "prompt-failed", {
        conversationId: String(conversationId ?? "").slice(0, 64),
        sessionId,
        error: String(err?.message ?? err),
      });
      return sessionId;
    }
  }

  return { converse, ensureDedicatedSession, ensureGroupSession, listGroups: () => store.listGroups() };
}
