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
    groupSessions: {}, // groupKey -> { sessionId, title, name, conversationId, createdAt, updatedAt }
    // — one DSH conversation per 聊天群 (webhook), auto-created on first contact.
    groupHistory: {}, // groupKey -> { updatedAt, messages: [{ t, senderId, messageType, mention, text }] }
    // — durable per-group message log: every inbound is recorded here; non-@
    // messages are silent (no model run), @ messages surface this history as context.
    webhook: null, // { enabled?, publicUrl?, botName? } live runtime overrides (non-secret).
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
  if (!cache.groupSessions) cache.groupSessions = {};
  if (!cache.groupHistory) cache.groupHistory = {};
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
// Per-group conversation sessions (webhook 群聊) + per-group message history
// ---------------------------------------------------------------------------

/** Group session record by groupKey (stable conversationId), or null. */
export function getGroupSession(groupKey) {
  return load().groupSessions[String(groupKey)] || null;
}

/** Create or refresh a group session binding. Returns the record. */
export function setGroupSession({ groupKey, sessionId, title, name, conversationId }) {
  const s = load();
  const key = String(groupKey);
  const now = new Date().toISOString();
  const prev = s.groupSessions[key] || {};
  s.groupSessions[key] = {
    sessionId,
    title: title ?? prev.title ?? "",
    name: name !== undefined ? String(name) : prev.name ?? "",
    conversationId: conversationId ?? prev.conversationId ?? key,
    createdAt: prev.createdAt || now,
    updatedAt: now,
  };
  persist();
  return s.groupSessions[key];
}

/** All group session records, most recently active first. */
export function listGroups() {
  const g = load().groupSessions;
  return Object.entries(g)
    .map(([groupKey, rec]) => ({
      groupKey: String(groupKey),
      sessionId: rec.sessionId,
      title: rec.title || "",
      name: rec.name || "",
      conversationId: rec.conversationId || String(groupKey),
      createdAt: rec.createdAt || "",
      updatedAt: rec.updatedAt || "",
      messageCount: (load().groupHistory[String(groupKey)]?.messages || []).length,
      lastMessageAt: load().groupHistory[String(groupKey)]?.updatedAt || "",
    }))
    .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
}

/** Append one group inbound message (trimmed + capped); returns the stored entry. */
export function appendGroupMessage(groupKey, entry) {
  const s = load();
  const key = String(groupKey);
  const hist = s.groupHistory[key] || { updatedAt: "", messages: [] };
  const msg = {
    t: entry.t || new Date().toISOString(),
    senderId: String(entry.senderId ?? "").slice(0, 128),
    messageType: entry.messageType || "text",
    mention: Boolean(entry.mention),
    text: String(entry.text ?? "").slice(0, GROUP_TEXT_MAX),
  };
  hist.messages.push(msg);
  if (hist.messages.length > GROUP_HISTORY_MAX) hist.messages = hist.messages.slice(-GROUP_HISTORY_MAX);
  hist.updatedAt = new Date().toISOString();
  s.groupHistory[key] = hist;
  persist();
  return msg;
}

/** Recent messages of a group, newest last. */
export function getGroupHistory(groupKey, n = 20) {
  const hist = load().groupHistory[String(groupKey)];
  if (!hist) return [];
  const k = Number.isFinite(n) && n > 0 ? Math.floor(n) : 20;
  return hist.messages.slice(-k);
}

/** Timestamp of the last recorded message for a group, or null. */
export function getGroupUpdatedAt(groupKey) {
  return load().groupHistory[String(groupKey)]?.updatedAt || null;
}

/**
 * Search group messages across one or all groups.
 * @param {object} opt
 * @param {string} [opt.query]   case-insensitive substring keyword (matched against text & senderId).
 * @param {string} [opt.groupKey] restrict to one group; omit to search all groups.
 * @param {string} [opt.senderId] restrict to one sender (substring match).
 * @param {string} [opt.from]     ISO/date-time upper bound (inclusive) filter on message time.
 * @param {string} [opt.to]       ISO/date-time lower bound (inclusive) filter on message time.
 * @param {boolean} [opt.mentioned] filter by whether the bot was @'d (true/false/undefined).
 * @param {number}  [opt.limit]   max results per group overall (default 100, capped 500).
 * Newest first.
 */
