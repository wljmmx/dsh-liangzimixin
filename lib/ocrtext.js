/**
 * Quantum Messenger — OCR 文本清洗。
 *
 * Windows.Media.Ocr 对中文逐字加空格（如「结 算 助 手」），并把中英文之间、
 * 全角标点前后也插入空格。这些空格会导致文本匹配失败（如 @结算助手 拆成
 * @结 算 助 手 后 hasMention 只取到 @结），也会污染写入群历史的内容。
 * 本模块提供统一的清洗函数，screenwatch 注入与 inject 归一化共用。
 */

/**
 * 清洗 OCR 识别文本：
 *  - 折叠连续空白为单个空格；
 *  - 删除 @ 与后续字符之间的空格（@ 结算 → @结算）；
 *  - 删除 CJK/全角标点之间的空格；
 *  - 删除中文与 ASCII 字母/数字之间的空格（保留英文单词内部空格）。
 * 纯数字、纯英文段落不受影响（如 "Hello World" 保留空格）。
 */
export function normalizeOcrText(s) {
  if (typeof s !== "string") return s;
  return s
    .replace(/\s+/g, " ")
    .trim()
    .replace(/@\s+/g, "@")
    .replace(
      /([\u4e00-\u9fff\u3000-\u303f\uff00-\uffef])\s+(?=[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef@])/g,
      "$1",
    )
    .replace(/([A-Za-z0-9])\s+(?=[\u4e00-\u9fff@])/g, "$1")
    .replace(/([\u4e00-\u9fff])\s+(?=[A-Za-z0-9@])/g, "$1");
}