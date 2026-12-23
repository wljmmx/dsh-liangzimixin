/**
 * Quantum Messenger — DeepSeek Harness host plugin entry.
 *
 * Connects DeepSeek Harness to 量子密信 (Quantum Secure Messaging) following the
 * same SDK and binding flow as TeleAgent:
 *  - Host-only plugin; no MCP, because the Quantum SDK cannot push inbound events
 *    into an MCP session (inbound needs sessionController routing).
 *  - SDK is vendored byte-identical (sdk/liangzimixinPlugin, with its sibling
 *    quantum-sdk WASM crypto engine).
 *  - Secrets (appSecret) live in DSH Credential records; non-secret account
 *    profile and the conversation<->session map live in ~/.dsh/quantum-messenger/.
 *
 * `apply` never throws for a missing binding: the plugin stays activatable and
 * unbound, deferring connection to first bind/use.
 */
import { QuantumBridge } from "./lib/bridge.js";
import { createSessionRouter } from "./lib/messages.js";
import { registerTools } from "./lib/tools.js";
import { registerRpc } from "./lib/rpc.js";
import { createWebhook } from "./lib/webhook.js";
import { createRelay } from "./lib/relay.js";
import { createInject } from "./lib/inject.js";
import { createScreenWatch } from "./lib/screenwatch.js";
import { normalizeConfig, Config } from "./lib/config.js";
import * as store from "./lib/store.js";
import * as sdk from "./lib/sdk.js";

export { Config };

export const inject = ["credentials"];

/** Services this plugin provides on the host Context. */
export const provide = ["quantumMessenger"];

