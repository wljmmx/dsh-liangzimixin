/**
 * Quantum Messenger — vendored SDK loader.
 *
 * Loads the byte-identical copy of the liangzimixinPlugin SDK that TeleAgent
 * ships (standalone Node module, no Electron ABI). The SDK resolves its sibling
 * `quantum-sdk/` (WASM crypto engine + libqss.wasm) from __dirname, so the three
 * files must stay together. CJS is loaded through createRequire.
 */
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openSync, readSync, closeSync } from "node:fs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

/** Absolute path to the bundled SDK main file. */
export const SDK_INDEX_PATH = path.join(__dirname, "..", "sdk", "liangzimixinPlugin", "index.cjs");
/** Absolute path to the bundled quantum-sdk directory (WASM engine). */
export const SDK_QUANTUM_DIR = path.join(__dirname, "..", "sdk", "liangzimixinPlugin", "quantum-sdk");
/** Absolute path to the WASM quantum-crypto engine loaded by the SDK. */
export const WASM_BINARY_PATH = path.join(SDK_QUANTUM_DIR, "libqss.wasm");

let cached = null;

/**
 * Require the vendored SDK once. The `QUANTUM_SDK_DATA_DIR` env var is set by the
 * SDK itself to the bundled quantum-sdk directory in non-asar environments; we
 * pre-create it so writes (quantum.json, logs) have a real directory.
 */
export function loadSdk() {
  if (cached) return cached;
  // Validate the WASM binary BEFORE requiring the SDK. The SDK's module init
  // fires an async WebAssembly.instantiate() whose rejection is UNHANDLED and
  // un-catchable by the caller (observed: a damaged libqss.wasm — a prepended
  // 0x0A byte plus a truncated trailing byte — crashed the whole DSH host at
  // startup with "expected magic word ... found 0a 00 61 73"). Surfacing an
  // invalid engine as a normal synchronous, catchable error keeps activation
  // safe and lets bind/connect paths report a clean failure instead.
  assertSdkWasmValid();
  // The vendored SDK lives in Node's require cache, so a plugin stop/start
  // reload does NOT re-evaluate index.cjs on its own; purge the cached module
  // so every plugin activation picks up edits to the vendored SDK. Re-eval is
  // safe (it only defines classes/functions; the live instance is held by the
  // previous bridge, which is torn down when the plugin stops).
  try { delete require.cache[require.resolve(SDK_INDEX_PATH)]; } catch { /* best effort */ }
  cached = require(SDK_INDEX_PATH);
  return cached;
}

/** Wasm binaries start with the magic `\0asm` (00 61 73 6d). */
const WASM_MAGIC = Buffer.from([0x00, 0x61, 0x73, 0x6d]);

function assertSdkWasmValid() {
  const fd = openSync(WASM_BINARY_PATH, "r");
  const head = Buffer.alloc(WASM_MAGIC.length);
  try {
    readSync(fd, head, 0, head.length, 0);
  } finally {
    closeSync(fd);
  }
  if (!head.equals(WASM_MAGIC)) {
    throw new Error(
      `vendored quantum engine is corrupted: libqss.wasm has invalid wasm magic ` +
        `(${head.toString("hex") || "empty"}), expected 0061736d; refusing to load the SDK`,
    );
  }
}

/** Set the deployment environment before any engine init. */
export function setEnvironment(env) {
  const sdk = loadSdk();
  if (typeof sdk.setEnvironment === "function") sdk.setEnvironment(env);
}

/**
 * Bridge the SDK's internal logger into the DSH host logger.
 *
 * The SDK's contract (src/logger.ts):
 *   setLoggerFactory(factory)  stores `_factory`;
 *   createLogger(namespace)    resolves `_factory(namespace)` and calls
 *   `.debug(msg, ...args) / .info / .warn / .error` on the returned object.
 * So we return per-namespace logger objects whose methods forward into the DSH
 * logger. Must be set before any SDK call that logs (SDK loggers resolve lazily,
 * so this is satisfied by calling it right after loadSdk() and before the API
 * calls in prepare()).
 */
export function setLoggerFactory(logger) {
  const sdk = loadSdk();
  if (typeof sdk.setLoggerFactory !== "function") return;
  if (!logger || typeof logger.log !== "function") return;

  const makeLevel = (level) => (message, ...args) => {
    // SDK callers pass (message, extraObject) or (message, "string"). Fold object
    // args into meta; normalize the rest as an args array.
    const meta = {};
    const rest = [];
    for (const a of args) {
      if (a && typeof a === "object" && !Array.isArray(a)) Object.assign(meta, a);
      else rest.push(a);
    }
    if (rest.length) meta.args = rest;
    try {
      logger.log(level, String(message), meta);
    } catch {
      try { logger[level](String(message), meta); } catch { /* never break flow */ }
    }
  };

  sdk.setLoggerFactory((namespace) => ({
    debug: makeLevel("debug"),
    info: makeLevel("info"),
    warn: makeLevel("warn"),
    error: makeLevel("error"),
    log: makeLevel("info"),
  }));
}

/** Sanitize a secret-ish string for logs (keep first 3 / last 3 chars only). */
export function sanitize(secret) {
  if (typeof secret !== "string" || secret.length === 0) return "";
  if (secret.length <= 6) return "***";
  return `${secret.slice(0, 3)}***${secret.slice(-3)}`;
}

/**
 * One-time warm-up: create the SDK's writable/quantum data directory and load the
 * engine so QR flows and connect have everything ready on first use. Failure here
 * must never break plugin activation, so callers wrap it in try/catch.
 */
export function preload() {
  const { existsSync, mkdirSync } = require("node:fs");
  const dir = SDK_QUANTUM_DIR;
  if (!existsSync(dir)) {
    throw new Error("SDK directory missing: " + dir);
  }
  const dataRoot = process.env.QUANTUM_SDK_DATA_DIR || dir;
  const logDir = path.join(dataRoot, "log");
  for (const d of [dataRoot, logDir]) {
    try {
      mkdirSync(d, { recursive: true });
    } catch { /* best effort */ }
  }
  loadSdk();
  return { dir, dataRoot };
}
