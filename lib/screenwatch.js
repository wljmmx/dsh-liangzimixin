/**
 * Quantum Messenger — 量子密信 PC 客户端 屏幕/窗口 监控（内网群消息接入）。
 *
 * DSH 运行于内网、收不到平台公网 webhook 回调，因此群消息改由本模块在同一台
 * Windows 上对「量子密信 PC 客户端」群聊窗口做 PrintWindow 后台截图 + WinOCR
 * 识别可见文本，识别新增的 @机器人名 消息，再经本地注入
 * （router.converse source:'local-inject'）写入 DSH 的「聊天群·X」会话作为入站；
 * 非 @ 消息仅静默记录。
 *
 * 说明与局限：
 *  - 依赖目标 PC 客户端窗口处于可见会话。标题/进程名与正文行格式随版本不同，
 *    先用 quantum_messenger_screen_capture 抓一份当前文本调校，再用
 *    quantum_messenger_screenwatch(action:'start', ...) 的
 *    titleMatch / procName / senderPrefix 配置对准。
 *  - “新消息”判定为启发式：将窗口可见文本相对上次快照「新增的行」视为新消息，
 *    并配合精确去重（同群+同发送者+同文本）避免重复注入。
 *  - OCR 方式不移动/不激活目标窗口（PrintWindow 后台渲染），不打断用户；
 *    但只有窗口停留在「聊天消息」视图且消息区可见时才能读到消息。
 */
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { hasMention } from "./mentions.js";
import { normalizeOcrText } from "./ocrtext.js";
import * as store from "./store.js";

const LOG_PREFIX = "[quantum-messenger][screenwatch]";

/**
 * dsh-ocr(RapidOCR / PP-OCRv6) 能力的探测与直调。
 *
 * 注意：dsh-ocr 插件的 runner.js 在 Windows 上 spawn python 时未设置
 * PYTHONIOENCODING，python 会按本机 ANSI 码页(GBK)向 stdout 写 JSON，
 * Node 侧按 UTF-8 解码得到 mojibake（如"结算"->"缁撶畻"）。因此这里
 * 不依赖 runner.js，而是直接定位 python 并用 PYTHONIOENCODING=utf-8
 * 直调 core/ocr.py --mode text，让 RapidOCR 把窗口截图识别成 UTF-8 文本。
 */

/** 候选 python 解释器（优先 DSH_OCR_PYTHON 显式指定，其次 DSH 运行时内置）。 */
function findOcrPython() {
  const explicit = process.env.DSH_OCR_PYTHON;
  if (explicit) return explicit;
  const pyCandidates = [];
  for (const rt of ["dsh-primary-runtime", "dsh-runtime"]) {
    const base = path.join(os.homedir(), ".dsh", "dsh-runtimes", rt, "dependencies", "python");
    pyCandidates.push(path.join(base, "bin", "python3"));
    pyCandidates.push(path.join(base, "bin", "python"));
    pyCandidates.push(path.join(base, "python.exe"));
  }
  for (const c of pyCandidates) {
    try { if (fs.existsSync(c)) return c; } catch { /* keep looking */ }
  }
  return "python3";
}

/** dsh-ocr 插件根目录（优先 node_modules 软链，其次 D 盘源码）。 */
function findOcrEngineRoot() {
  const candidates = [
    path.join(os.homedir(), ".dsh", "profiles", "desktop", "node_modules", "dsh-ocr"),
    "D:/DSHworkspace/dsh-ocr/package",
    "D:/DSHworkspace/dsh-ocr",
  ];
  for (const c of candidates) {
    try { if (fs.existsSync(path.join(c, "core", "ocr.py"))) return c; } catch { /* keep looking */ }
  }
  return null;
}

/** 截与 dumpWindowText 相同的窗口 PNG（PrintWindow 后台渲染，不激活窗口）。 */
export function captureWindowPng({ titleMatch = "", procName = "", cropFromX = 0, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const psPath = path.join(os.tmpdir(), `qm-cap-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.ps1`);
    const pngPath = psPath.replace(/\.ps1$/, ".png");
    try {
      fs.writeFileSync(psPath, "\uFEFF" + PS_CAPTURE_ONLY, "utf8");
    } catch (e) {
      reject(e);
      return;
    }
    const ps = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psPath, pngPath],
      {
        windowsHide: true,
        env: {
          ...process.env,
          QM_TITLE: String(titleMatch ?? ""),
          QM_PROC: String(procName ?? ""),
          QM_CROP: String(Number(cropFromX) || 0),
        },
      },
    );
    let out = "";
    ps.stdout.setEncoding("utf8");
    ps.stdout.on("data", (d) => { out += d; });
    const timer = setTimeout(() => {
      try { ps.kill(); } catch { /* noop */ }
      reject(new Error("capture window timed out"));
    }, Number(timeoutMs) || 15000);
    ps.on("error", (e) => { clearTimeout(timer); cleanup(); reject(e); });
    ps.on("close", (code) => {
      clearTimeout(timer);
      cleanup();
      const trimmed = out.trim();
      if (code !== 0 || !trimmed.startsWith("OK:")) {
        reject(new Error(`capture failed: ${trimmed.slice(0, 200)}`));
        return;
      }
      resolve(pngPath);
    });
    function cleanup() {
      try { fs.unlinkSync(psPath); } catch { /* noop */ }
    }
  });
}

