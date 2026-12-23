/**
 * 群聊 @机器人名 检测。
 *
 * 群对接双窗口模型里，群消息必须区分「是否 @ 了机器人」：
 *   - 未 @：只静默记录到该群的历史，不触发模型、不回复；
 *   - 已 @：带群上下文灌入该群独立会话处理并回复。
 *
 * 判定优先级：
 *   1) 消息 payload 的显式 mention 标记（mention / mentioned / atMe / is_at_me …，
 *      mentionedBotName 数组/字符串等）；
 *   2) 文本中的 "@<机器人名>" 命中（支持全名、名前缀 + 少量尾部符号/括号别名，
 *      以及配置多个名字逗号/顿号分隔）。
 * 未配置机器人名时判定失败（安全默认：不触发），由上层保证始终提供解析后的名字
 * （webhook.botName / GUI 覆盖 → 绑定账号 agentName → 默认名）。
 */

/** 多个机器人名的分隔符：逗号、顿号、斜杠、竖线、分号、空白。 */
const NAME_SPLIT = /[,，、/|;；\s]+/;

/** 归一化候选名：去空白、@ 前缀、首尾包装符号，小写。 */
function cleanName(raw) {
  if (typeof raw !== "string") return "";
  return raw
    .trim()
    .replace(/^@/, "")
    .replace(/^[*_`[【\[]+|[*_`\]】\]]+$/g, "")
    .toLowerCase();
}

/** 把配置串拆成去重后的机器人名数组。 */
export function botNames(raw) {
  if (typeof raw !== "string" || !raw.trim()) return [];
  return [...new Set(raw.split(NAME_SPLIT).map(cleanName).filter(Boolean))];
}

/**
 * 单个候选 @ 片段是否命中某个机器人名。
 * 全名相等；或候选以名字开头、剩余 ≤8 字符且为「单一括号别名组（如其内
 * 任意 ≤6 字符，如 (正式版)、[别名]）」或「纯装饰标点」。
 */
export function nameMatches(candidate, name) {
  const c = cleanName(candidate);
  if (!c || !name) return false;
  if (c === name) return true;
  if (!c.startsWith(name)) return false;
  const rest = c.slice(name.length);
  if (!rest) return true;
  if (rest.length > 8) return false;
  return /^(?:[()（）\[\]【】{}｛｝*_·.\-—～~@\s]{1,8}|\([^)]{1,6}\)|（[^）]{1,6}）|\[[^\]]{1,6}\]|【[^】]{1,6}】)$/.test(rest);
}

/** 提取文本中的所有 "@提及" 候选片段（不含后续空白/标点）。 */
export function extractMentions(text) {
  if (typeof text !== "string") return [];
  const out = [];
  const re = /@([^\s@，。,;：；、!！?？）)]+)/g;
  let m;
  while ((m = re.exec(text))) out.push(m[1]);
  return out;
}

const TRUTHY_FLAG_KEYS = [
  "mention",
  "mentioned",
  "isMention",
  "isMentioned",
  "is_at_me",
  "atMe",
  "at_me",
  "mentionedBot",
  "isMentionMe",
  "atBot",
];
const NAME_LIST_FLAG_KEYS = ["mentionedBotName", "mentionedBotNames", "mentionedNames", "atBots", "atBotsName", "at_list", "mention_list", "mentionedList"];

/**
 * 判定一条群消息是否点名了机器人。
 * @param {object} input
 * @param {string} [input.text] 群消息文本
 * @param {string} [input.name] 机器人名配置串（可含多个名字）
 * @param {object} [input.flags] 从 payload 归一化出的显式 mention 标记
 * @returns {boolean}
 */
export function hasMention({ text, name, flags = {} }) {
  const names = botNames(name);
  if (names.length === 0) {
    // 未解析到名字时不触发（安全默认，避免误回），由上层保证 name 非空。
    return false;
  }
  if (flags && typeof flags === "object") {
    for (const k of TRUTHY_FLAG_KEYS) {
      const v = flags[k];
      if (v === true || v === 1 || v === "true" || v === "1") return true;
    }
    for (const k of NAME_LIST_FLAG_KEYS) {
      const v = flags[k];
      const items = Array.isArray(v) ? v : typeof v === "string" ? [v] : [];
      for (const item of items) {
        for (const name0 of names) {
          if (nameMatches(item, name0)) return true;
        }
      }
    }
  }
  for (const cand of extractMentions(text)) {
    for (const name0 of names) {
      if (nameMatches(cand, name0)) return true;
    }
  }
  return false;
}
