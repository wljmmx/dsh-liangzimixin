/**
 * Quantum Messenger — static configuration, defaults and the plugin Config schema.
 *
 * Config must be a Schemastery schema: the loader validates an entry's `config`
 * through the Standard Schema interface (`runtime.Config["~standard"].validate(...)`).
 * A plain JSON object has no `~standard` property and fails activation with
 * "Cannot read properties of undefined (reading 'validate')".
 *
 * The remote Quantum Secure Messaging platform registers the assistant under this
 * agent type. The embedded SDK (shared by TeleAgent and OpenClaw) fixes it to
 * "teleagent"; there is no "openclaw" agent type. Changing it breaks bind/verify.
 */
import z from "../vendor/node_modules/@deepseek-ai/schemastery/lib/index.mjs";

export const AGENT_TYPE = "teleagent";
export const DEFAULT_AGENT_NAME = "TeleAgent Quantum Assistant";
export const MAX_TEXT_LENGTH = 4096;

/** Deployment environments supported by the SDK. */
export const ENVIRONMENTS = ["production", "test", "new-test", "staging"];

/** Encryption strategies mirrored from TeleAgent's driver. */
export const ENCRYPTION_MODES = ["quantum_and_plain", "quantum_only"];

/**
 * Webhook 协议对外路径（同构：入站接收与出站推送共用同一请求形态，
 * 即 POST <origin>/im-external/v1/webhook/send?key=<key> + JSON 消息体）。
 */
export const WEBHOOK_PATH = "/im-external/v1/webhook/send";

export const DEFAULT_CONFIG = Object.freeze({
  env: "production",
  encryptionMode: "quantum_and_plain",
  autoConnect: true,
  webhook: {
    enabled: true,
    publicUrl: "",
  },
});

/** Schemastery schema validated by the loader at plugin activation. */
export const Config = z.object({
  env: z
    .union(ENVIRONMENTS)
    .description("Quantum Secure Messaging deployment environment.")
    .default(DEFAULT_CONFIG.env),
  encryptionMode: z
    .union(ENCRYPTION_MODES)
    .description(
      "quantum_only forces encryption (fail closed, plaintext inbound dropped); quantum_and_plain degrades to plaintext when encryption is unavailable.",
    )
    .default(DEFAULT_CONFIG.encryptionMode),
  autoConnect: z
    .boolean()
    .description("Start the long connection automatically when credentials exist.")
    .default(DEFAULT_CONFIG.autoConnect),
  webhook: z
    .object({
      enabled: z
        .boolean()
        .description(
          "Enable the isomorphic webhook group-bot channel: registers POST /im-external/v1/webhook/send?key=<key> for inbound and lets replies go out through the user-filled push URL.",
        )
        .default(DEFAULT_CONFIG.webhook.enabled),
      publicUrl: z
        .string()
        .description(
          "Optional internet-reachable origin (scheme://host[:port]) used to build the receive webhook address. Leave empty to auto-derive from the advertised/local URL.",
        )
        .default(DEFAULT_CONFIG.webhook.publicUrl),
    })
    .default(DEFAULT_CONFIG.webhook),
});

/** Normalize raw config into the resolved effective config. */
export function normalizeConfig(raw = {}) {
  const env = ENVIRONMENTS.includes(raw.env) ? raw.env : DEFAULT_CONFIG.env;
  const encryptionMode = ENCRYPTION_MODES.includes(raw.encryptionMode)
    ? raw.encryptionMode
    : DEFAULT_CONFIG.encryptionMode;
  const rawWebhook = raw.webhook && typeof raw.webhook === "object" ? raw.webhook : {};
  return {
    env,
    encryptionMode,
    autoConnect: raw.autoConnect !== false,
    webhook: {
      enabled: rawWebhook.enabled !== false,
      publicUrl: typeof rawWebhook.publicUrl === "string" ? rawWebhook.publicUrl.trim() : "",
    },
  };
}