/** 用 dsh-ocr(RapidOCR) 识别截图，返回逐行文本；引擎不可用/失败返回 null。 */
export async function ocrWithRapid({ pngPath, engineRoot, timeoutMs = 20000 } = {}) {
  if (!engineRoot || !pngPath) return null;
  const python = findOcrPython();
  const ocrPy = path.join(engineRoot, "core", "ocr.py");
  if (!fs.existsSync(ocrPy)) return null;
  const args = [ocrPy, "--input", pngPath, "--mode", "text", "--pages", "all", "--dpi", "200", "--lang", "ch", "--out-json", pngPath + ".ocr.json"];
  return await new Promise((resolve) => {
    const child = spawn(python, args, {
      windowsHide: true,
      env: {
        ...process.env,
        PYTHONIOENCODING: "utf-8",
        PYTHONPATH: [path.join(engineRoot, "core", "_boot"), process.env.PYTHONPATH].filter(Boolean).join(path.delimiter),
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* noop */ } resolve(null); }, timeoutMs);
    child.on("error", () => { clearTimeout(timer); resolve(null); });
    child.on("close", (code) => {
      clearTimeout(timer);
      try { fs.unlinkSync(pngPath); } catch { /* noop */ }
      try { fs.unlinkSync(pngPath + ".ocr.json"); } catch { /* noop */ }
      if (code !== 0) { resolve(null); return; }
      try {
        const payload = JSON.parse(stdout);
        if (!payload || payload.ok !== true) { resolve(null); return; }
        resolve((payload.pages || []).map((p) => p.text || "").join("\n"));
      } catch {
        resolve(null);
      }
    });
  });
}

/**
 * 已回复消息采用持久去重：注入成功即写入 store，重启后也不再处理。
 * OCR 逐字加空格的帧会被归一化抹平；单字错字导致的同消息多帧，
 * 由相似帧抑制（编辑距离 ≤2 且长度 ≥6）兜底，避免重复注入。
 */
/** 指纹参与比较的最长字符数（截断过长正文，只比较开头稳定部分）。 */
const FINGERPRINT_MAX_LEN = 40;

const DEFAULT_POLL_MS = 5000;
const MAX_CAPTURE_CHARS = 400_000;
const PS_TIMEOUT_MS = 15000;
const DEFAULT_GROUP_KEY = "pc-screen";
const DEFAULT_GROUP_NAME = "PC端监控";

/**
 * PowerShell PrintWindow + WinOCR：C# 内定位标题/进程名匹配且可见的最大的顶层
 * 窗口，PrintWindow(PW_RENDERFULLCONTENT) 后台渲染到位图（不置前、不打断用户），
 * 可裁剪右侧聊天区后存临时 PNG；再由 PS 用 Windows.Media.Ocr 识别，UTF-8
 * 输出每行一个识别行。
 *
 * 参数：-TitleMatch 窗口标题子串；-ProcName 进程名子串；-PngPath 临时 PNG 路径；
 *       -CropFromX 裁剪起点（0~1，0 表示不裁剪，如 0.52 只保留右 48% 聊天区）。
 */
