/**
 * Quantum Messenger — SDK bridge.
 *
 * Owns the single SDK lifecycle: bind (QR), verify, initPlugin instance,
 * connect/disconnect, outbound send, and inbound delivery into DSH sessions.
 *
 * Secrets (appSecret) are read from the Credentials service at call time and are
 * never logged, never persisted to config, and never placed in conversation text.
 */
import { mkdirSync, existsSync } from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import {
  loadSdk,
  setEnvironment,
  setLoggerFactory,
  SDK_INDEX_PATH,
  SDK_QUANTUM_DIR,
  sanitize,
} from "./sdk.js";
import { AGENT_TYPE, DEFAULT_AGENT_NAME, MAX_TEXT_LENGTH } from "./config.js";
import * as store from "./store.js";

const LOG_PREFIX = "[quantum-messenger]";

export class QuantumBridge extends EventEmitter {
  /**
   * @param {object} ctx DSH Cordis context
   * @param {object} cfg normalized effective config (env, encryptionMode, autoConnect)
   * Inbound text is delivered over the `inbound` event:
   *   { conversationId, text, message }.
   */
  constructor(ctx, cfg) {
    super();
    this.ctx = ctx;
    this.cfg = cfg;
    this.log = ctx.logger?.child?.({}) ?? ctx.logger ?? console;
    this.sdk = null; // loaded SDK namespace
    this.instance = null; // from initPlugin
    this.tokenRefresher = null;
    this._closing = false;
  }

  logInfo(msg, meta) {
    try { this.log.info(msg, meta); } catch { /* noop */ }
  }
  logWarn(msg, meta) {
    try { this.log.warn(msg, meta); } catch { /* noop */ }
  }
  logError(msg, meta) {
    try { this.log.error(msg, meta); } catch { /* noop */ }
  }

  /** Guard: a bind/verify/connect requires writable SDK state dir. */
  ensureSdkDirs() {
    const qdir = SDK_QUANTUM_DIR;
    if (!existsSync(qdir)) mkdirSync(qdir, { recursive: true });
    // Quantum SDK keeps runtime data under its own dir; ensure it exists.
    const dataDir = path.join(qdir);
    if (!existsSync(path.join(dataDir, "log"))) {
      try { mkdirSync(path.join(dataDir, "log"), { recursive: true }); } catch { /* best effort */ }
    }
  }

  /** Ensure SDK is loaded, env set, logger bridged. Call before any SDK call. */
  prepare() {
    if (!this.sdk) {
      this.ensureSdkDirs();
      this.sdk = loadSdk();
      // Bridge the SDK logger into DSH BEFORE any SDK call that could log.
      setLoggerFactory(this.ctx.logger);
      setEnvironment(this.cfg.env);
    }
    return this.sdk;
  }

  // ---------------------------------------------------------------- binding

  /**
   * Start a QR quick-binding flow. Returns the synchronous QR payload
   * { qrCodeId, qrData, expiresAt }. The `onResult` callback receives terminal
   * outcomes asynchronously: { status:'confirmed', account } |
   * { status:'error'|'expired'|'failed', message }. Confirmed accounts are saved
   * automatically before the callback fires.
   */
  async bindWithQr(onResult) {
    const sdk = this.prepare();
    const result = await sdk.generateQrCode({
      agentType: AGENT_TYPE,
      onResult: async (res) => {
        try {
          if (res.status === "confirmed") {
            const account = {
              appId: res.appId,
              appSecret: res.appSecret,
              quantumAccount: res.quantumAccount,
              agentId: res.agentId,
              agentName: res.agentName,
              imUserId: res.imUserId,
            };
            await this.saveAccount(account);
            onResult?.({ status: "confirmed", account });
          } else {
            onResult?.({ status: res.status, message: res.message });
          }
        } catch (err) {
          this.logError(`${LOG_PREFIX} qr bind callback failed`, { error: err.message });
          onResult?.({ status: "error", message: err.message });
        }
      },
    });
    if (result && result.code !== 0 && result.code !== 200) {
      throw new Error(result.message || `QR request failed (code ${result.code})`);
    }
    const data = result?.data || {};
    return { qrCodeId: data.qrCodeId, qrData: data.qrData, expiresAt: data.expiresAt };
  }

  cancelQr(qrCodeId) {
    try {
      if (qrCodeId != null) this.prepare().cancelQrCode(qrCodeId);
    } catch (err) {
      this.logWarn(`${LOG_PREFIX} cancel qr failed`, { error: err.message });
    }
  }

