/**
 * 量子密信 · 同构 Webhook — self-running test suite.
 *
 * Run:  node tests/webhook.test.mjs          (or: node --test tests/)
 *
 * Covers the pure protocol normalizers (normalizeInbound / buildOutboundBody)
 * plus a headless service integration run (createWebhook with an isolated
 * DSH_HOME and a stubbed fetch). No DSH process is required.
 */
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { createWebhook, normalizeInbound, buildOutboundBody } from "../lib/webhook.js";
import { hasMention, botNames, nameMatches, extractMentions } from "../lib/mentions.js";
import { createSessionRouter } from "../lib/messages.js";
import * as store from "../lib/store.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qmx-webhook-test-"));
process.env.DSH_HOME = tmp;

let fail = 0;
function check(name, cond, extra) {
  if (cond) console.log(`PASS ${name}`);
  else { fail++; console.error(`FAIL ${name}`, extra ?? ""); }
}

// Isolation guard: everything below must stay inside the temp DSH_HOME, so the
// live ~/.dsh/quantum-messenger state/journal can never be polluted by a run.
check(
  "DSH_HOME isolation engaged",
  String(store.stateFile()).replace(/\\/g, "/").startsWith(String(tmp).replace(/\\/g, "/")),
  store.stateFile(),
);

/* ------------------------------- protocol normalizers --------------------- */
let r = normalizeInbound("hello group");
check("raw text", r && r.text === "hello group" && r.conversationId === "webhook" && r.messageType === "text", r);

r = normalizeInbound({ msgtype: "text", text: { content: "hi there content" } });
check("protocol text shape", r.text === "hi there content" && r.messageType === "text", r);

r = normalizeInbound({ msgtype: "markdown", markdown: { content: "**bold**" } });
check("protocol markdown shape", r.text === "**bold**" && r.messageType === "markdown", r);

r = normalizeInbound({ event: "message", data: { senderId: "u_123", conversationId: "g_9", content: "wrapped msg" } });
check("wrapper shape", r.text === "wrapped msg" && r.senderId === "u_123" && r.conversationId === "g_9", r);

r = normalizeInbound({ from: "alice", text: { content: "loose" } });
check("loose text", r.text === "loose" && r.senderId === "alice", r);

r = normalizeInbound({ fromUserName: "zhangshan", toUserName: "bot_id", msgtype: "text", text: { content: "wc" } });
check("wecom-like", r.text === "wc" && r.senderId === "zhangshan" && r.conversationId === "bot_id", r);

r = normalizeInbound({ data: { content: "x" }, senderId: "outer" });
check("sender outer", r.senderId === "outer", r);

r = normalizeInbound({});
check("empty object error", r && typeof r.error === "string", r);
r = normalizeInbound(123);
check("non-object error", r && r.error === "unparseable-payload", r);
r = normalizeInbound("  ");
check("blank error", r && r.error === "empty-body", r);

  let b = buildOutboundBody("hello");
  check("outbound text", b.type === "text" && b.textMsg.content === "hello", b);
  b = buildOutboundBody("**md**", "markdown");
  // 平台 im-external 仅支持 text/image/file：markdown 一律按 text 封装
  check("outbound md flattened to text", b.type === "text" && b.textMsg.content === "**md**", b);
  b = buildOutboundBody("hi again", "text", "g_9");
  check("outbound carries conversationId", b.textMsg.groupId === "g_9" && b.textMsg.content === "hi again", b);
  b = buildOutboundBody("plain");
  check("strict outbound has no groupId", b.textMsg.groupId === undefined, b);

r = normalizeInbound({ senderId: "u1", conversationId: "g_9", groupName: "产品群", text: { content: "hi" }, mention: true });
check("normalize group fields", r.senderId === "u1" && r.conversationId === "g_9" && r.name === "产品群" && r.mentionFlags.mention === true, r);

/* ------------------------------- @机器人名 detection ---------------------- */
check("botNames split", botNames("小助,助手/小助").join(",") === "小助,助手", botNames("小助,助手/小助"));
check("nameMatches full", nameMatches("小助", "小助") === true);
check("nameMatches suffix bracket", nameMatches("小助(正式版)", "小助") === true);
check("nameMatches wrong", nameMatches("小王", "小助") === false);
check("extractMentions", extractMentions("@小助 你好 @小北").join(",") === "小助,小北", extractMentions("@小助 你好 @小北"));
check("hasMention text", hasMention({ text: "@结算中心 查下余额", name: "结算中心" }) === true);
check("hasMention no", hasMention({ text: "大家好", name: "结算中心" }) === false);
check("hasMention flag", hasMention({ text: "hi", name: "结算中心", flags: { mention: true } }) === true);
check("hasMention unset name safe", hasMention({ text: "@没人 hi" }) === false);
check("hasMention multi-name", hasMention({ text: "兄弟@小北 在吗", name: "小南,小北" }) === true);