const PS_OCR = [
  "param([string]$PngPath)",
  "$TitleMatch = $env:QM_TITLE",
  "$ProcName = $env:QM_PROC",
  "$CropFromX = [double]($env:QM_CROP)",
  "$ErrorActionPreference = 'SilentlyContinue'",
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  "Add-Type -AssemblyName System.Drawing",
  "Add-Type -AssemblyName System.Runtime.WindowsRuntime",
  "$null = [Windows.Graphics.Imaging.SoftwareBitmap,Windows.Graphics.Imaging,ContentType=WindowsRuntime]",
  "$null = [Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]",
  "$null = [Windows.Globalization.Language,Windows.Globalization,ContentType=WindowsRuntime]",
  "$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]",
  "function Await($op, $t) { $task = $asTaskGeneric.MakeGenericMethod($t).Invoke($null, @($op)); $task.GetAwaiter().GetResult() }",
  "function OcrPng {",
  "  param([string]$path)",
  "  $b = [System.Drawing.Bitmap]::new($path)",
  "  if (-not $b) { return '' }",
  "  $r = New-Object System.Drawing.Rectangle(0,0,$b.Width,$b.Height)",
  "  $d = $b.LockBits($r, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)",
  "  $bytes = New-Object byte[] ($d.Stride * $b.Height)",
  "  [System.Runtime.InteropServices.Marshal]::Copy($d.Scan0, $bytes, 0, $bytes.Length)",
  "  $b.UnlockBits($d)",
  "  $buf = [System.Runtime.InteropServices.WindowsRuntime.WindowsRuntimeBufferExtensions]::AsBuffer($bytes, 0, $bytes.Length)",
  "  $sb = [Windows.Graphics.Imaging.SoftwareBitmap]::CreateCopyFromBuffer($buf, [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8, $b.Width, $b.Height, [Windows.Graphics.Imaging.BitmapAlphaMode]::Ignore)",
  "  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage((New-Object Windows.Globalization.Language 'zh-Hans-CN'))",
  "  if (-not $engine) { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages() }",
  "  if (-not $engine) { $b.Dispose(); return '' }",
  "  $res = Await ($engine.RecognizeAsync($sb)) ([Windows.Media.Ocr.OcrResult])",
  "  $o = New-Object System.Text.StringBuilder",
  "  foreach ($line in $res.Lines) { $t = $line.Text.Trim(); if ($t.Length -gt 0) { [void]$o.AppendLine($t) } }",
  "  $b.Dispose(); return $o.ToString()",
  "}",
  "$srcCap = @\"",
  "using System; using System.Runtime.InteropServices; using System.Text; using System.Collections.Generic;",
  "public static class QwOcr {",
  "  public delegate bool EnumProc(IntPtr h, IntPtr l);",
  "  [DllImport(\"user32.dll\")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);",
  "  [DllImport(\"user32.dll\", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);",
  "  [DllImport(\"user32.dll\")] public static extern bool IsWindowVisible(IntPtr h);",
  "  [DllImport(\"user32.dll\")] public static extern bool GetWindowRect(IntPtr h, out RECT r);",
  "  [DllImport(\"user32.dll\")] public static extern int PrintWindow(IntPtr h, IntPtr hdc, uint f);",
  "  [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);",
  "  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L,T,R,B; public int W{get{return R-L;}} public int H{get{return B-T;}} }",
  "  public static string TitleOf(IntPtr h){ var sb=new StringBuilder(512); GetWindowText(h,sb,512); return sb.ToString(); }",
  "  public static string ProcOf(IntPtr h){ uint pid; GetWindowThreadProcessId(h, out pid); try { return System.Diagnostics.Process.GetProcessById((int)pid).ProcessName; } catch { return string.Empty; } }",
  "  public static IntPtr FindLargest(string titleKw, string procKw) {",
  "    var list = new List<IntPtr>();",
  "    EnumWindows((h,l) => { var t=new StringBuilder(512); if (GetWindowText(h,t,512)>0 && IsWindowVisible(h)) list.Add(h); return true; }, IntPtr.Zero);",
  "    IntPtr best = IntPtr.Zero; long bestArea = 0;",
  "    foreach (var h in list) {",
  "      var s = TitleOf(h);",
  "      bool ok = (!string.IsNullOrEmpty(titleKw) && s.IndexOf(titleKw, StringComparison.OrdinalIgnoreCase) >= 0)",
  "              || (!string.IsNullOrEmpty(procKw) && ProcOf(h).IndexOf(procKw, StringComparison.OrdinalIgnoreCase) >= 0);",
  "      if (ok) { var r = new RECT(); GetWindowRect(h, out r); long a = (long)r.W * r.H; if (a > bestArea) { bestArea = a; best = h; } }",
  "    }",
  "    return best;",
  "  }",
  "  public static string CaptureTo(IntPtr h, string png, double crop) {",
  "    RECT r; if (!GetWindowRect(h, out r) || r.W <= 0 || r.H <= 0) return \"ERR:no-rect\";",
  "    using (var bmp = new System.Drawing.Bitmap(r.W, r.H)) {",
  "      using (var g = System.Drawing.Graphics.FromImage(bmp)) {",
  "        var hdc = g.GetHdc();",
  "        int ok = PrintWindow(h, hdc, 2);",
  "        if (ok == 0) ok = PrintWindow(h, hdc, 0);",
  "        g.ReleaseHdc(hdc);",
  "        if (crop > 0.0 && crop < 1.0) {",
  "          int cw = (int)(r.W * (1.0 - crop));",
  "          if (cw > 0) {",
  "            using (var cb = new System.Drawing.Bitmap(cw, r.H)) {",
  "              using (var g2 = System.Drawing.Graphics.FromImage(cb)) {",
  "                g2.DrawImage(bmp, new System.Drawing.Rectangle(0,0,cw,r.H), new System.Drawing.Rectangle((int)(r.W*crop),0,cw,r.H), System.Drawing.GraphicsUnit.Pixel);",
  "              }",
  "              cb.Save(png, System.Drawing.Imaging.ImageFormat.Png);",
  "            }",
  "            return \"OK:\" + cw + \"x\" + r.H;",
  "          }",
  "        }",
  "        bmp.Save(png, System.Drawing.Imaging.ImageFormat.Png);",
  "        return \"OK:\" + r.W + \"x\" + r.H;",
  "      }",
  "    }",
  "  }",
  "}",
  '"@',
  'Add-Type -TypeDefinition $srcCap -ReferencedAssemblies System.Drawing',
  "",
  "$h = [QwOcr]::FindLargest($TitleMatch, $ProcName)",
  "if ($h -eq [IntPtr]::Zero) { Write-Output ''; exit }",
  "$st = [QwOcr]::CaptureTo($h, $PngPath, $CropFromX)",
  "$lines = OcrPng $PngPath",
  "if ($lines) { Write-Output $lines }",
].join("\n");