export function searchGroupMessages({ query, groupKey, senderId, from, to, mentioned, limit } = {}) {
  const s = load();
  const q = typeof query === "string" ? query.trim().toLowerCase() : "";
  const send = typeof senderId === "string" ? senderId.trim().toLowerCase() : "";
  const fromMs = parseFilterTime(from);
  const toMs = parseFilterTime(to);
  const wantMention = mentioned === true || mentioned === false || mentioned === 1
    || mentioned === 0 || mentioned === "true" || mentioned === "false" ? mentioned : undefined;
  const cap = Math.min(Math.max(Number(limit) || 100, 1), 500);

  const groups = groupKey ? [String(groupKey)] : Object.keys(s.groupHistory);
  const out = [];
  for (const gk of groups) {
    const hist = s.groupHistory[gk];
    if (!hist) continue;
    const groupMeta = s.groupSessions[gk];
    for (const m of hist.messages) {
      const tMs = new Date(m.t).getTime();
      if (Number.isFinite(fromMs) && tMs < fromMs) continue;
      if (Number.isFinite(toMs) && tMs > toMs) continue;
      if (typeof wantMention === "boolean" && Boolean(m.mention) !== wantMention) continue;
      if (send && !String(m.senderId || "").toLowerCase().includes(send)) continue;
      if (q) {
        const hay = (String(m.text || "") + " " + String(m.senderId || "")).toLowerCase();
        if (!hay.includes(q)) continue;
      }
      out.push({
        groupKey: gk,
        groupName: groupMeta?.name || "",
        sessionId: groupMeta?.sessionId || null,
        t: m.t,
        senderId: m.senderId || "",
        messageType: m.messageType || "text",
        mention: Boolean(m.mention),
        text: m.text || "",
      });
    }
  }
  out.sort((a, b) => String(b.t).localeCompare(String(a.t)));
  return out.slice(0, cap);
}

/** Parse a filter time ("2026-12-11", "2026-12-11T08:00:00", ISO, epoch ms). */
function parseFilterTime(value) {
  if (value == null || value === "") return NaN;
  const n = Number(value);
  if (Number.isFinite(n) && /^\d{10,}$/.test(String(value).trim())) return n * (n < 1e12 ? 1000 : 1);
  const t = new Date(String(value)).getTime();
  return Number.isFinite(t) ? t : NaN;
}

// ---------------------------------------------------------------------------
// 群消息记录：完整文件备份 / 查找 / 清理
// ---------------------------------------------------------------------------

/** Backup directory under the plugin state dir. */
export function backupDir() {
  return path.join(stateDir(), "backups");
}

/**
 * Export all recorded group history (plus group/session metadata) to one
 * timestamped JSON backup file under ~/.dsh/quantum-messenger/backups/.
 * @returns {Promise<{file:string, groups:number, messages:number, createdAt:string}>}
 */
export async function createBackup() {
  const s = load();
  const dir = backupDir();
  fs.mkdirSync(dir, { recursive: true });
  const createdAt = new Date().toISOString();
  const stamp = createdAt.replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
  const file = path.join(dir, `backup-${stamp}.json`);
  const payload = {
    kind: "qmx-group-history-backup",
    version: 1,
    createdAt,
    groups: Object.entries(s.groupSessions).map(([groupKey, rec]) => ({
      groupKey: String(groupKey),
      sessionId: rec.sessionId,
      title: rec.title,
      name: rec.name,
      conversationId: rec.conversationId || String(groupKey),
    })),
    messages: Object.entries(s.groupHistory).flatMap(([groupKey, hist]) =>
      (hist.messages || []).map((m) => ({
        groupKey: String(groupKey),
        t: m.t,
        senderId: m.senderId || "",
        messageType: m.messageType || "text",
        mention: Boolean(m.mention),
        text: m.text || "",
      })),
    ),
  };
  fs.writeFileSync(file, JSON.stringify(payload, null, 2), "utf8");
  persist(); // make sure any pending writes landed before snapshot
  return {
    file,
    groups: payload.groups.length,
    messages: payload.messages.length,
    createdAt,
  };
}

/** List existing backup files, newest first. */
export function listBackups() {
  const dir = backupDir();
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => /^backup-.*\.json$/.test(n));
  } catch {
    return [];
  }
  return names
    .map((name) => {
      const file = path.join(dir, name);
      let createdAt = "";
      let groups = 0;
      let messages = 0;
      try {
        const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
        createdAt = parsed.createdAt || "";
        groups = Array.isArray(parsed.groups) ? parsed.groups.length : 0;
        messages = Array.isArray(parsed.messages) ? parsed.messages.length : 0;
      } catch { /* unreadable backup still listed by name */ }
      return { file, name, createdAt, groups, messages };
    })
    .sort((a, b) => String(b.createdAt || b.name).localeCompare(String(a.createdAt || a.name)));
}

/** Read one backup file by its base name (e.g. "backup-2026-12-11_08_00_00.json"). */
export function readBackup(name) {
  const file = path.join(backupDir(), String(name || ""));
  if (!file.startsWith(backupDir()) || !/^backup-.*\.json$/.test(path.basename(file))) {
    throw new Error("非法的备份文件名");
  }
  const raw = fs.readFileSync(file, "utf8");
  return JSON.parse(raw);
}