/* ------------------------------- service integration ---------------------- */
const ctx = { get: () => undefined, logger: { warn: () => {}, info: () => {} } };
const cfg = { webhook: { enabled: true, publicUrl: "" } };
const wh = createWebhook({ ctx, cfg, router: null });

let s = await wh.status();
check("status enabled", s.enabled === true, s);
check("status key generated", s.keySet === true && s.keyMasked.length > 0, s);
check("status host empty until origin", s.host === "", s);

let rr = await wh.set({ pushUrl: "https://bot.example.com/im-external/v1/webhook/send?key=secretkey123" });
check("set pushUrl ok", rr.ok === true, rr);
s = await wh.status();
check("pushUrl set + masked", s.pushUrlSet === true && /secret/.test(s.pushUrlMasked) === false, s);

rr = await wh.set({ publicUrl: "not-a-url::" });
check("invalid publicUrl rejected", rr.ok === false, rr);

rr = await wh.set({ publicUrl: "https://pub.example.com:8443" });
check("set publicUrl ok", rr.ok === true, rr);
s = await wh.status();
check("host derived from publicUrl", s.host === "pub.example.com:8443", s);
check("receiveUrl built", s.receiveUrl.startsWith("https://pub.example.com:8443/im-external/v1/webhook/send?key=") && /key=[0-9a-f]{48}$/.test(s.receiveUrl), s.receiveUrl);

const captured = [];
globalThis.fetch = async (url, opts) => {
  captured.push({ url, opts });
  return { status: 200, text: async () => '{"errcode":0,"errmsg":"ok"}' };
};
rr = await wh.sendText({ text: "hello channel", msgtype: "text" });
check("sendText ok", rr.ok === true && rr.errcode === 0, rr);
check("sendText exact pushUrl", captured[0].url === "https://bot.example.com/im-external/v1/webhook/send?key=secretkey123", captured[0]);
const posted = JSON.parse(captured[0].opts.body);
  check("sendText body shape (同构)", posted.type === "text" && posted.textMsg.content === "hello channel", posted);

globalThis.fetch = async () => ({ status: 403, text: async () => '{"errcode":45009,"errmsg":"api freq limit"}' });
rr = await wh.sendText({ text: "x" });
check("sendText platform error surfaced", rr.ok === false && rr.errcode === 45009, rr);

await wh.set({ pushUrl: "" });
globalThis.fetch = async () => { throw new Error("should not reach network"); };
rr = await wh.sendText({ text: "x" });
check("sendText no pushUrl", rr.ok === false && rr.code === "no-push-url", rr);

const before = (await wh.status()).receiveUrl;
await wh.regenerateKey();
const after = (await wh.status()).receiveUrl;
check("regenerate changes key", Boolean(before) && before !== after, { before, after });

rr = await wh.set({ enabled: false });
s = await wh.status();
check("disable persists", s.enabled === false, s);

/* ------------- key persistence via credential record (restart stability) -- */
await wh.set({ enabled: true }); // previous test disabled the channel; re-enable so ensureKey runs
// Stub the DSH credentials service: read/modify/delete backed by an in-memory map.
function stubCredentials() {
  const map = new Map();
  return {
    map,
    async readRecord(k) { return map.get(k); },
    async modifyRecord(k, fn) {
      const cur = map.get(k);
      const next = await fn(cur);
      if (next === undefined) return cur;
      map.set(k, next);
      return next;
    },
    async deleteRecord(k) { map.delete(k); },
  };
}
const creds = stubCredentials();
const ctxCreds = { get: (name) => (name === "credentials" ? creds : undefined), logger: { warn: () => {}, info: () => {} } };

// Boot A: mirror the plugin's activation path (register() calls ensureKey):
// first generation must land in the credential record, not memory only.
const whA = createWebhook({ ctx: ctxCreds, cfg, router: null });
await whA.ensureKey();
const sA = await whA.status();
check("ensure key persisted to credential record", creds.map.size === 1, [...creds.map.keys()]);
const rec = creds.map.get("quantum-messenger/webhook");
check("record kind grant + hex48 key", Boolean(rec) && rec.kind === "grant" && typeof rec.payload.webhookKey === "string" && /^[0-9a-f]{48}$/.test(rec.payload.webhookKey), rec);
if (rec) {
  check("record after ensure holds the same key as status", sA.receiveUrl.includes(`key=${rec.payload.webhookKey}`), { receiveUrl: sA.receiveUrl, key: rec.payload.webhookKey });
}