/**
 * 截图-only 的 PowerShell 脚本（PrintWindow 出图，不做 OCR）。
 * 供 dsh-ocr(RapidOCR) 作为输入帧使用：先自己抓屏得到 PNG，
 * 再把 PNG 交给 rapidocr/ocr.py 识别。
 *
 * 复用 PS_OCR 中的窗口查找与截图 C# 部分（索引 32..84 即 $srcCap 定义与
 * Add-Type），省去 Windows.Media.Ocr 加载与识别，避免维护两份 C# 截图逻辑。
 */
const PS_CAPTURE_ONLY = [
  ...PS_OCR.slice(0, 7), // param + env + $ErrorActionPreference + Console 编码 + System.Drawing
  ...PS_OCR.slice(32, 85), // $srcCap = @" ... "@  + Add-Type -TypeDefinition
  "",
  "$h = [QwOcr]::FindLargest($TitleMatch, $ProcName)",
  "if ($h -eq [IntPtr]::Zero) { Write-Output ''; exit }",
  "$st = [QwOcr]::CaptureTo($h, $PngPath, $CropFromX)",
  "Write-Output $st",
].join("\n");

/** 行归一化：去所有空白 + 小写，用于 OCR 噪声下的稳定去重。 */
function norm(line) {
  return String(line || "").replace(/\s+/g, "").toLowerCase();
}

/**
 * OCR 容错 @提及检测：OCR 会把中文逐字加空格且偶发单字错字（如 篡→算）。
 * 先压缩空白，再对 @ 候选与机器人名做 相等/前缀/编辑距离(≤1) 匹配。
 * @param {string} text 原始 OCR 行
 * @param {string} name 机器人名配置串
 */
export function ocrMentionMatch(text, name) {
  if (!text || typeof text !== "string") return false;
  const compact = text.replace(/\s+/g, "");
  const candidates = [];
  const re = /@([^\s@，。,;：；、!！?？）)]+)/g;
  let m;
  while ((m = re.exec(compact))) candidates.push(m[1].toLowerCase());
  if (candidates.length === 0) return false;
  const names = String(name || "")
    .split(/[,，、/|;；\s]+/)
    .map((n) => n.trim().replace(/^@/, "").toLowerCase())
    .filter(Boolean);
  if (names.length === 0) return false;
  const editDist = (a, b) => {
    const dp = Array.from({ length: a.length + 1 }, (_, i) => [i]);
    for (let j = 0; j <= b.length; j++) dp[0][j] = j;
    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= b.length; j++) {
        dp[i][j] = Math.min(
          dp[i - 1][j] + 1,
          dp[i][j - 1] + 1,
          dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
        );
      }
    }
    return dp[a.length][b.length];
  };
  // OCR 常见尾缀，匹配前剥离；允许 1~2 字 OCR 错字的模糊命中。
  const stripSuffix = (s) => s.replace(/(?:助手机器人|机器人|助手|bot)$/i, "");
  // 字符重叠数：两个短串共有的字符数，用来在编辑距离超限时兜底
  // （OCR 会把某字整个读错，如 结→陌 / 助羊→助手，重叠数仍高）。
  const overlap = (a, b) => {
    const set = new Set(a);
    let c = 0;
    for (const ch of b) if (set.has(ch)) c++;
    return c;
  };
  for (const cand of candidates) {
    if (cand.length < 2) continue; // 纯 UI 提示（如 "@ X"）不可能是点名
    for (const n of names) {
      if (cand === n) return true;
      // OCR 逐字加空格会把 @机器人名 与正文连成一串（如
      // 「@结算助手定时轮询验证」）；@后开头连续串与机器人名
      // 相等或 ≤2 字 OCR 错字即视为点名，不限制正文长度；
      // 若名字前 3 字开头命中（处理缺字，如「结算手…」）也算。
      if (cand.length >= n.length) {
        const prefix = cand.slice(0, n.length);
        if (cand.startsWith(n) || (n.length >= 2 && editDist(prefix, n) <= 2)) return true;
      } else if (n.startsWith(cand) && n.length - cand.length <= 3) {
        return true; // 候选是名字的前缀（OCR 截断缺失）
      }
      if (n.length >= 3 && cand.startsWith(n.slice(0, 3))) return true;
      if (n.length >= 3 && cand.slice(0, 3) === n.slice(0, 3)) return true;
      if (cand.includes(n) && cand.length - n.length <= 8) return true;
      // 编辑距离兜底：整体接近（长度差 ≤2 且错字 ≤2）
      if (Math.abs(cand.length - n.length) <= 2 && cand.length >= 3 && editDist(cand, n) <= 2) return true;
      // 字符重叠兜底：@后前 4 字与名字 ≥3 字相同（结→陌这类整字读错）
      if (cand.length >= 4 && overlap(cand.slice(0, 4), n) >= 3) return true;
      const base = stripSuffix(cand);
      if (base.length >= 3 && base !== cand && editDist(base.slice(0, n.length + 1), n) <= 2) return true;
    }
  }
  return false;
}