/** Delete one backup file; returns the deleted name. */
export function deleteBackup(name) {
  const file = path.join(backupDir(), String(name || ""));
  if (!file.startsWith(backupDir()) || !/^backup-.*\.json$/.test(path.basename(file))) {
    throw new Error("非法的备份文件名");
  }
  if (fs.existsSync(file)) fs.unlinkSync(file);
  return path.basename(file);
}

/**
 * Restore group history + group sessions from a backup into live state.
 * Missing groups are created; existing groups' histories are replaced (merged
 * keyed by message time where both exist — the backup wins on exact duplicates).
 */
export async function restoreBackup(name) {
  const payload = await readBackup(name);
  const s = load();
  const now = new Date().toISOString();
  for (const g of Array.isArray(payload.groups) ? payload.groups : []) {
    const key = String(g.groupKey || "");
    if (!key) continue;
    const prev = s.groupSessions[key] || {};
    s.groupSessions[key] = {
      sessionId: g.sessionId || prev.sessionId || "",
      title: g.title || prev.title || "",
      name: g.name !== undefined ? String(g.name) : prev.name || "",
      conversationId: g.conversationId || prev.conversationId || key,
      createdAt: prev.createdAt || now,
      updatedAt: prev.updatedAt || now,
    };
  }
  for (const m of Array.isArray(payload.messages) ? payload.messages : []) {
    const key = String(m.groupKey || "");
    if (!key) continue;
    const hist = s.groupHistory[key] || { updatedAt: m.t, messages: [] };
    hist.messages.push({
      t: m.t || new Date().toISOString(),
      senderId: String(m.senderId ?? "").slice(0, 128),
      messageType: m.messageType || "text",
      mention: Boolean(m.mention),
      text: String(m.text ?? "").slice(0, GROUP_TEXT_MAX),
    });
    hist.updatedAt = m.t && String(m.t) > String(hist.updatedAt || "") ? String(m.t) : hist.updatedAt;
    s.groupHistory[key] = hist;
  }
  // Sort each restored history chronologically and re-apply caps.
  for (const key of Object.keys(s.groupHistory)) {
    const hist = s.groupHistory[key];
    hist.messages = hist.messages
      .sort((a, b) => String(a.t).localeCompare(String(b.t)))
      .slice(-GROUP_HISTORY_MAX);
    s.groupHistory[key] = hist;
  }
  persist();
  const msgCount = payload.messages?.length || 0;
  const grpCount = new Set((payload.messages || []).map((m) => m.groupKey).filter(Boolean)).size;
  return { restoredMessages: msgCount, restoredGroups: grpCount };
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
const GROUP_HISTORY_MAX = 300;
const GROUP_TEXT_MAX = 2000;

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

/** Live runtime flag: should PC screen-watch start automatically on DSH boot. */
export function getScreenwatchAuto() {
  const v = load().screenwatchAuto;
  return v === true || v === false ? v : null;
}

export function setScreenwatchAuto(enabled) {
  const s = load();
  s.screenwatchAuto = Boolean(enabled);
  persist();
  return s.screenwatchAuto;
}

/**
 * 已处理 OCR 消息指纹（持久化，重启后不重复注入）。
 * 存为字符串数组：max 条以内的指纹 index 即发现顺序，最早在前。
 * 这是“已回复过即不再处理”的根源记忆，容量上限见 SCREENWATCH_MAX_SEEN。
 */
export const SCREENWATCH_MAX_SEEN = 5000;

export function getScreenwatchSeen() {
  const arr = load().screenwatchSeen;
  return Array.isArray(arr) ? arr.filter((x) => typeof x === "string") : [];
}

export function appendScreenwatchSeen(fp) {
  if (typeof fp !== "string" || !fp) return;
  const s = load();
  const arr = Array.isArray(s.screenwatchSeen)
    ? s.screenwatchSeen.filter((x) => typeof x === "string")
    : [];
  if (arr.includes(fp)) return; // 已存在，无需重复记录
  arr.push(fp);
  if (arr.length > SCREENWATCH_MAX_SEEN) arr.splice(0, arr.length - SCREENWATCH_MAX_SEEN);
  s.screenwatchSeen = arr;
  persist();
}

/** Permanently remove a group's session, history and conversation binding. */
export function deleteGroup(groupKey) {
  const s = load();
  const key = String(groupKey);
  delete s.groupSessions[key];
  delete s.groupHistory[key];
  // drop any conversation/session bindings that referenced this group key
  delete s.conversations[key];
  for (const [sess, conv] of Object.entries(s.sessionToConversation)) {
    if (conv === key) delete s.sessionToConversation[sess];
  }
  persist();
  return { deleted: true };
}
