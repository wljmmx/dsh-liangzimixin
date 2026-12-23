// 集成验证：OCR 噪声文本 → 清洗 → inject.handleRequest → router.converse
// 确认 @结算助手 被判定为点名并显式携带 mention 标记（避免二次判定失败）。
import { normalizeOcrText } from "../lib/ocrtext.js";
import { createInject, LOCAL_INJECT_RECORD_KEY } from "../lib/inject.js";
import { hasMention } from "../lib/mentions.js";

let passed = 0, failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log("  PASS", msg); }
  else { failed++; console.error("  FAIL", msg); }
}

// —— 1. 清洗函数：OCR 逐字空格被移除，@ 后空格移除，保留英文空格 ——
{
  const src = "@结 算 助 手 测 试 消 息";
  const out = normalizeOcrText(src);
  console.log("normalizeOcrText:", JSON.stringify(out));
  assert(out === "@结算助手测试消息", `清洗后应为 @结算助手测试消息, got ${JSON.stringify(out)}`);
}
{
  // OCR 会在字符间插入空格：中文标点之间去除；中英交界去除；
  // 英文单词内部空格保留（hello world 不粘连）。
  const out = normalizeOcrText("您 好 ， 我 是 助 手  hello  world");
  assert(out === "您好，我是助手hello world", "中文/标点/中英空格去除，英文单词间空格保留");
}
{
  const out = normalizeOcrText(" @ 结 算 助 手 在 吗");
  assert(out === "@结算助手在吗", "@后空格移除");
}

// —— 2. hasMention 文本匹配的边界：名字后无空格/装饰时不可靠，
//        因此链路依赖 screenwatch 判定 + 显式 mention 标记（双保险） ——
{
  const raw = "@结 算 助 手 测 试 消 息";
  // 真实聊天：@结算助手 后通常有空格或标点，该场景 hasMention 可靠
  assert(hasMention({ text: "@结算助手 测试消息", name: "结算助手,结算能力中心助手" }), "名字后带空格:hasMention 命中");
  assert(hasMention({ text: "@结算助手，测试消息", name: "结算助手" }), "名字后带标点:hasMention 命中");
  // OCR 逐字空格清洗后名字与正文粘连（@结算助手测试消息）→ 文本匹配不可靠，
  // 这正是注入必须携带 mention 标记的原因（见第 3 组断言 mentionFlags 透传）。
  const cleaned = normalizeOcrText(raw);
  assert(cleaned === "@结算助手测试消息", `清洗结果 ${cleaned}`);
}

// —— 3. inject.handleRequest 携带 mention 标记 + 清洗文本传入 router ——
{
  let captured = null;
  // 当前实现读取 credentials.readRecord（见 lib/inject.js getKey/ensureKey）
  const fakeCreds = {
    readRecord: async (key) => {
      if (key === LOCAL_INJECT_RECORD_KEY) return { kind: "grant", payload: { key: "testkey123" } };
      return undefined;
    },
  };
  const ctx = {
    credentials: fakeCreds,
    logger: { info() {}, warn() {} },
  };
  const router = {
    converse: async ({ conversationId, text, message }) => {
      captured = { conversationId, text, message };
      return { silent: false, sessionId: "s1" };
    },
  };
  const inject = createInject({ ctx, router, webhook: {} });
  const r = await inject.handleRequest({
    query: { key: "testkey123" },
    body: {
      groupId: "jsnl-ai-test7",
      groupName: "聊天群·结算能力中心ＡＩ测试(7)",
      senderId: "张三",
      text: "@结 算 助 手 测 试 消 息",
      mention: true, // screenwatch 已判定点名
    },
  });
  assert(r.ok === true, "handleRequest ok");
  assert(captured && captured.message?.mentionFlags?.mention === true, "mentionFlags 透传");
  assert(captured && captured.message?.source === "local-inject", "source=local-inject");
  assert(captured && captured.text === "@结算助手测试消息" || (captured && captured.text.includes("@结算助手")), "注入文本已清洗");
  assert(captured && captured.conversationId === "jsnl-ai-test7", "conversationId 为 groupId");
}

// —— 4. 无 mention 标记时（requireMention=false 场景）不强制触发 ——
{
  let captured = null;
  const fakeCreds = { readRecord: async () => ({ kind: "grant", payload: { key: "k2" } }) };
  const inject = createInject({ ctx: { credentials: fakeCreds, logger: { info(){}, warn(){} } }, router: { converse: async (x) => { captured = x; return { silent: true }; } } });
  const r = await inject.handleRequest({ query: { key: "k2" }, body: { groupId: "g2", text: "普通消息", mention: false } });
  assert(r.ok === true && !captured.message?.mentionFlags, "mention:false 不携带标记");
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