/**
 * 运行 PowerShell PrintWindow + OCR，返回匹配窗口聊天区可见文本。
 * 无匹配窗口返回空串；异常抛错。
 * @param {object} opt { titleMatch, procName, cropFromX, timeoutMs }
 */
export function dumpWindowText({ titleMatch = "", procName = "", cropFromX = 0, timeoutMs = PS_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const psPath = path.join(os.tmpdir(), `qm-sw-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.ps1`);
    const pngPath = psPath.replace(/\.ps1$/, ".png");
    try {
      fs.writeFileSync(psPath, "\uFEFF" + PS_OCR, "utf8");
    } catch (e) {
      reject(e);
      return;
    }
    const ps = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psPath, pngPath],
      {
        windowsHide: true,
        env: {
          ...process.env,
          QM_TITLE: String(titleMatch ?? ""),
          QM_PROC: String(procName ?? ""),
          QM_CROP: String(Number(cropFromX) || 0),
        },
      },
    );
    let out = "";
    let err = "";
    ps.stdout.setEncoding("utf8");
    ps.stdout.on("data", (d) => { out += d; });
    ps.stderr.on("data", (d) => { err += d; });
    const timer = setTimeout(() => {
      try { ps.kill(); } catch { /* noop */ }
      reject(new Error("window capture timed out"));
    }, Number(timeoutMs) || PS_TIMEOUT_MS);
    ps.on("error", (e) => { clearTimeout(timer); cleanup(); reject(e); });
    ps.on("close", (code) => {
      clearTimeout(timer);
      cleanup();
      resolve(out.trim());
    });
    function cleanup() {
      try { fs.unlinkSync(psPath); } catch { /* noop */ }
      try { fs.unlinkSync(pngPath); } catch { /* noop */ }
    }
  });
}

/** 把快照文本拆成候选消息行（去空白折叠、空行）。 */
export function splitLines(text) {
  if (typeof text !== "string" || !text) return [];
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter((l) => l.length > 0 && l.length <= 2000);
}

/**
 * 某行是否像一条聊天消息；点名机器人时一定认可，否则按发送人冒号分隔启发式。
 * @param {object} opt { line, botName, requireMention, senderPrefix }
 */
export function looksLikeMessage({ line, botName = "", requireMention = false, senderPrefix = "" }) {
  if (typeof line !== "string" || !line) return false;
  const mentioned = hasMention({ text: line, name: botName });
  // OCR 会把中文逐字加空格（如「结 算 能 力」），压缩空白后再查一次 @提及。
  if (!mentioned && botName) {
    const compact = String(line).replace(/\s+/g, "");
    if (compact !== line && (hasMention({ text: compact, name: botName }) || ocrMentionMatch(line, botName))) return true;
  }
  if (mentioned) return true;
  if (requireMention) return false; // 点名之外不注入
  if (line.includes("@")) return false; // 有 @ 但没点到机器人 → 忽略
  // 无点名：仅认"发送人：正文"形状且正文较短，视为静默记录候选。
  // OCR 会把窗口里的群名/时间戳（如「结算能力中心ＡＩ测试(7) 14:20」）误拼成
  // "大段文字:数字" 的行，这类 UI 噪声必须过滤，不能当作谁发了什么。
  const colon = String(senderPrefix || "");
  const body = colon && line.startsWith(colon) ? line.slice(colon.length) : line;
  const colonIndex = Math.max(body.indexOf("："), body.indexOf(":"));
  if (colonIndex <= 0) return false; // 无冒号：连发送人分隔都没有，不是消息行
  const senderName = body.slice(0, colonIndex).trim();
  const content = body.slice(colonIndex + 1).trim();
  // 发送人过长（OCR 把一串 UI 文本都吞进冒号前）→ 不是人名，拒绝
  if (senderName.length > 24) return false;
  // 正文为空、或仅是 1~4 位纯数字 / 时间尾巴（"20"、"05"、"9:10"）→ UI 噪声
  if (!content) return false;
  if (/^\d{1,4}$/.test(content)) return false;
  if (/^\d{1,2}[:：]\d{1,2}$/.test(content)) return false;
  return body.length <= 240;
}

