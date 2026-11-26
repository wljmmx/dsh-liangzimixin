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
import { normalizeConfig, Config } from "./lib/config.js";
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

  const router = createSessionRouter({ bridge, ctx });

  // Isomorphic webhook channel (group-bot): inbound receive route +
  // outbound pushUrl. Mounted on webServer inside the connection/webServer
  // inject below; its runtime settings are live-editable from the GUI/RPC.
  const webhook = createWebhook({ ctx, cfg, router });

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

  registerTools(ctx, bridge, router, webhook);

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
    const disposeRpc = registerRpc(connection, bridge, ctx, webhook);
    const disposeWebhook = webhook.register(webContext);
    return () => {
      try {
        void disposeRpc?.();
      } catch { /* noop */ }
      try {
        void disposeWebhook?.();
      } catch { /* noop */ }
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
