/**
 * Quantum Messenger — DSH tools.
 *
 * Registers a deliberately small model-facing surface: status, send, bind,
 * and unbind. Tools keep context minimal and outputs bounded; rules live on
 * parameter descriptions. Secrets are never part of tool output.
 */
import * as store from "./store.js";

const LOG_PREFIX = "[quantum-messenger]";

// Local copies of the Harness helper functions (host plugins define these
// inline; they are not exported by a public package for plugins to import).
const text = (value) => [{
  type: "text",
  text: typeof value === "string" ? value : JSON.stringify(value, null, 2),
}];

function definition(value) {
  return value;
}

const JSON_OBJECT_OUTPUT = {
  type: "object",
  additionalProperties: true,
};

/**
 * Register all 量子密信 tools on ctx.
 * @param {object} ctx DSH Cordis context
 * @param {import('./bridge.js').QuantumBridge} bridge
 * @param {{converse: Function}} [router] optional session router (self-test)
 * @param {object} [webhook] optional isomorphic webhook channel
 */
export function registerTools(ctx, bridge, router, webhook) {
  const tools = ctx.get("tools");
  if (!tools) return;
  const log = (msg, meta) => { try { ctx.logger?.info(msg, meta); } catch { /* noop */ } };
  const warn = (msg, meta) => { try { ctx.logger?.warn(msg, meta); } catch { /* noop */ } };

  // ------------------------------------------------------------------ status
  tools.register(definition({
    name: "quantum_messenger_status",
    description: "量子密信插件状态：是否已绑定量子密信智能助理、是否已连接、使用的环境与加密模式，以及已绑定账号的公开信息（不含密钥）。",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    output: {
      schema: JSON_OBJECT_OUTPUT,
      render: (args, value) => text(value),
    },
    execute: async () => {
      const status = bridge.publicStatus();
      const dedicated = store.getDedicated();
      return {
        bound: status.bound,
        connected: status.connected,
        env: status.env,
        encryptionMode: status.encryptionMode,
        agentType: status.agentType,
        cryptoReady: status.cryptoReady,
        account: status.account,
        ...(dedicated?.sessionId
          ? { dedicated: { sessionId: dedicated.sessionId, title: dedicated.title } }
          : {}),
        ...(status.notice ? { notice: status.notice } : {}),
      };
    },
    presentCall: (args) => ({ card: "generic", title: "量子密信 · 状态", kind: "quantum_messenger_status", rawInput: args }),
    presentResult: () => ({ card: "generic", title: "量子密信 · 状态" }),
  }));

  // -------------------------------------------------------------------- bind
  tools.register(definition({
    name: "quantum_messenger_bind",
    description: "绑定量子密信智能助理。不传 appId/appSecret 时进入扫码快速绑定：先返回二维码数据（qrData 供展示），终端用户在量子密信 App 扫码确认后自动写入账号；提供 appId/appSecret 时走手动校验并绑定（quantumAccount 可省略，校验成功后拉取）。",
    parameters: {
      type: "object",
      properties: {
        appId: {
          type: "string",
          description: "智能助理 appId（手动绑定方式）；留空则扫码绑定。",
        },
        appSecret: {
          type: "string",
          description: "智能助理 appSecret（手动绑定方式）；留空则扫码绑定。",
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: JSON_OBJECT_OUTPUT,
      render: (args, value) => text(value),
    },
    execute: async (args) => {
      // Manual credential path.
      if (args.appId && args.appSecret) {
        const verification = await bridge.verifyCredentials({ appId: args.appId, appSecret: args.appSecret });
        if (!verification.valid) {
          return {
            status: "error",
            message: "凭证校验失败：平台未返回有效的 agentId/imUserId，请检查 appId/appSecret。",
            detail: verification.result?.message || "invalid credentials",
          };
        }
        const d = verification.result?.data || {};
        await bridge.saveAccount({
          appId: args.appId,
          appSecret: args.appSecret,
          quantumAccount: d.quantumAccount || "",
          agentId: d.agentId,
          agentName: d.agentName || "",
          imUserId: d.imUserId,
        });
        return {
          status: "bound",
          message: "凭证校验通过，已绑定量子密信智能助理。",
          account: bridge.publicStatus().account,
        };
      }

      // QR quick-bind path: use the returned QR payload; the async onResult
      // confirms and saves credentials when the remote partner scans it.
      const qr = await bridge.bindWithQr((res) => {
        if (res.status === "confirmed") {
          log(`${LOG_PREFIX} qr bind confirmed`, { agentName: res.account?.agentName });
          bridge.emit("bound", res.account);
        } else {
          warn(`${LOG_PREFIX} qr bind ${res.status}`, { message: res.message });
          bridge.emit("bind-failed", res);
        }
      });
      return {
        status: "pending",
        message: "请使用量子密信 App 扫描下方二维码完成绑定。扫描确认后请再次查询量子密信状态以查看绑定结果。",
        qrData: qr.qrData,
        qrCodeId: qr.qrCodeId,
        expiresAt: qr.expiresAt,
      };
    },
    presentCall: (args) => ({
      card: "generic",
      title: args.appId && args.appSecret ? "量子密信 · 手动绑定" : "量子密信 · 扫码绑定",
      kind: "quantum_messenger_bind",
      rawInput: args.appId ? { appId: args.appId } : {},
    }),
    presentResult: () => ({ card: "generic", title: "量子密信 · 绑定" }),
  }));

  // ------------------------------------------------------------------- send
  tools.register(definition({
    name: "quantum_messenger_send",
    description: "向量子密信发送一条文本消息。默认发送到与本会话绑定的量子密信会话；也可显式指定 senderId（对应用户）或 conversationId。仅文本（≤4096 字符），自动使用当前加密模式。",
    parameters: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "要发送的文本内容（≤4096 字符）。",
        },
        conversationId: {
          type: "string",
          description: "目标量子密信会话 ID；通常无需填写（自动使用本会话绑定目标）。",
        },
        senderId: {
          type: "string",
          description: "目标量子密信用户 ID（当无会话时按用户发送）。",
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
    output: {
      schema: JSON_OBJECT_OUTPUT,
      render: (args, value) => text(value),
    },
    execute: async (args, exec) => {
      if (!args.text || !args.text.trim()) {
        throw new Error("text 不能为空");
      }
      if (args.text.length > 4096) {
        throw new Error(`text 过长（${args.text.length} 字符），量子密信单条文本上限 4096 字符`);
      }
      // Resolve the target from the caller's session when explicit ids are absent.
      let conversationId = args.conversationId;
      let senderId = args.senderId;
      if (!conversationId && !senderId) {
        const sessionId = exec?.sessionId ?? exec?.agent?.session?.id;
        // sessionConversation maps sessionId -> conversationId (the reverse of
        // conversationSession); the conversation owns all sends after the
        // dedicated-session rebind.
        if (sessionId) conversationId = store.sessionConversation(sessionId);
        if (!conversationId) conversationId = store.listConversations()[0]?.conversationId;
        if (!conversationId) {
          throw new Error("无法确定发送目标：请提供 conversationId 或 senderId，或先从该会话接收量子密信消息以建立绑定。");
        }
      }
      try {
        const result = await bridge.sendText({ conversationId, senderId, text: args.text });
        log(`${LOG_PREFIX} sent`, {
          target: conversationId || senderId,
          messageType: "markdown",
          ok: result.ok,
        });
        // Build `target` without `undefined` members — DSH tool output validation
        // rejects objects that are not lossless JSON (e.g. an explicit undefined).
        const target = {};
        if (conversationId) target.conversationId = conversationId;
        if (senderId) target.senderId = senderId;
        const resultObject = {
          ok: result.ok === true,
          target,
          message: "消息已发送到量子密信。",
        };
        if (bridge.cryptoDegraded()) {
          resultObject.notice =
            "量子加密服务暂不可用（KMS 连接失败），此条消息已按明文发送。对方发来的加密消息目前也无法解密处理。";
        }
        return resultObject;
      } catch (err) {
        const resultObject = { ok: false, message: `发送失败：${err.message}` };
        if (bridge.cryptoDegraded()) resultObject.notice = "量子加密服务暂不可用（KMS 连接失败），当前为明文降级模式。";
        return resultObject;
      }
    },
    presentCall: (args) => ({
      card: "generic",
      title: "量子密信 · 发送",
      kind: "quantum_messenger_send",
      rawInput: { text: args.text, conversationId: args.conversationId, senderId: args.senderId },
    }),
    presentResult: () => ({ card: "generic", title: "量子密信 · 发送" }),
  }));

  // ------------------------------------------------------------ rebind session
  tools.register(definition({
    name: "quantum_messenger_rebind",
    description: "将量子密信会话的入站投递目标重新绑定到指定的 DSH 会话（默认绑定到调用本工具的会话），使量子密信用户发来的消息能被投递到活跃会话并由 AI 处理。默认 conversationId 为当前绑定的量子密信会话；默认 sessionId 为调用本工具的会话。",
    parameters: {
      type: "object",
      properties: {
        conversationId: {
          type: "string",
          description: "目标量子密信会话 ID；留空表示使用当前绑定会话。",
        },
        sessionId: {
          type: "string",
          description: "入站消息要投递到的 DSH 会话 ID；留空表示调用本工具的会话。",
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: JSON_OBJECT_OUTPUT,
      render: (args, value) => text(value),
    },
    execute: async (args, exec) => {
      const sc = ctx.get("sessionController");
      const conversation = args.conversationId || store.listConversations()[0]?.conversationId;
      if (!conversation) {
        return { ok: false, message: "尚未绑定任何量子密信会话，请先完成绑定。" };
      }
      const callerSession = String(exec?.agent?.id || "");
      const targetSession = args.sessionId || callerSession;
      if (!targetSession) {
        return { ok: false, message: "无法确定目标会话（未显式传入 sessionId，也取不到调用会话 id）。" };
      }
      const previousSessionId = store.conversationSession(conversation);
      let previous = null;
      if (sc && previousSessionId) {
        try {
          const st = await sc.state({ sessionId: previousSessionId });
          previous = {
            sessionId: previousSessionId,
            active: st.active,
            running: st.running,
            queueItems: st.queue?.length ?? 0,
            note: "旧绑定会话为空闲/空白会话时，入站消息无法被处理，这是此前'接收消息还有问题'的原因。",
          };
        } catch {
          previous = { sessionId: previousSessionId, note: "读取旧会话状态失败（不可达或已移除读取权限）。" };
        }
      }
      store.bindConversation(conversation, targetSession);
      log(`${LOG_PREFIX} conversation rebound`, { conversationId: conversation, sessionId: targetSession, fromSession: previousSessionId });
      return {
        ok: true,
        message: `量子密信会话 ${conversation} 的入站消息现投递到 DSH 会话 ${targetSession}。`,
        conversationId: conversation,
        sessionId: targetSession,
        previous: previous || { sessionId: previousSessionId },
      };
    },
    presentCall: (args) => ({ card: "generic", title: "量子密信 · 重绑会话", kind: "quantum_messenger_rebind", rawInput: args }),
    presentResult: () => ({ card: "generic", title: "量子密信 · 重绑会话" }),
  }));

  // ------------------------------------------------------------------ unbind
  tools.register(definition({
    name: "quantum_messenger_unbind",
    description: "断开并解绑量子密信智能助理：关闭连接、清空保存的账号（含密钥）。此操作不可撤销。",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    output: {
      schema: JSON_OBJECT_OUTPUT,
      render: (args, value) => text(value),
    },
    execute: async () => {
      const wasConnected = Boolean(bridge.instance);
      await bridge.disconnect();
      const credentials = ctx.get("credentials");
      if (credentials) {
        await store.deleteCredentialRecord(credentials);
      }
      store.clearAccount();
      return {
        ok: true,
        message: "已断开连接并解绑量子密信智能助理（密钥已清除）。",
        wasConnected,
      };
    },
    presentCall: (args) => ({ card: "generic", title: "量子密信 · 解绑", kind: "quantum_messenger_unbind", rawInput: {} }),
    presentResult: () => ({ card: "generic", title: "量子密信 · 解绑" }),
  }));

  // ------------------------------------------------------------- self-test
  tools.register(definition({
    name: "quantum_messenger_selftest",
    description:
      "量子密信插件自测（人工维护）：模拟一条入站消息，直接走 router.converse() → 专用会话 sessionController.prompt（已带 AbortSignal），用于在无需真实 App 消息的情况下验证「routing→prompt→渲染」链路。会向「量子密信·对接会话」注入一条标注【DSH自测】的合成用户消息并触发模型回合。",
    parameters: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "可选：合成消息正文；缺省使用固定自测文本。",
        },
        conversationId: {
          type: "string",
          description: "可选：目标量子密信会话；缺省为当前绑定会话。",
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: JSON_OBJECT_OUTPUT,
      render: (args, value) => text(value),
    },
    execute: async (args) => {
      if (!router || typeof router.converse !== "function") {
        return { ok: false, message: "自测不可用：会话路由器（router.converse）未注入，请确认插件已完整加载。" };
      }
      const conversationId = args.conversationId || store.listConversations()[0]?.conversationId;
      if (!conversationId) {
        return { ok: false, message: "尚未绑定任何量子密信会话，请先完成绑定。" };
      }
      const body = args.text || "【DSH自测】入站渲染链路验证（合成消息，非真实用户发送）";
      const sessionId = await router.converse({
        conversationId,
        text: body,
        message: { senderId: "selftest", isEncrypted: false },
      });
      return {
        ok: true,
        message:
          "已向专用会话注入自测入站。请在 GUI 打开「量子密信·对接会话」查看该消息与助手回复；磁盘证据见 inbound.log（prompt-accepted）与专用会话 projcache（turns）。",
        conversationId,
        sessionId,
      };
    },
    presentCall: (args) => ({ card: "generic", title: "量子密信 · 自测", kind: "quantum_messenger_selftest", rawInput: args }),
    presentResult: () => ({ card: "generic", title: "量子密信 · 自测" }),
  }));

  // -------------------------------------------------------- received/sent journal
  tools.register(definition({
    name: "quantum_messenger_journal",
    description:
      "查看量子密信的收发记录：返回 inbound.log（已收到）与 sent.log（已发送）中最近 N 条记录。每笔均由插件落盘，含时间、会话、是否加密、长度与成败。",
    parameters: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "每种日志返回的最多条数（1-50），默认 10。",
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: JSON_OBJECT_OUTPUT,
      render: (args, value) => text(value),
    },
    execute: async (args) => {
      const n = Math.min(Math.max(Number(args.limit) || 10, 1), 50);
      return {
        received: store.journalTail("inbound.log", n),
        sent: store.journalTail("sent.log", n),
        webhookReceived: store.journalTail("webhook-in.log", n),
        webhookSent: store.journalTail("webhook-out.log", n),
      };
    },
    presentCall: (args) => ({ card: "generic", title: "量子密信 · 收发记录", kind: "quantum_messenger_journal", rawInput: args }),
    presentResult: () => ({ card: "generic", title: "量子密信 · 收发记录" }),
  }));

  // ---------------------------------------------- isomorphic webhook status
  tools.register(definition({
    name: "quantum_messenger_webhook_status",
    description:
      "查询量子密信 同构 Webhook（群聊机器人）通道状态：是否启用、接收消息地址（receiveUrl，含自动推断/可覆盖的 host 与入站 key）、是否已设置官方推送消息地址（pushUrl，masked）、host 是否本地回环。",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    output: {
      schema: JSON_OBJECT_OUTPUT,
      render: (args, value) => text(value),
    },
    execute: async () => {
      if (!webhook || typeof webhook.status !== "function") {
        return { ok: false, message: "webhook 通道不可用" };
      }
      return webhook.status();
    },
    presentCall: (args) => ({ card: "generic", title: "量子密信 · Webhook 状态", kind: "quantum_messenger_webhook_status", rawInput: args }),
    presentResult: () => ({ card: "generic", title: "量子密信 · Webhook 状态" }),
  }));

  // ---------------------------------------------- isomorphic webhook send
  tools.register(definition({
    name: "quantum_messenger_webhook_send",
    description:
      "通过用户填写的官方推送消息地址（pushUrl）按同构 webhook 协议向群聊机器人发送文本。适用于以 Webhook 方式对接量子密信群聊机器人的回复链路；若未配置 pushUrl 会返回提示，请先让用户完成配置。",
    parameters: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "要发送的文本内容（≤4096 字符）。",
        },
        msgtype: {
          type: "string",
          enum: ["text", "markdown"],
          description: "消息类型；默认 text。",
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
    output: {
      schema: JSON_OBJECT_OUTPUT,
      render: (args, value) => text(value),
    },
    execute: async (args) => {
      if (!webhook || typeof webhook.sendText !== "function") {
        return { ok: false, message: "webhook 通道不可用" };
      }
      const result = await webhook.sendText({ text: args.text, msgtype: args.msgtype });
      return {
        ok: result.ok,
        message: result.message,
        httpStatus: result.httpStatus,
        errcode: result.errcode,
        errmsg: result.errmsg,
        ...(result.ok ? {} : { hint: "请检查设置页填写的推送消息地址是否正确、DSH 是否能访问该地址；平台返回非 zero errcode 时按官方文档排查。" }),
      };
    },
    presentCall: (args) => ({ card: "generic", title: "量子密信 · Webhook 发送", kind: "quantum_messenger_webhook_send", rawInput: args }),
    presentResult: () => ({ card: "generic", title: "量子密信 · Webhook 发送" }),
  }));
}
