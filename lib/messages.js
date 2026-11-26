/**
 * Quantum Messenger — session routing and dedicated conversation.
 *
 * All 量子密信 inbound text is routed into ONE dedicated DSH conversation per
 * account (created via sessionController.create, renamed「量子密信·对接会话」) and
 * prompted via sessionController.prompt({ mode: "queue" }). The controller first
 * resolves/resumes the session Agent, then follows up, so the inbound renders as
 * a user turn in that conversation and the model runs and produces an assistant
 * reply — both committed to the session log and visible in the GUI conversation.
 * This is the same admission path the GUI itself uses, unlike injecting a
 * "queue" prompt into an already-running live session (which DSH silently drops).
 *
 * Every attempt and result is appended to ~/.dsh/quantum-messenger/inbound.log
 * (one JSON line per event) so delivery is provable from disk when the in-memory
 * host logger has no persistent file.
 */
import * as store from "./store.js";

const LOG_PREFIX = "[quantum-messenger]";

/** Fixed title for the dedicated 量子密信 conversation session. */
export const DEDICATED_TITLE = "量子密信·对接会话";

/** Lower bound that also serves as a sane "one per 20s" guard for unknown remotes. */
const INBOUND_RATE_LIMIT_MS = 300;

export function createSessionRouter({ bridge, ctx }) {
  const sessionController = () => ctx.get("sessionController");
  const logger = ctx.logger;
  /** Per-conversation last-inbound timestamp, so bursts in one chat never
   *  suppress messages from another chat. */
  const lastByConversation = new Map();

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
   * Handle one inbound text from 量子密信: make sure the dedicated conversation
   * exists, render the message there as a user turn, and let the model reply.
   * @returns {Promise<string | undefined>} the dedicated sessionId that received it.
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

    // Rate limit per conversation to avoid echoing bursts from the remote.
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

  return { converse, ensureDedicatedSession };
}