export function apply(ctx, config = {}) {
  const cfg = normalizeConfig(config);
  const log = (msg, meta) => { try { ctx.logger?.info(msg, meta); } catch { /* noop */ } };
  const warn = (msg, meta) => { try { ctx.logger?.warn(msg, meta); } catch { /* noop */ } };

  log("[quantum-messenger] starting", {
    env: cfg.env,
    encryptionMode: cfg.encryptionMode,
    autoConnect: cfg.autoConnect,
    sdk: sdk.SDK_INDEX_PATH,
  });

  // Warm the SDK load + directory once (non-fatal); must not throw on activation.
  try {
    sdk.preload();
  } catch (err) {
    warn("[quantum-messenger] sdk preload deferred", { error: err.message });
  }

  const bridge = new QuantumBridge(ctx, cfg);

  // 机器人名解析槽：router 在 webhook 之前创建，两者通过可变槽位懒接线——
  // router 每次转发群消息时才向 webhook 要当前的机器人名（GUI/工具可随时改）。
  const getBotNameSlot = { current: () => "" };
  const router = createSessionRouter({ bridge, ctx, getBotName: () => getBotNameSlot.current() });

  // HTTP+HTTPS 转发 relay：随插件生命周期启动/停止。转发目标在 webServer
  // 注入就绪后由 targetSlot 解析（跟随 DSH 实际监听端口），避免写死端口。
  const targetSlot = { current: () => null };
  const relay = createRelay({ cfg, log, warn, getTarget: () => targetSlot.current() });

  // Isomorphic webhook channel (group-bot): inbound receive route +
  // outbound pushUrl. Mounted on webServer inside the connection/webServer
  // inject below; its runtime settings are live-editable from the GUI/RPC.
  const webhook = createWebhook({ ctx, cfg, router, relay });
  getBotNameSlot.current = () => webhook.getBotName();

  // Local inject bridge (内网障碍下 PC 端屏幕监控捕获的群消息入口): a loopback
  // HTTP route that normalizes a captured message and routes it into the group
  // session as an inbound (source 'local-inject'). 与 webhook 解耦，可独立使用。
  const inject = createInject({ ctx, router, webhook });

  // Windows screen/watch of the 量子密信 PC client (same host, intranet):
  // reads the group-chat window text, detects new @bot lines and injects them
  // through the local inject bridge. Enable via screenwatch.enabled config.
  // GUI 持久化的自动启动开关（screenwatch.setAuto）优先于插件配置。
  const swAuto = store.getScreenwatchAuto();
  if (swAuto !== null) {
    cfg.screenwatch = { ...(cfg.screenwatch || {}), enabled: swAuto };
  }
  const screenwatch = createScreenWatch({ ctx, inject, webhook });
  if (cfg.screenwatch?.enabled) {
    screenwatch.start({
      pollIntervalMs: cfg.screenwatch.pollIntervalMs,
      procName: cfg.screenwatch.procName,
      titleMatch: cfg.screenwatch.titleMatch,
      cropFromX: cfg.screenwatch.cropFromX,
      requireMention: cfg.screenwatch.requireMention,
      senderPrefix: cfg.screenwatch.senderPrefix,
      groupKey: cfg.screenwatch.groupKey,
      groupName: cfg.screenwatch.groupName,
    });
  }

  ctx.effect(() => {
    const onInbound = ({ conversationId, text, message }) => {
      void router.converse({ conversationId, text, message });
    };
    bridge.on("inbound", onInbound);
    return () => {
      bridge.removeListener("inbound", onInbound);
      void bridge.disconnect();
      ctx.provide("quantumMessenger", undefined);
    };
  }, "quantum-messenger: lifecycle");

  registerTools(ctx, bridge, router, webhook, inject, screenwatch);

  // Web GUI entry point: Client (settings.section) ⇄ Host RPC over the generic
  // Connection channel. Follows the dsh-mnemon wiring: inject BOTH "connection"
  // and "webServer" (the rpc route is registered on the webServer service), and
  // resolve the connection instance through an is-a-Context capability check
  // (mnemon uses the Context.is brand; @local bundles cannot import cordis, so
  // we probe for the Context methods) with a plain-object fallback. The same
  // injected web context mounts the webhook receive route. Optional — skipped
  // entirely when running headless (no connection service), and never touches
  // the Agent tools above.
  ctx.inject(["connection", "webServer"], (webContext) => {
    const isContext =
      webContext != null &&
      typeof webContext.extend === "function" &&
      typeof webContext.get === "function";
    const connection = isContext
      ? webContext.extend({ webServer: webContext.get("webServer") }).connection
      : webContext?.connection;
    if (connection === void 0) {
      warn("[quantum-messenger] client rpc skipped: connection service unavailable");
      return;
    }
    const disposeRpc = registerRpc(connection, bridge, ctx, webhook, inject, screenwatch);
    const disposeWebhook = webhook.register(webContext);
    const disposeInject = inject.register(webContext);
    // relay 目标 = DSH 本机 webServer 实际监听 origin（127.0.0.1:<port>），
    // 即使 DSH web 端口变化 relay 也自动跟随。
    const ws = isContext ? webContext.get("webServer") : webContext?.webServer;
    targetSlot.current = () => {
      try {
        const origin = typeof ws?.getOrigin === "function" ? ws.getOrigin() : null;
        if (typeof origin === "string" && origin) {
          const u = new URL(origin);
          const hostname = u.hostname;
          const port = u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 80;
          if (hostname && Number.isFinite(port) && port > 0) {
            return { target: hostname, targetPort: port };
          }
        }
      } catch {
        /* noop */
      }
      return null;
    };
    void relay
      .start()
      .catch((err) => warn("[quantum-messenger][relay] start error", { error: String(err?.message || err) }));
    return () => {
      try {
        void disposeRpc?.();
      } catch {
        /* noop */
      }
      try {
        void disposeWebhook?.();
      } catch {
        /* noop */
      }
      try {
        void disposeInject?.();
      } catch {
        /* noop */
      }
      try {
        void relay.stop();
      } catch {
        /* noop */
      }
      try {
        screenwatch.stop();
      } catch {
        /* noop */
      }
    };
  }, "quantum-messenger: client rpc");

  // Also expose the bridge for other host code / debugging.
  ctx.provide("quantumMessenger", bridge);

  // Auto-connect when credentials exist and config asks for it, then make sure
  // the dedicated 量子密信 conversation session exists so it shows in the GUI and
  // every inbound can render there.
  if (cfg.autoConnect) {
    void (async () => {
      try {
        await bridge.ensureConnected();
        const dedicated = await router.ensureDedicatedSession();
        log("[quantum-messenger] dedicated conversation ready", {
          sessionId: dedicated.sessionId,
          title: dedicated.title,
        });
      } catch (err) {
        warn("[quantum-messenger] auto-connect failed", { error: err.message });
      }
    })();
  }

  ctx.on("dispose", () => {
    void bridge.disconnect();
    ctx.provide("quantumMessenger", undefined);
  });

  return bridge;
}