/**
 * 普通聊天行与 UI 噪声（纯时间戳/横线分隔/空态占位）判别：
 * OCR 会把时间"17:30"拆成"17 ： 30"，把分隔线读成"--------"。
 * 这类行若当作普通消息静默记录会污染群历史（大量时间戳噪音），
 * 因此非 @ 消息注入前先用本函数过滤掉纯时间/纯符号行。
 */
function looksLikeTimeNoise(line) {
  if (typeof line !== "string" || !line.trim()) return true;
  const compact = line.replace(/\s+/g, "");
  // 纯时间戳：17:30 / 17 ： 30 / 08:05:12
  if (/^(\d{1,2})[：:]\d{2}([：:]\d{2})?$/.test(compact)) return true;
  // 纯横线/点线分隔行（长度≥3）
  if (/^[-—–_·.…\s]{3,}$/.test(compact)) return true;
  // 无字母数字的纯符号残留
  if (/^[^\p{L}\p{N}]+$/u.test(compact) && compact.length >= 2) return true;
  return false;
}

/**
 * 计算 OCR 行的去重指纹：去空白小写后截取前 N 字符。
 * OCR 逐字加空格会被抹平；偶发的单字错字不影响前面稳定前缀，
 * 因此「同一条消息的不同错字帧」共享同一指纹，避免重复注入；
 * 而真正的新消息（预览文本变化）会得到新指纹，从而再次触发。
 */
function ocrFingerprint(line) {
  return norm(line).slice(0, FINGERPRINT_MAX_LEN);
}

/** 编辑距离（Levenshtein），用于相似帧抑制：判断某条 OCR 帧是否只是
 *  已回复消息的错字变体（而不是真正的新消息）。 */
function editDistance(a, b) {
  const m = a.length, n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = cur;
  }
  return prev[n];
}

/** 从一行中解析发送者（senderPrefix 优先，否则冒号前当作发送者）。 */
export function parseSender(line, senderPrefix = "") {
  let rest = line;
  if (senderPrefix && rest.startsWith(senderPrefix)) rest = rest.slice(senderPrefix.length);
  const colon = rest.search(/[：:]/);
  // 冒号前的部分若是普通消息应有合理的发送人特征：短（≤16 字符）且不以
  // "群名 (编号) 时间"这类 OCR 时间戳尾巴结尾（群名+时间会拼成
  // 「结算能力中心ＡＩ测试(7) 14」，此时冒号前 14 只是分钟）。回退为通用占位。
  if (colon > 0) {
    const sender = rest.slice(0, colon).trim();
    if (sender && sender.length <= 16 && !/\d\s*$/.test(sender)) return sender;
  }
  return "PC端";
}

/** 从一行中剥离发送者前缀/冒号，返回正文。 */
export function stripSender(line, senderPrefix = "") {
  let rest = line;
  if (senderPrefix && rest.startsWith(senderPrefix)) rest = rest.slice(senderPrefix.length);
  const colon = rest.search(/[：:]/);
  if (colon >= 0) rest = rest.slice(colon + 1).trim();
  return rest;
}

/**
 * 创建屏幕监控器。
 * @param {object} opts { ctx, inject, webhook }
 * @returns monitor: { start, stop, status, capture }
 */
