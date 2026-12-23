/**
 * Quantum Messenger — HTTP+HTTPS dual-mode relay (plugin service).
 *
 * DSH core binds only 127.0.0.1:<port>. To let the IM platform's webhook
 * callback reach the plugin's receive route over both http:// and https:// on a
 * non-loopback address (e.g. 203.0.113.10:1540), this module runs an in-process
 * relay inside the plugin process that transparently pipes bytes to DSH's own
 * listener:
 *
 *   - one raw net.Server sniffs the first byte in paused mode;
 *   - 0x16 (TLS ClientHello) -> the raw socket is handed to a real https.Server
 *     (armed on an ephemeral port) which terminates TLS; the decrypted stream is
 *     forwarded raw to DSH;
 *   - anything else (plain HTTP) -> forwarded raw to DSH.
 *
 * It starts as part of the plugin lifecycle (plugin startup = relay start,
 * inside the webServer inject) and stops on plugin teardown. Certificate/key
 * paths are resolved from `relay.*` config (or default to
 * ~/.dsh/quantum-messenger/relay-key.pem + relay-cert.pem).
 *
 * Target resolution: when `relay.targetPort` config is >0 it is used verbatim
 * with `relay.target`; otherwise the live DSH origin is resolved at start time
 * through the `getTarget` resolver (index.js feeds it from the webServer
 * service), so the relay always follows the current DSH web port.
 */
import net from "node:net";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import * as store from "./store.js";

const LOG_PREFIX = "[quantum-messenger][relay]";

/** Default location for the relay TLS key/cert (plugin data dir). */
export function defaultRelayPaths() {
  const dir = store.stateDir();
  return {
    keyPath: path.join(dir, "relay-key.pem"),
    certPath: path.join(dir, "relay-cert.pem"),
  };
}

/**
 * Create the relay service.
 *   cfg.relay.*  drives enabled/host/port/target/targetPort/keyPath/certPath.
 *   getTarget()  optional resolver returning { target, targetPort } for the live
 *                DSH origin; used when relay.targetPort is not set (>0).
 * Returns { start, stop, status } — start() is idempotent and safe to retry.
 */
