/**
 * Quantum Messenger — Client ⇄ Host RPC channel.
 *
 * Wires the Web GUI (settings.section page) to the Host QuantumBridge over the
 * generic Connection RPC channel, mirroring the dsh-mnemon pattern:
 *
 *   Host:   ctx.get("connection").rpc.handle(CHANNEL, handler)
 *   Client: ctx.connection.rpc.call(CHANNEL, endpoint, payload)
 *
 * The handler returns the ConnectionRpcHandlerResult envelope
 *   { ok: true, value } | { ok: false, error: { code, message, details } }.
 *
 * This module only extends DSH with a GUI entry point; it never removes or
 * shadows the Agent tools (lib/tools.js). Both share the same bridge instance.
 */
import * as store from "./store.js";
import { textToQrSvg } from "./qr.mjs";

export const RPC_CHANNEL = "/liangzimixin";

const ok = (value) => ({ ok: true, value });
const failure = (code, message, details = {}) => ({
  ok: false,
  error: { code, message, details },
});

/** Sanitize an id for logging (keep head/tail, mask the middle). */
function mask(id) {
  if (typeof id !== "string") return String(id ?? "");
  if (id.length <= 8) return "****";
  return `${id.slice(0, 3)}****${id.slice(-3)}`;
}

/**
 * Register the RPC channel. Returns the dispose function for the Host effect.
 *
 * @param {object} connection host ctx.get("connection")
 * @param {object} bridge QuantumBridge instance
 * @param {object} ctx host Cordis context (for credentials + logger)
 * @param {object} [webhook] optional webhook channel ({ status, set, regenerateKey, sendText })
 * @param {object} [inject] optional local inject bridge ({ getKey, ensureKey, handleRequest, status })
 * @param {object} [screenwatch] optional PC-client screen watcher ({ start, stop, status, capture })
 */
