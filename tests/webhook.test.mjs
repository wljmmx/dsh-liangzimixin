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

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qmx-webhook-test-"));
process.env.DSH_HOME = tmp;

let fail = 0;
function check(name, cond, extra) {
  if (cond) console.log(`PASS ${name}`);
  else { fail++; console.error(`FAIL ${name}`, extra ?? ""); }
}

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
check("outbound text", b.msgtype === "text" && b.text.content === "hello", b);
b = buildOutboundBody("**md**", "markdown");
check("outbound md", b.msgtype === "markdown" && b.markdown.content === "**md**", b);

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
check("sendText body shape (同构)", posted.msgtype === "text" && posted.text.content === "hello channel", posted);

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

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* keep artifacts for debugging */ }
console.log(fail ? `\n${fail} FAILURES` : "\nALL PASS");
process.exit(fail ? 1 : 0);
