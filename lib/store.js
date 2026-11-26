/**
 * Quantum Messenger — durable state.
 *
 * Secrets live in DSH Credential records (GrantRecord payload): appSecret is never
 * written to config, conversation text, or any log. Non-secret runtime state (the
 * conversationId <-> sessionId map plus last-known account profile) lives in a
 * JSON file under `~/.dsh/quantum-messenger/`, consistent with how DSH plugins
 * resolve durable data directories (DSH_HOME else ~/.dsh).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// CredentialKey must be exactly "<scope>/<id>" (two lowercase-hyphen segments).
// DSH's credentials provider parses stored record keys via `parseCredentialKey`,
// which throws on a bare one-segment key — a malformed key like "quantum-messenger"
// crashes the required `credentials` plugin at startup and aborts DSH boot.
export const RECORD_KEY = "quantum-messenger/binding"; // CredentialKey for the binding grant

/**
 * CredentialKey for the webhook capability grant. Holds the inbound webhook
 * `key` (the secret shared with the platform) and the outbound `pushUrl` (the
 * official bot webhook the user fills after creating the bot; its own key is a
 * capability token). Both are secrets, so they live in a Credential record —
 * never in config, state.json, session text, or logs.
 */
export const WEBHOOK_RECORD_KEY = "quantum-messenger/webhook";

export function stateDir() {
  const home = process.env.DSH_HOME?.trim() || path.join(os.homedir(), ".dsh");
  return path.join(home, "quantum-messenger");
}

export function stateFile() {
  return path.join(stateDir(), "state.json");
}

function defaultState() {
  return {
    version: 1,
    account: null, // { appId, quantumAccount?, agentId, agentName, imUserId } (no secrets)
    conversations: {}, // conversationId -> { sessionId, createdAt, updatedAt }
    sessionToConversation: {}, // sessionId -> conversationId
    dedicated: null, // { sessionId, title, createdAt, updatedAt } — the one DSH
    // conversation that renders ALL 量子密信 messages for this account.
    webhook: null, // { enabled?, publicUrl? } live runtime overrides (non-secret).
    // The webhook key + outbound pushUrl live in the Credential record
    // "quantum-messenger/webhook", not here.
  };
}

let cache = null;

function load() {
  if (cache) return cache;
  try {
    const raw = fs.readFileSync(stateFile(), "utf8");
    const parsed = JSON.parse(raw);
    cache = { ...defaultState(), ...parsed };
  } catch {
    cache = defaultState();
  }
  if (!cache.conversations) cache.conversations = {};
  if (!cache.sessionToConversation) cache.sessionToConversation = {};
  return cache;
}

let writeTimer = null;

function persist() {
  if (writeTimer) return;
  writeTimer = setTimeout(() => {
    writeTimer = null;
    try {
      fs.mkdirSync(stateDir(), { recursive: true });
      fs.writeFileSync(stateFile(), JSON.stringify(cache, null, 2), "utf8");
    } catch (err) {
      // Non-fatal: state reappears from credentials next start.
      // eslint-disable-next-line no-console
      console.error("[quantum-messenger] state persist failed", err);
    }
  }, 150);
}

export function getAccount() {
  return load().account;
}

export function setAccount(account) {
  const s = load();
  s.account = account;
  persist();
}

export function clearAccount() {
  const s = load();
  s.account = null;
  persist();
}

/** Remember a conversationId -> sessionId binding (and reverse). */
export function bindConversation(conversationId, sessionId) {
  const s = load();
  const now = new Date().toISOString();
  // Remove any stale reverse mapping pointing at the same session or conversation.
  for (const [sess, conv] of Object.entries(s.sessionToConversation)) {
    if (conv === conversationId) delete s.sessionToConversation[sess];
  }
  for (const [conv, rec] of Object.entries(s.conversations)) {
    if (rec.sessionId === sessionId) delete s.conversations[conv];
  }
  if (s.conversations[conversationId]) {
    s.conversations[conversationId].sessionId = sessionId;
    s.conversations[conversationId].updatedAt = now;
  } else {
    s.conversations[conversationId] = { sessionId, createdAt: now, updatedAt: now };
  }
  s.sessionToConversation[sessionId] = conversationId;
  persist();
}

/** ConversationId for a session, or undefined. */
export function sessionConversation(sessionId) {
  return load().sessionToConversation[sessionId];
}

/** SessionId bound to a conversationId, or undefined. */
export function conversationSession(conversationId) {
  return load().conversations[conversationId]?.sessionId;
}

export function listConversations() {
  return Object.entries(load().conversations).map(([conversationId, rec]) => ({
    conversationId,
    sessionId: rec.sessionId,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
  }));
}

// ---------------------------------------------------------------------------
// Dedicated conversation session (one per account) + on-disk event journal
// ---------------------------------------------------------------------------

/** The dedicated DSH session that renders all 量子密信 messages, or null. */
export function getDedicated() {
  return load().dedicated || null;
}