export function registerRpc(connection, bridge, ctx, webhook, inject, screenwatch) {
  const log = (msg, meta) => { try { ctx.logger?.info(msg, meta); } catch { /* noop */ } };
  const warn = (msg, meta) => { try { ctx.logger?.warn(msg, meta); } catch { /* noop */ } };

  const handler = async (endpoint, payload = {}, signal) => {
    try {
      switch (endpoint) {
        case "status": {
          return ok(bridge.publicStatus());
        }

        case "bind.qr.start": {
          // SDK polls in the background and calls onResult when the phone
          // confirms; the client polls `status` until bound flips to true.
          const qr = await bridge.bindWithQr((res) => {
            log("[quantum-messenger] qr bind outcomed", {
              status: res.status,
              appId: res.account ? mask(res.account.appId) : undefined,
            });
          });
          let qrSvg;
          try {
            qrSvg = qr?.qrData ? textToQrSvg(String(qr.qrData)) : undefined;
          } catch (err) {
            warn("[quantum-messenger] qr svg render deferred", { error: err.message });
          }
          return ok({ ...qr, qrSvg });
        }

        case "bind.qr.cancel": {
          bridge.cancelQr(payload?.qrCodeId);
          return ok({ cancelled: true });
        }

        case "bind.manual": {
          const appId = payload?.appId;
          const appSecret = payload?.appSecret;
          if (typeof appId !== "string" || !appId.trim()) {
            return failure("bad-request", "appId 是必填项");
          }
          if (typeof appSecret !== "string" || !appSecret.trim()) {
            return failure("bad-request", "appSecret 是必填项");
          }
          const verification = await bridge.verifyCredentials({
            appId: appId.trim(),
            appSecret: appSecret.trim(),
          });
          if (!verification.valid) {
            return failure(
              "verify-failed",
              "凭据验证失败，请检查 appId 与 appSecret 是否正确",
              { data: verification.result?.data }
            );
          }
          const data = verification.result?.data || {};
          await bridge.saveAccount({
            appId: appId.trim(),
            appSecret: appSecret.trim(),
            quantumAccount: data.quantumAccount,
            agentId: data.agentId,
            agentName: data.agentName,
            imUserId: data.imUserId,
          });
          let connected = false;
          try {
            connected = await bridge.ensureConnected();
          } catch (err) {
            warn("[quantum-messenger] manual bind connect deferred", { error: err.message });
          }
          return ok({
            account: bridge.publicStatus().account,
            connected,
            status: bridge.publicStatus(),
          });
        }

        case "unbind": {
          await bridge.disconnect();
          const credentials = ctx.get("credentials");
          if (credentials) {
            await store.deleteCredentialRecord(credentials).catch((err) => {
              warn("[quantum-messenger] unbind credential delete", { error: err.message });
            });
          }
          store.clearAccount();
          return ok({ unbound: true, status: bridge.publicStatus() });
        }

        case "connect": {
          const connected = await bridge.ensureConnected();
          return ok({ connected, status: bridge.publicStatus() });
        }

        case "disconnect": {
          await bridge.disconnect();
          return ok({ connected: false, status: bridge.publicStatus() });
        }

        case "send": {
          const text = payload?.text;
          if (typeof text !== "string" || !text.trim()) {
            return failure("bad-request", "发送内容不能为空");
          }
          const conversationId = payload?.conversationId;
          const senderId = payload?.senderId;
          if (!conversationId && !senderId) {
            return failure("bad-request", "需要提供 conversationId 或 senderId");
          }
          const result = await bridge.sendText({
            conversationId,
            senderId,
            text,
          });
          return ok({ sent: result.ok === true, result: result.result });
        }

        // ---------------- isomorphic webhook (group-bot) ----------------

        case "webhook.status": {
          if (!webhook) return failure("unavailable", "webhook 通道不可用");
          return ok(await webhook.status());
        }

        case "webhook.set": {
          if (!webhook) return failure("unavailable", "webhook 通道不可用");
          const result = await webhook.set(payload || {});
          if (result.ok) return ok({ applied: result.applied, status: result.status });
          return failure("bad-request", result.message, { code: result.code });
        }

        case "webhook.regenerate": {
          if (!webhook) return failure("unavailable", "webhook 通道不可用");
          return ok({ status: await webhook.regenerateKey() });
        }

        case "webhook.send": {
          if (!webhook) return failure("unavailable", "webhook 通道不可用");
          const text = payload?.text;
          if (typeof text !== "string" || !text.trim()) {
            return failure("bad-request", "发送内容不能为空");
          }
          const result = await webhook.sendText({
            text,
            msgtype: payload?.msgtype,
            conversationId: typeof payload?.conversationId === "string" ? payload.conversationId : undefined,
          });
          if (result.ok) return ok({ sent: true, httpStatus: result.httpStatus, errcode: result.errcode });
          return failure("send-failed", result.message, { code: result.code, httpStatus: result.httpStatus, errcode: result.errcode });
        }

        case "webhook.groups": {
          if (!webhook) return failure("unavailable", "webhook 通道不可用");
          try {
            const groups = store.listGroups();
            return ok({ groups, count: groups.length });
          } catch (err) {
            return failure("internal", String(err?.message || err));
          }
        }

        case "webhook.groupHistory": {
          if (!webhook) return failure("unavailable", "webhook 通道不可用");
          const groupKey = payload?.groupKey;
          if (typeof groupKey !== "string" || !groupKey) {
            return failure("bad-request", "缺少 groupKey");
          }
          const limit = Math.min(Math.max(Number(payload?.limit) || 20, 1), 100);
          const messages = store.getGroupHistory(groupKey, limit);
          const group = store.getGroupSession(groupKey);
          return ok({ groupKey, sessionId: group?.sessionId || null, title: group?.title || null, messages, count: messages.length });
        }

        case "webhook.groupSearch": {
          try {
            const results = store.searchGroupMessages({
              query: payload?.query,
              groupKey: payload?.groupKey,
              senderId: payload?.senderId,
              from: payload?.from,
              to: payload?.to,
              mentioned: payload?.mentioned,
              limit: payload?.limit,
            });
            return ok({ count: results.length, results });
          } catch (err) {
            return failure("internal", String(err?.message || err));
          }
        }

        case "webhook.backup.create": {
          try {
            const result = await store.createBackup();
            return ok(result);
          } catch (err) {
            return failure("internal", String(err?.message || err));
          }
        }

        case "webhook.backup.list": {
          try {
            const backups = store.listBackups();
            return ok({ count: backups.length, backups });
          } catch (err) {
            return failure("internal", String(err?.message || err));
          }
        }

        case "webhook.backup.read": {
          try {
            const data = await store.readBackup(payload?.name);
            return ok({ name: payload?.name, createdAt: data.createdAt, groupCount: (data.groups || []).length, messageCount: (data.messages || []).length, messages: (data.messages || []).slice(0, 200) });
          } catch (err) {
            return failure("bad-request", String(err?.message || err));
          }
        }

        case "webhook.backup.restore": {
          try {
            const result = await store.restoreBackup(payload?.name);
            return ok({ name: payload?.name, ...result });
          } catch (err) {
            return failure("bad-request", String(err?.message || err));
          }
        }

        case "webhook.backup.delete": {
          try {
            const name = store.deleteBackup(payload?.name);
            return ok({ name, message: `已删除备份 ${name}` });
          } catch (err) {
            return failure("bad-request", String(err?.message || err));
          }
        }

        // ---------------- local inject (PC 端屏幕监控入站) ----------------

        case "inject.status": {
          try {
            const key = typeof inject?.getKey === "function" ? await inject.getKey() : "";
            return ok({ key, path: inject?.status?.()?.path || "/liangzimixin/internal/inject" });
          } catch (err) {
            return failure("internal", String(err?.message || err));
          }
        }

        case "inject.ensureKey": {
          try {
            const key = await inject.ensureKey();
            return ok({ key });
          } catch (err) {
            return failure("internal", String(err?.message || err));
          }
        }

        case "screenwatch.status": {
          if (!screenwatch) return failure("unavailable", "screenwatch 不可用");
          return ok(screenwatch.status(payload || {}));
        }

        case "screenwatch.start": {
          if (!screenwatch) return failure("unavailable", "screenwatch 不可用");
          return ok(screenwatch.start(payload || {}));
        }

        case "screenwatch.stop": {
          if (!screenwatch) return failure("unavailable", "screenwatch 不可用");
          return ok(screenwatch.stop());
        }

        case "screenwatch.capture": {
          if (!screenwatch) return failure("unavailable", "screenwatch 不可用");
          const cap = await screenwatch.capture(payload || {});
          return ok({ captured: cap.text.length, ...cap });
        }

        case "screenwatch.setAuto": {
          if (!screenwatch) return failure("unavailable", "screenwatch 不可用");
          if (typeof payload?.enabled !== "boolean") {
            return failure("bad-request", "enabled 必须是布尔值");
          }
          store.setScreenwatchAuto(payload.enabled);
          return ok({ enabled: payload.enabled });
        }

        case "screenwatch.setRecordNonMention": {
          if (!screenwatch) return failure("unavailable", "screenwatch 不可用");
          if (typeof payload?.enabled !== "boolean") {
            return failure("bad-request", "enabled 必须是布尔值");
          }
          const applied = screenwatch.setRecordNonMention(payload.enabled);
          return ok({ enabled: applied });
        }

        case "webhook.groupDelete": {
          const groupKey = payload?.groupKey;
          if (typeof groupKey !== "string" || !groupKey.trim()) {
            return failure("bad-request", "缺少 groupKey");
          }
          try {
            store.deleteGroup(groupKey.trim());
            return ok({ groupKey: groupKey.trim(), deleted: true });
          } catch (err) {
            return failure("internal", String(err?.message || err));
          }
        }

        default: {
          return failure("unknown-endpoint", `未知端点: ${endpoint}`);
        }
      }
    } catch (err) {
      warn("[quantum-messenger] rpc error", { endpoint, error: err.message });
      return failure("internal", err.message || "内部错误");
    }
  };

  return connection.rpc.handle(RPC_CHANNEL, handler);
}