// Boot B: a fresh instance (no warm memory) must reuse the persisted key.
const whB = createWebhook({ ctx: ctxCreds, cfg, router: null });
await whB.ensureKey();
const sB = await whB.status();
check("fresh instance reuses persisted key across restart", sB.receiveUrl === sA.receiveUrl, { A: sA.receiveUrl, B: sB.receiveUrl });
check("status exposes botName", typeof sB.botName === "string" && sB.botName.length > 0 && sB.mentionFilter === true, sB);

/* --------------- dual-window: 每群独立会话 + @触发 / 静默记录 -------------- */
const sessions2 = new Map(); // sessionId -> { title, turns: [] }
const stubSC = {
  async create() {
    const id = `s${sessions2.size + 1}`;
    sessions2.set(id, { title: "", turns: [] });
    return { sessionId: id, agentPreset: null };
  },
  async rename({ sessionId, title }) {
    const rec = sessions2.get(sessionId);
    if (rec) rec.title = title;
    return { sessionId, title };
  },
  async prompt({ sessionId, content }, signal) {
    const rec = sessions2.get(sessionId);
    if (!rec) throw new Error("no session");
    const text0 = Array.isArray(content) ? content.map((c) => c.text ?? "").join(" ") : "";
    rec.turns.push(text0);
    return { accepted: true };
  },
};
const ctxGroup = { get: (n) => (n === "sessionController" ? stubSC : undefined), logger: { warn: () => {}, info: () => {} } };
let botNameNow = "结算中心";
const routerG = createSessionRouter({ bridge: null, ctx: ctxGroup, getBotName: () => botNameNow });

// 1) 非@消息：静默记录 + 自动建该群会话窗口，但不触发模型不回复
let out = await routerG.converse({
  conversationId: "g_9",
  text: "大家好",
  message: { senderId: "u1", source: "webhook", messageType: "text", name: "产品群" },
});
check("group silent creates window", out && out.silent === true && out.sessionId === "s1", out);
let hist9 = store.getGroupHistory("g_9", 20);
check("group silent recorded", hist9.length === 1 && hist9[0].text === "大家好" && hist9[0].mention === false, hist9);
check("group silent did not prompt", sessions2.get("s1").turns.length === 0, sessions2.get("s1").turns);
check("group created with title", sessions2.get("s1").title === "聊天群·产品群", sessions2.get("s1").title);

// 2) @机器人名消息：该群会话被 prompt，带最近历史上下文 + 回复出口提示
out = await routerG.converse({
  conversationId: "g_9",
  text: "@结算中心 查下余额",
  message: { senderId: "u2", source: "webhook", name: "产品群" },
});
check("group mention prompts", out && out.silent === false && out.sessionId === "s1", out);
const turn1 = sessions2.get("s1").turns[0];
check(
  "group prompt carries context+mention+reply-hint",
  typeof turn1 === "string"
    && turn1.includes("g_9")
    && turn1.includes("查下余额")
    && turn1.includes("@结算中心")
    && turn1.includes("quantum_messenger_webhook_send"),
  turn1,
);
check("group mention recorded", store.getGroupHistory("g_9", 20).length === 2, store.getGroupHistory("g_9", 20));

// 3) 第二个群 → 自动建第二个独立窗口
out = await routerG.converse({
  conversationId: "g_2",
  text: "通知：明天放假",
  message: { senderId: "u3", source: "webhook", name: "行政群" },
});
check("second group new window", out && out.silent === true && out.sessionId === "s2", out);
check("two groups listed", store.listGroups().length === 2, store.listGroups());

// 4) 机器人改名后，旧名字不再触发
botNameNow = "新结算";
out = await routerG.converse({
  conversationId: "g_2",
  text: "@结算中心 还处理吗",
  message: { senderId: "u4", source: "webhook" },
});
check("renamed bot stops old @", out && out.silent === true, out);

// 5) 同群后续 @ 复用同一会话窗口
out = await routerG.converse({
  conversationId: "g_9",
  text: "@新结算 再查下",
  message: { senderId: "u5", source: "webhook" },
});
check("same group reuses window", out && out.sessionId === "s1" && out.silent === false, out);
check("group turns accumulated", sessions2.get("s1").turns.length === 2, sessions2.get("s1").turns.length);

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* keep artifacts for debugging */ }
console.log(fail ? `\n${fail} FAILURES` : "\nALL PASS");
process.exit(fail ? 1 : 0);