export function createRelay({ cfg, log, warn, getTarget }) {
  const rc = cfg.relay || {};
  let rawServer = null;
  let httpsServer = null;
  let lastError = null;
  let starting = null;

  function resolveTarget() {
    if (Number.isFinite(Number(rc.targetPort)) && Number(rc.targetPort) > 0) {
      return { target: rc.target || "127.0.0.1", targetPort: Number(rc.targetPort), auto: false };
    }
    try {
      const auto = typeof getTarget === "function" ? getTarget() : null;
      if (
        auto &&
        auto.target &&
        Number.isFinite(Number(auto.targetPort)) &&
        Number(auto.targetPort) > 0
      ) {
        return { target: auto.target, targetPort: Number(auto.targetPort), auto: true };
      }
    } catch {
      /* noop */
    }
    return null;
  }

  /** Transparent byte pipe: clientSock <-> DSH (target:targetPort). */
  function link(clientSock, target, targetPort) {
    let up = null;
    let closed = false;
    const pending = [];
    const destroy = () => {
      closed = true;
      try {
        clientSock.destroy();
      } catch {
        /* noop */
      }
      try {
        if (up) up.destroy();
      } catch {
        /* noop */
      }
    };
    clientSock.on("error", destroy);
    clientSock.on("data", (d) => {
      if (up && up.writable) {
        try {
          up.write(d);
        } catch {
          /* noop */
        }
      } else {
        pending.push(d);
      }
    });
    clientSock.on("end", () => {
      try {
        if (up && up.writable) up.end();
      } catch {
        /* noop */
      }
    });
    up = net.connect(targetPort, target, () => {
      if (closed) return;
      while (pending.length) {
        try {
          up.write(pending.shift());
        } catch {
          /* noop */
        }
      }
      up.on("data", (d) => {
        try {
          clientSock.write(d);
        } catch {
          /* noop */
        }
      });
      up.on("end", () => {
        try {
          clientSock.end();
        } catch {
          /* noop */
        }
      });
      up.on("error", destroy);
    });
    up.on("error", destroy);
  }

  function loadTlsCredentials() {
    const keyPath = rc.keyPath || defaultRelayPaths().keyPath;
    const certPath = rc.certPath || defaultRelayPaths().certPath;
    try {
      return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
    } catch (err) {
      return { error: err.message };
    }
  }

  /** Start the relay if enabled and free to bind; idempotent. */
  function start() {
    if (rc.enabled === false) {
      lastError = "relay disabled by config";
      return Promise.resolve({ running: false, error: lastError });
    }
    if (rawServer) {
      return Promise.resolve({ running: true, host: rc.host, port: rc.port });
    }
    if (starting) return starting;
    starting = (async () => {
      const rt = resolveTarget();
      if (!rt) {
        lastError = "relay target 未解析（DSH webServer origin 不可得）。可在配置中显式设置 relay.targetPort，或等 webServer 就绪后重试。";
        warn(`${LOG_PREFIX} start skipped`, { error: lastError });
        return { running: false, error: lastError };
      }
      const creds = loadTlsCredentials();
      if (creds.error) {
        lastError = `relay cert/key 不可用: ${creds.error}`;
        warn(`${LOG_PREFIX} start skipped`, { error: lastError });
        return { running: false, error: lastError };
      }
      try {
        httpsServer = https.createServer({ key: creds.key, cert: creds.cert });
        httpsServer.on("secureConnection", (tlsSock) => {
          tlsSock.setNoDelay(true);
          log(`${LOG_PREFIX} TLS secureConnection`);
          link(tlsSock, rt.target, rt.targetPort);
        });
        httpsServer.on("clientError", () => {
          /* plain-HTTP handled by raw sniff */
        });
        await new Promise((resolve, reject) => {
          httpsServer.once("error", reject);
          httpsServer.listen(0, "127.0.0.1", resolve);
        });

        rawServer = net.createServer((socket) => {
          socket.pause();
          socket.once("readable", () => {
            let b = null;
            try {
              b = socket.read(1);
            } catch {
              /* noop */
            }
            if (!b) return;
            socket.unshift(b);
            const isTls = b[0] === 0x16;
            // 落盘每条进来的连接（来源 IP:端口 + 是否 TLS），用于核对平台是否回调到本机。
            try {
              store.journal("relay-conn.log", "acpt", {
                remote: `${socket.remoteAddress || ""}:${socket.remotePort || ""}`,
                tls: isTls,
              });
            } catch { /* noop */ }
            if (isTls) {
              httpsServer.emit("connection", socket);
            } else {
              socket.setNoDelay(true);
              link(socket, rt.target, rt.targetPort);
            }
          });
          socket.on("error", () => {
            /* noop */
          });
        });
        await new Promise((resolve, reject) => {
          rawServer.once("error", reject);
          rawServer.listen(rc.port, rc.host, resolve);
        });
        lastError = null;
        log(`${LOG_PREFIX} listening ${rc.host}:${rc.port} -> ${rt.target}:${rt.targetPort}`);
        return { running: true, host: rc.host, port: rc.port, target: rt.target, targetPort: rt.targetPort };
      } catch (err) {
        lastError = err.message;
        warn(`${LOG_PREFIX} start failed`, { error: err.message });
        stop();
        return { running: false, error: err.message };
      } finally {
        starting = null;
      }
    })();
    return starting;
  }

  /** Stop the relay (closes listeners; existing pipes are destroyed). */
  function stop() {
    try {
      if (rawServer) {
        rawServer.close();
        rawServer = null;
      }
      if (httpsServer) {
        httpsServer.close();
        httpsServer = null;
      }
    } catch {
      /* noop */
    }
  }

  function status() {
    return {
      enabled: rc.enabled !== false,
      running: Boolean(rawServer),
      host: rc.host || "",
      port: rc.port ?? 0,
      target: rc.target || "127.0.0.1",
      targetPort: rc.targetPort ?? 0,
      keysReady: (() => {
        try {
          loadTlsCredentials();
          return true;
        } catch {
          return false;
        }
      })(),
      error: lastError,
    };
  }

  return { start, stop, status };
}