export function createScreenWatch({ ctx, inject, webhook }) {
  const log = (m, meta) => { try { ctx.logger?.info(m, meta); } catch { /* noop */ } };
  const warn = (m, meta) => { try { ctx.logger?.warn(m, meta); } catch { /* noop */ } };

  let running = false;
  let stopped = true;
  let timer = null;
  let lastRunAt = null;
  let lastError = null;
  let cfg = {};
  const stats = { captures: 0, injected: 0, silent: 0, newLines: 0 };
  // 已处理消息指纹（持久化）：只有注入成功后才写入，
  // 重启后从状态文件恢复，保证“已回复的绝不重复处理”。
  const seen = new Set(store.getScreenwatchSeen());
  const seenTimes = new Map(); // fp -> 最近一次注入时间戳，用于相似帧抑制
  // 相似帧抑制：OCR 错字漂移会使同一真实消息产生多个不同指纹。
  // 用与已处置指纹的最小编辑距离做兜底，避免同一消息的不同错字帧重复注入。
  const SIMILAR_EDIT_DIST = 2;
  const SIMILAR_MIN_LEN = 6;

  function botName() {
    try { return typeof webhook?.getBotName === "function" ? (webhook.getBotName() || "") : ""; } catch { return ""; }
  }

  async function injectKey() {
    try {
      if (typeof inject?.ensureKey === "function") await inject.ensureKey();
      return typeof inject?.getKey === "function" ? await inject.getKey() : "";
    } catch (err) {
      lastError = String(err?.message || err);
      return "";
    }
  }

  async function runOnce() {
    lastRunAt = new Date().toISOString();
    stats.captures += 1;
    let text = "";
    try {
      // 优先 dsh-ocr (RapidOCR) 识别；不可用/失败时回退 Windows.Media.Ocr。
      const engineRoot = findOcrEngineRoot();
      if (engineRoot) {
        try {
          const pngPath = await captureWindowPng({ titleMatch: cfg.titleMatch, procName: cfg.procName, cropFromX: cfg.cropFromX });
          const rapidText = await ocrWithRapid({ pngPath, engineRoot });
          if (rapidText !== null) { text = rapidText; }
        } catch { /* 截图阶段失败 → 回退 */ }
      }
      if (text === "" || text === null) {
        text = await dumpWindowText({ titleMatch: cfg.titleMatch, procName: cfg.procName, cropFromX: cfg.cropFromX });
      }
    } catch (err) {
      lastError = String(err?.message || err);
      warn(`${LOG_PREFIX} capture failed`, { error: lastError });
      return { ok: false, error: lastError, captured: 0 };
    }
    if (!text) return { ok: true, idle: true, captured: 0 };
    const lines = splitLines(text);
    const key = await injectKey();
    if (!key) {
      lastError = "本地注入 key 不可用，跳过本轮";
      return { ok: false, error: lastError, captured: lines.length };
    }
    const name = botName() || "";
    let injected = 0;
    let silent = 0;
    let newLines = 0;
    const now = Date.now();
    // seen 是「已回复过」的持久记忆，不做时间淘汰；
    // 仅在超过容量上限时按最旧顺序淘汰，防止内存/状态文件无限膨胀。
    if (seen.size > store.SCREENWATCH_MAX_SEEN) {
      const overflow = seen.size - store.SCREENWATCH_MAX_SEEN;
      const toDelete = [...seenTimes.keys()].slice(0, overflow);
      for (const fp of toDelete) { seen.delete(fp); seenTimes.delete(fp); }
    }
    for (const line of lines) {
      // @了机器人 → 需注入并触发回复（isMention）
      const isMention = looksLikeMessage({ line, botName: name, requireMention: true, senderPrefix: cfg.senderPrefix });
      // 普通聊天行（发送人：正文形状）→ 注入但仅静默记录进群历史，不触发回复。
      // 仅当 GUI 开启 recordNonMention（默认开）才保留；纯时间戳等 UI 噪声不注入。
      const recordNon = cfg.recordNonMention !== false;
      const isChatLine = !isMention && recordNon &&
        looksLikeMessage({ line, botName: name, requireMention: false, senderPrefix: cfg.senderPrefix }) &&
        !looksLikeTimeNoise(line);
      // 非候选行（UI 噪声）不参与去重，也不注入
      if (!isMention && !isChatLine) continue;
      const fp = ocrFingerprint(line);
      // 已回复过的消息指纹 → 跳过（每次 OCR 帧文本如果与历史完全相同则不再处理）
      if (seen.has(fp)) continue;
      // 相似帧抑制：OCR 错字漂移会使同一真实消息产生多个不同指纹。
      // 若与任一已回复指纹编辑距离很小（且长度够长），视为同一消息的错字变体，
      // 不重复注入。长度过短时不做抑制，避免把不同短消息误判为同一消息。
      if (fp.length >= SIMILAR_MIN_LEN) {
        let tooSimilar = false;
        for (const existing of seen) {
          if (Math.abs(existing.length - fp.length) > 2) continue;
          if (editDistance(existing, fp) <= SIMILAR_EDIT_DIST) {
            tooSimilar = true;
            break;
          }
        }
        if (tooSimilar) { seenTimes.set(fp, now); continue; }
      }
      newLines += 1;
      // OCR 会给中文逐字加空格（如「结 算 助 手」），注入前清洗：
      // 1) 避免文本匹配失败/记录脏数据；2) 即使清洗后仍有残缺错字，
      //    也通过显式 mention 标记保证触发该群会话回复。
      const body = normalizeOcrText(stripSender(line, cfg.senderPrefix));
      if (!body) continue;
      const payload = {
        groupId: cfg.groupKey || DEFAULT_GROUP_KEY,
        groupName: cfg.groupName || DEFAULT_GROUP_NAME,
        senderId: parseSender(line, cfg.senderPrefix),
        text: body,
        // OCR 已判定 @机器人 → 触发会话（mention=true）；
        // 普通聊天行（发送人：正文）→ 仅静默记录进群历史（mention=false）。
        mention: isMention ? true : false,
      };
      try {
        const r = await inject.handleRequest({ query: { key }, body: payload });
        if (r?.ok) {
          if (r.silent) silent += 1; else injected += 1;
          // 注入成功 → 记入持久去重集合，重启后也不会重复处理。
          seen.add(fp);
          seenTimes.set(fp, now);
          store.appendScreenwatchSeen(fp);
        }
      } catch (err) {
        warn(`${LOG_PREFIX} inject rejected`, { error: String(err?.message || err) });
      }
    }
    log(`${LOG_PREFIX} tick done`, { newLines, silent, injected });
    stats.injected += injected;
    stats.silent += silent;
    stats.newLines += newLines;
    return { ok: true, captured: lines.length, newLines, silent, injected };
  }

  function start(opts = {}) {
    if (running) return { running: true };
    cfg = { ...opts };
    running = true;
    const interval = Math.max(Number(opts.pollIntervalMs) || DEFAULT_POLL_MS, 500);
    const loop = async () => {
      if (!running) return;
      try { await runOnce(); } catch (err) { lastError = String(err?.message || err); }
      if (running) timer = setTimeout(loop, interval);
    };
    timer = setTimeout(loop, 0);
    return { running: true, interval };
  }

  function stop() {
    running = false;
    if (timer) { clearTimeout(timer); timer = null; }
    return { running: false };
  }

  /**
   * 运行时切换「非 @ 消息静默入历史」开关（不重启监控）。
   * @param {boolean} enabled
   * @returns {boolean} 实际生效值
   */
  function setRecordNonMention(enabled) {
    cfg.recordNonMention = enabled !== false;
    return cfg.recordNonMention;
  }

  async function capture(opts = {}) {
    let text = null;
    const engineRoot = findOcrEngineRoot();
    if (engineRoot) {
      try {
        const pngPath = await captureWindowPng({ titleMatch: opts.titleMatch, procName: opts.procName, cropFromX: opts.cropFromX });
        text = await ocrWithRapid({ pngPath, engineRoot });
      } catch { /* fallthrough */ }
    }
    if (text === null) {
      text = await dumpWindowText({ titleMatch: opts.titleMatch, procName: opts.procName, cropFromX: opts.cropFromX });
    }
    const lines = splitLines(text);
    const bot = botName();
    // 优先展示 @机器人候选行；其余按「发送人冒号」启发式（时间戳等短 UI 行
    // 无冒号正文会被剔除，因为 looksLikeMessage requireMention=false 要求
    // 冒号形状且正文 ≤240 字符——"17 ： 30" 无冒号正文，不误报进 noticed）。
    const noticed = lines.filter((l) => looksLikeMessage({ line: l, botName: bot, requireMention: false }));
    return { text, lines, noticed };
  }

  function status(opts = {}) {
    const raw = {
      running,
      lastRunAt,
      lastError,
      botName: botName(),
      stats: { ...stats },
      seenSize: seen.size,
      config: {
        pollIntervalMs: Number(cfg.pollIntervalMs) || DEFAULT_POLL_MS,
        titleMatch: cfg.titleMatch || "",
        procName: cfg.procName || "",
        cropFromX: Number(cfg.cropFromX) || 0,
        requireMention: cfg.requireMention !== false,
        recordNonMention: cfg.recordNonMention !== false,
        groupKey: cfg.groupKey || DEFAULT_GROUP_KEY,
        groupName: cfg.groupName || DEFAULT_GROUP_NAME,
      },
    };
    // 交付给外部工具层的必须是纯 JSON 数据（DSH 做 lossless 校验，
    // 内部引用/非标准类型会导致序列化往返不一致）。白名单 + 深拷贝。
    return sanitizeJson(raw);
  }

  return { start, stop, status, capture, setRecordNonMention };
}

/**
 * 把任意值收敛为纯 JSON（移除 undefined/NaN/Infinity/函数，
 * 普通对象与数组递归处理），保证 JSON.stringify→parse 往返无损。
 */
function sanitizeJson(value) {
  if (value === null || value === undefined) return value === undefined ? null : value;
  const t = typeof value;
  if (t === "number") return Number.isFinite(value) ? value : null;
  if (t === "string" || t === "boolean") return value;
  if (Array.isArray(value)) return value.map(sanitizeJson);
  if (t === "object") {
    const out = {};
    for (const k of Object.keys(value)) out[k] = sanitizeJson(value[k]);
    return out;
  }
  return null;
}