/** Remember the dedicated conversation session (create or refresh its record). */
export function setDedicated({ sessionId, title }) {
  const s = load();
  const now = new Date().toISOString();
  const prev = s.dedicated || {};
  s.dedicated = {
    sessionId,
    title: title || prev.title || "",
    createdAt: prev.createdAt || now,
    updatedAt: now,
  };
  persist();
  return s.dedicated;
}

const JOURNAL_MAX_BYTES = 512 * 1024;
const JOURNAL_MAX_LINES = 500;

/**
 * Append one bounded JSON line to `~/.dsh/quantum-messenger/<fileName>`.
 * Shared by inbound routing (inbound.log) and outbound sending (sent.log) so
 * every received/sent reply is provable from disk.
 */
export function journal(fileName, kind, meta) {
  try {
    const line = JSON.stringify({ kind, t: new Date().toISOString(), ...meta }) + "\n";
    fs.mkdirSync(stateDir(), { recursive: true });
    const file = path.join(stateDir(), fileName);
    try {
      const stat = fs.statSync(file);
      if (stat.size > JOURNAL_MAX_BYTES) {
        const raw = fs.readFileSync(file, "utf8").split("\n").slice(-JOURNAL_MAX_LINES).join("\n");
        fs.writeFileSync(file, raw.endsWith("\n") ? raw : raw + "\n", "utf8");
      }
    } catch { /* no existing file */ }
    fs.appendFileSync(file, line, "utf8");
  } catch { /* never break flow */ }
}

/**
 * Return the most recent parsed lines of a journal as an array of objects.
 * Never throws; empty file or missing journal => [].
 */
export function journalTail(fileName, n = 20) {
  try {
    const file = path.join(stateDir(), fileName);
    if (!fs.existsSync(file)) return [];
    const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
    return lines.slice(-n).map((l) => {
      try { return JSON.parse(l); } catch { return { raw: l }; }
    });
  } catch { return []; }
}

// ---------------------------------------------------------------------------
// Credential-record helpers (DSH Credentials service)
// ---------------------------------------------------------------------------

/** Return the stored binding payload (all non-secret fields + non-secret ids). */
export async function readCredentialRecord(credentials) {
  const rec = await credentials.readRecord(RECORD_KEY);
  if (!rec) return undefined;
  if (rec.kind === "grant" && rec.payload && typeof rec.payload === "object") {
    return rec.payload;
  }
  return undefined;
}

/**
 * Replace the binding record under one serialized modifyRecord lock.
 * payload must contain the appSecret for outbound signing; other fields are
 * non-secret account facts. `mutate` receives the previous payload (or null) and
 * returns the new payload, or null to leave untouched.
 */
export async function writeCredentialRecord(credentials, mutate) {
  const updated = await credentials.modifyRecord(RECORD_KEY, async (current) => {
    const previous =
      current && current.kind === "grant" && current.payload && typeof current.payload === "object"
        ? current.payload
        : null;
    const next = await mutate(previous);
    if (next == null) return undefined; // keep untouched
    return { kind: "grant", payload: next };
  });
  return updated && updated.kind === "grant" ? updated.payload : undefined;
}

/** Remove the binding record entirely. */
export async function deleteCredentialRecord(credentials) {
  await credentials.deleteRecord(RECORD_KEY);
}

// ---------------------------------------------------------------------------
// Webhook capability record (secrets) + runtime settings (non-secret overrides)
// ---------------------------------------------------------------------------

/** Return the stored webhook payload ({ webhookKey?, pushUrl? }) or undefined. */
export async function readWebhookRecord(credentials) {
  const rec = await credentials.readRecord(WEBHOOK_RECORD_KEY);
  if (!rec) return undefined;
  if (rec.kind === "grant" && rec.payload && typeof rec.payload === "object") {
    return rec.payload;
  }
  return undefined;
}

/**
 * Replace the webhook capability record under one serialized modifyRecord
 * lock. `mutate` receives the previous payload (or null) and returns the new
 * payload, or null to leave untouched. Return the written payload.
 */
export async function writeWebhookRecord(credentials, mutate) {
  const updated = await credentials.modifyRecord(WEBHOOK_RECORD_KEY, async (current) => {
    const previous =
      current && current.kind === "grant" && current.payload && typeof current.payload === "object"
        ? current.payload
        : null;
    const next = await mutate(previous);
    if (next == null) return undefined; // keep untouched
    return { kind: "grant", payload: next };
  });
  return updated && updated.kind === "grant" ? updated.payload : undefined;
}

/** Remove the webhook capability record entirely (drops key + pushUrl). */
export async function deleteWebhookRecord(credentials) {
  await credentials.deleteRecord(WEBHOOK_RECORD_KEY);
}

/** Non-secret live overrides (enabled/publicUrl) chosen in the GUI. */
export function getWebhookSettings() {
  return load().webhook || null;
}

export function setWebhookSettings(settings) {
  const s = load();
  const prev = s.webhook || {};
  s.webhook = { ...prev, ...settings };
  persist();
  return s.webhook;
}

/** Forget live overrides; the plugin config (webhook.*) becomes authoritative again. */
export function clearWebhookSettings() {
  const s = load();
  if (s.webhook) {
    s.webhook = null;
    persist();
  }
}