  async saveAccount(account) {
    const credentials = this.ctx.get("credentials");
    if (!credentials) throw new Error("credentials service unavailable");

    // Use the DSH Credentials record for the full payload incl. appSecret.
    const payload = {
      agentType: AGENT_TYPE,
      appId: account.appId,
      appSecret: account.appSecret,
      quantumAccount: account.quantumAccount,
      agentId: account.agentId,
      agentName: account.agentName || DEFAULT_AGENT_NAME,
      imUserId: account.imUserId,
      env: this.cfg.env,
      encryptionMode: this.cfg.encryptionMode,
      boundAt: new Date().toISOString(),
    };
    await store.writeCredentialRecord(credentials, () => payload);

    // Non-secret projection for reading without exposing the secret.
    store.setAccount({
      appId: account.appId,
      quantumAccount: account.quantumAccount,
      agentId: account.agentId,
      agentName: account.agentName || DEFAULT_AGENT_NAME,
      imUserId: account.imUserId,
      env: this.cfg.env,
      encryptionMode: this.cfg.encryptionMode,
    });
    this.logInfo(`${LOG_PREFIX} account saved`, {
      agentType: AGENT_TYPE,
      agentName: payload.agentName,
      appId: sanitize(account.appId),
    });
  }

  async readBoundAccount() {
    const credentials = this.ctx.get("credentials");
    if (!credentials) return undefined;
    const payload = await store.readCredentialRecord(credentials);
    if (!payload?.appId || !payload?.appSecret) return undefined;
    return payload;
  }

  async isBound() {
    return (await this.readBoundAccount()) !== undefined;
  }

  /** Validate credentials with the platform (appId/appSecret or full account). */
  async verifyCredentials(account) {
    const sdk = this.prepare();
    const appId = account.appId;
    const appSecret = account.appSecret;
    const result = await sdk.verifyCredentials({ agentType: AGENT_TYPE, appId, appSecret });
    return {
      valid: Boolean(result?.data?.agentId && result?.data?.imUserId),
      result,
    };
  }

  // ------------------------------------------------------------- connection

  /**
   * Establish the long connection when credentials exist and we are not already
   * connected. Returns true when connected (already or newly), false when no
   * credentials are present, and rethrows connection errors so callers decide.
   */
  async ensureConnected() {
    if (this.instance) return true;
    const account = await this.readBoundAccount();
    if (!account) return false;
    await this.connect(account);
    return true;
  }

  async connect(account) {
    this.prepare();
    const credentials = this.ctx.get("credentials");
    if (!credentials) return false;
    const payload = account ?? (await this.readBoundAccount());
    if (!payload) return false;

    this.logInfo(`${LOG_PREFIX} connecting`, {
      env: this.cfg.env,
      appId: sanitize(payload.appId),
      agentType: payload.agentType || AGENT_TYPE,
    });

    try {
      // Refresh token if present before init.
      const fresh = await this.refreshTokenIfNeeded(payload);
      this.instance = await this.sdk.initPlugin({
        appId: fresh.appId,
        appSecret: fresh.appSecret,
        agentType: fresh.agentType || AGENT_TYPE,
        quantumAccount: fresh.quantumAccount,
        agentId: fresh.agentId,
        agentName: fresh.agentName || DEFAULT_AGENT_NAME,
        imUserId: fresh.imUserId,
        creds: fresh.creds || "",
        encrypt: true,
        encryptionMode: this.cfg.encryptionMode,
        env: this.cfg.env,
      });
      this.instance.onMessage((message) => this.handleInbound(message));
      await this.instance.start();
      this.emit("connected", this.publicStatus());
      this.logInfo(`${LOG_PREFIX} connected`, { agentName: this.instance.config?.agentName });
      return true;
    } catch (err) {
      this.instance = null;
      this.logError(`${LOG_PREFIX} connect failed`, { error: err.message });
      throw err;
    }
  }

  /** Token refresh is handled by the SDK's token manager via the stored creds; this hook
   *  only forwards credential rotation if the SDK ever exposes a rotated value. */
  async refreshTokenIfNeeded(payload) {
    return payload;
  }

  async disconnect() {
    this._closing = true;
    const inst = this.instance;
    this.instance = null;
    if (inst && typeof inst.shutdown === "function") {
      try { await inst.shutdown(); } catch (err) { this.logWarn(`${LOG_PREFIX} shutdown warn`, { error: err.message }); }
    }
    this.emit("disconnected", this.publicStatus());
    this._closing = false;
  }

  async sendText({ conversationId, senderId, text }) {
    if (!this.instance) throw new Error("Quantum Messenger is not connected");
    const degraded = this.cryptoDegraded();
    const message = {
      messageType: "markdown",
      content: JSON.stringify({ content: text }),
      // 加密引擎正常时走量子加密；降级（明文模式，KMS 不可用）时发送真明文，
      // 避免把明文包成“伪加密”extra_content 导致收端提示“解密失败”。
      encrypt: !degraded,
    };
    if (conversationId) message.conversationId = conversationId;
    if (senderId) message.senderId = senderId;
    const target = conversationId || senderId;
    this.logInfo(`${LOG_PREFIX} sending`, {
      target: sanitize(target || ""),
      messageType: "markdown",
      contentLen: text?.length ?? 0,
      degraded,
    });
    let result;
    try {
      result = await this.instance.sendMessage(message);
    } catch (err) {
      store.journal("sent.log", "send-failed", {
        conversationId: String(conversationId ?? "").slice(0, 64),
        senderId: String(senderId ?? "").slice(0, 64),
        degraded,
        error: String(err?.message ?? err),
      });
      throw err;
    }
    const ok = result !== false;
    // Received/sent record: every reply shipped to 量子密信 lands on disk so the
    // dedicated conversation plus these journals are the authoritative 回复记录.
    store.journal("sent.log", "sent", {
      conversationId: String(conversationId ?? "").slice(0, 64),
      senderId: String(senderId ?? "").slice(0, 64),
      len: text?.length ?? 0,
      degraded,
      ok,
    });
    return { ok, result, degraded };
  }

  // ------------------------------------------------------------- inbound

  async handleInbound(message) {
    try {
      const conversationId = message.conversationId;
      // Inbound content is a JSON string for text/media; text lives under `.content`.
      let text = message.content;
      if (typeof text === "string") {
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed.content === "string") text = parsed.content;
          else if (parsed && typeof parsed.text === "string") text = parsed.text;
        } catch { /* keep raw string */ }
      } else if (message.content?.text) {
        text = message.content.text;
      }
      if (!conversationId || text == null) return;
      this.logInfo(`${LOG_PREFIX} inbound`, {
        conversationId: sanitize(conversationId),
        messageType: message.messageType,
        encrypted: Boolean(message.isEncrypted),
        contentLen: text.length,
      });
      if (this.cfg.encryptionMode === "quantum_only" && message.isEncrypted !== true) {
        this.logWarn(`${LOG_PREFIX} dropped plaintext inbound in quantum_only mode`, {
          conversationId: sanitize(conversationId),
        });
        return;
      }
      // Emit so the session router (messages.js) can prompt the bound Session.
      // Annotate the SDK message so the router can tell 群聊 (callback:group)
      // apart from 私聊 (callback:direct): group messages reuse the per-group
      // conversation window (source "sdk-group"), private keep the dedicated one.
      const chatType =
        message.eventType === "callback:group" || message.chatType === "group" ? "group" : "direct";
      const annotated = Object.assign({}, message, {
        source: chatType === "group" ? "sdk-group" : "sdk",
        chatType,
        groupName: message.groupName || message.name || "",
      });
      this.emit("inbound", { conversationId, text, message: annotated });
    } catch (err) {
      this.logError(`${LOG_PREFIX} inbound failed`, { error: err.message });
    }
  }

  /** True when the quantum crypto engine could not initialize (KMS unreachable)
   *  and the vendor SDK degraded to plaintext passthrough. */
  cryptoDegraded() {
    const engine = this.instance?.cryptoEngine;
    if (!engine || typeof engine.isPassthrough !== "function") return false;
    try {
      return engine.isPassthrough() === true;
    } catch {
      return false;
    }
  }

  /** Minimal status object for tools (appSecret stripped). */
  publicStatus() {
    const account = store.getAccount();
    const cryptoReady = Boolean(this.instance) && !this.cryptoDegraded();
    const status = {
      bound: Boolean(account),
      connected: Boolean(this.instance),
      env: this.cfg.env,
      encryptionMode: this.cfg.encryptionMode,
      agentType: AGENT_TYPE,
      cryptoReady,
      account: account
        ? {
            appId: account.appId,
            quantumAccount: account.quantumAccount,
            agentId: account.agentId,
            agentName: account.agentName,
            imUserId: account.imUserId,
          }
        : null,
    };
    if (!cryptoReady && this.instance) {
      status.notice =
        "量子加密服务不可用（KMS 连接失败），当前为明文降级模式：发出的消息按明文发送，收到的加密消息会被拒绝处理。";
    }
    return status;
  }
}
