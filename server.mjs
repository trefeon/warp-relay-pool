import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Agent } from "undici";
import { createSignalWriter } from "./signal-writer.mjs";

const COUNT = parseInt(process.env.RELAY_COUNT || "10", 10);
// Per-listener in-flight cap. Streaming responses hold sockets for minutes,
// and the relay intentionally has no request timeout, so unbounded fan-in is
// the one way this process can exhaust memory. 0 disables the cap.
const MAX_INFLIGHT = parseInt(process.env.RELAY_MAX_INFLIGHT || "256", 10);
const BASE_PORT = parseInt(process.env.BASE_PORT || "3000", 10);
const HEADER_TARGET = "x-relay-target";
const HEADER_PATH = "x-relay-path";
// keep-cold's probes carry this: they must never appear as live-traffic
// signals, or a probe's own 429 would be replayed to the next pass.
const HEADER_PROBE = "x-keep-cold-probe";
const HEADER_AUTH = "x-relay-auth";
const DEFAULT_ALLOWED_TARGETS = "https://opencode.ai,https://api.kilo.ai,https://oai.endpoints.kepler.ai.cloud.ovh.net";
const ALLOWED_TARGETS = (process.env.RELAY_ALLOWED_TARGETS ?? DEFAULT_ALLOWED_TARGETS)
  .split(",")
  .map((s) => s.trim().replace(/\/$/, ""))
  .filter(Boolean);
// Shared token for wildcard/regex dispatches. Exact-origin hits never need
// `x-relay-auth` and the health path is exempt. Targets matched ONLY via
// wildcard ("*"/"*.suffix") or "re:" entries require
// `x-relay-auth: <token>` (401 otherwise) — including when no token is
// configured, so a wildcard/regex entry without RELAY_AUTH_TOKEN fails
// closed instead of becoming an open proxy.
const RELAY_AUTH_TOKEN = process.env.RELAY_AUTH_TOKEN || "";

// Universal-proxy allowlist matcher. Each entry is one of:
//   exact origin  ("https://opencode.ai")
//   "*"           (any http/https origin)
//   "*.suffix"    (apex + subdomains over http/https)
//   "re:<regex>"  (JS regex tested against the origin)
// Returns { matched, exact } — exact hits bypass the token gate even when a
// wildcard/regex entry would also match.
function matchTarget(target) {
  if (!target) return { matched: false, exact: false };
  let url;
  try {
    url = new URL(target);
  } catch {
    return { matched: false, exact: false };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { matched: false, exact: false };
  const origin = url.origin;
  const hostname = url.hostname.toLowerCase();
  let matched = false;
  let exact = false;
  for (const entry of ALLOWED_TARGETS) {
    if (entry === "*") {
      matched = true;
    } else if (entry.startsWith("*.")) {
      const suffix = entry.slice(2).toLowerCase();
      if (suffix && (hostname === suffix || hostname.endsWith(`.${suffix}`))) matched = true;
    } else if (entry.startsWith("re:")) {
      let re;
      try {
        re = new RegExp(entry.slice(3));
      } catch {
        continue;
      }
      if (re.test(origin)) matched = true;
    } else {
      try {
        if (new URL(entry).origin === origin) {
          matched = true;
          exact = true;
        }
      } catch {
        if (entry === target) {
          matched = true;
          exact = true;
        }
      }
    }
  }
  if (!matched) return { matched: false, exact: false };
  return { matched, exact };
}

function isAuthorized(req, match) {
  if (match.exact) return true;
  if (!RELAY_AUTH_TOKEN) return false;
  return req.headers[HEADER_AUTH] === RELAY_AUTH_TOKEN;
}

// Live rate-limit signals: report the egress/model that just answered 429 so
// keep-cold can rotate only what is actually throttled. Off by default — the
// probe scheduler stays the fallback.
const LIVE_SIGNALS = process.env.LIVE_SIGNALS === "1";
const LIVE_SIGNAL_FILE = process.env.LIVE_SIGNAL_FILE || ".keep-cold/signals.json";
const signalWriter = LIVE_SIGNALS ? createSignalWriter({ file: LIVE_SIGNAL_FILE }) : null;
// Enough to cover a chat-completions preamble (stream flags, tool schemas) on
// every real client; the model field appears before the first message.
const MODEL_SCAN_BYTES = 16 * 1024;
const MODEL_FIELD_RE = /"model"\s*:\s*"([^"]+)"/;

// Request handlers catch their own failures, so an exception that reaches the
// process is a programming error: log it and let Docker restart a clean
// process. Continuing would leave a half-dead relay that `restart: always`
// never replaces.
process.on("unhandledRejection", (err) => {
  console.error(`[relay] unhandledRejection: ${err?.stack ?? String(err)}`);
});
process.on("uncaughtException", (err) => {
  console.error(`[relay] uncaughtException: ${err?.stack ?? String(err)}`);
  signalWriter?.flush();
  process.exit(1);
});

const servers = [];

// undici's ProxyAgent drops the client tuning options on its SOCKS5 branch
// (Socks5ProxyAgent builds its Pool from dispatch options, which fetch never
// sets), so the relay speaks SOCKS5 itself and hands undici a normal
// connector. That keeps keep-alive/timeouts/connection caps effective.
function socks5Connector(proxyHost, proxyPort, timeoutMs, stats) {
  const markOpened = (sock, tlsSessionReused) => {
    if (!stats) return;
    stats.open += 1;
    stats.opened += 1;
    if (tlsSessionReused === true) stats.tlsResumed += 1;
    else if (tlsSessionReused === false) stats.tlsNew += 1;
    sock.once("close", () => {
      stats.open = Math.max(0, stats.open - 1);
      stats.closed += 1;
    });
  };
  return function connect(opts, callback) {
    const { hostname, protocol, servername } = opts;
    const port = opts.port || (protocol === "https:" ? 443 : 80);
    const socket = net.connect({ host: proxyHost, port: proxyPort });
    let buf = Buffer.alloc(0);
    let stage = 0;
    let settled = false;

    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
      if (err) {
        socket.destroy();
        callback(err);
        return;
      }
      callback(null, result);
    };

    const timer = setTimeout(() => finish(new Error("SOCKS5 connect timeout")), timeoutMs);
    const onError = (err) => finish(err);
    socket.once("error", onError);
    socket.setNoDelay(true);
    socket.once("connect", () => socket.write(Buffer.from([0x05, 0x01, 0x00])));

    function onData(chunk) {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (stage === 0) {
          if (buf.length < 2) return;
          if (buf[0] !== 0x05 || buf[1] !== 0x00) return finish(new Error("SOCKS5 no-auth rejected"));
          buf = buf.subarray(2);
          stage = 1;
          // Build the CONNECT request once the greeting is settled: domain
          // names are resolved by the proxy (microsocks), so DNS never leaks
          // to the relay host.
          const host = hostname.replace(/^\[|\]$/g, "");
          const family = net.isIP(host);
          let addr;
          if (family === 4) {
            addr = Buffer.from([0x01, ...host.split(".").map(Number)]);
          } else if (family === 6) {
            addr = Buffer.from([0x04, ...ipv6Bytes(host)]);
          } else {
            const name = Buffer.from(host, "utf8");
            addr = Buffer.concat([Buffer.from([0x03, name.length]), name]);
          }
          const portBuf = Buffer.alloc(2);
          portBuf.writeUInt16BE(port, 0);
          socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addr, portBuf]));
        } else if (stage === 1) {
          if (buf.length < 4) return;
          if (buf[0] !== 0x05 || buf[1] !== 0x00) return finish(new Error(`SOCKS5 CONNECT failed (${buf[1]})`));
          const atyp = buf[3];
          let addrLen;
          if (atyp === 0x01) addrLen = 4;
          else if (atyp === 0x04) addrLen = 16;
          else if (atyp === 0x03) {
            if (buf.length < 5) return;
            addrLen = 1 + buf[4];
          } else return finish(new Error("SOCKS5 bad reply address type"));
          const replyLen = 4 + addrLen + 2;
          if (buf.length < replyLen) return;
          buf = buf.subarray(replyLen);
          stage = 2;
          if (protocol !== "https:") {
            // Any bytes after the reply already belong to the target.
            if (buf.length) socket.unshift(buf);
            markOpened(socket, null);
            return finish(null, socket);
          }
          const secure = tls.connect({
            socket,
            servername: servername || hostname,
            ALPNProtocols: ["http/1.1"],
          });
          secure.once("secureConnect", () => {
            const reused = typeof secure.isSessionReused === "function" ? secure.isSessionReused() : false;
            markOpened(secure, reused);
            finish(null, secure);
          });
          secure.once("error", (err) => finish(err));
          // The plain socket is owned by the TLS wrapper now; a late error on
          // it is already surfaced through the TLS socket.
          socket.removeListener("data", onData);
          if (buf.length) secure.unshift(buf);
        } else {
          return;
        }
      }
    }
    socket.on("data", onData);
  };
}

function ipv6Bytes(host) {
  const [head, tail] = host.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => out.writeUInt16BE(parseInt(g || "0", 16), i * 2));
  return out;
}

const DROP_HEADERS = new Set([
  "host",
  HEADER_TARGET,
  HEADER_PATH,
  HEADER_PROBE,
  HEADER_AUTH,
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authorization",
  "proxy-authenticate",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "expect",
  // accept-encoding rides verbatim: pi sets `identity` to avoid compressed
  // SSE, and undici decodes gzip/deflate/br when upstream compresses anyway.
  // Stripping it rewrote the client's fingerprint (upstream saw undici's
  // default instead of the live `identity`); forwarding preserves it with
  // zero pipe change (content-encoding is still dropped on the way back).
]);

// The upstream status alone does not say which model was throttled, and the
// body cannot be buffered (streaming requests, memory). This tee reads the
// model field out of the first MODEL_SCAN_BYTES and forwards every byte.
function createModelSniffer() {
  let seen = "";
  const sniffer = new Transform({
    transform(chunk, _enc, done) {
      if (sniffer.model === null && seen.length < MODEL_SCAN_BYTES) {
        // latin1 keeps one char per byte when a chunk splits a UTF-8 rune;
        // model ids are ASCII, so the pattern still matches.
        seen += chunk.subarray(0, MODEL_SCAN_BYTES - seen.length).toString("latin1");
        const match = MODEL_FIELD_RE.exec(seen);
        if (match) sniffer.model = match[1];
      }
      done(null, chunk);
    },
  });
  sniffer.model = null;
  return sniffer;
}

function createRelayInstance(index) {
  const port = BASE_PORT + index;
  const warpHost = process.env[`WARP_HOST_${index}`] || `warp-${index}`;
  const warpPort = process.env[`WARP_PORT_${index}`] || "1080";
  const transportStats = {
    open: 0,
    opened: 0,
    closed: 0,
    tlsNew: 0,
    tlsResumed: 0,
  };
  const proxyUrl = `socks5://${warpHost}:${warpPort}`;
  const dispatcher = new Agent({
    connect: socks5Connector(warpHost, warpPort, 30_000, transportStats),
    keepAliveTimeout: 60_000,
    keepAliveMaxTimeout: 90_000,
    headersTimeout: 60_000,
    bodyTimeout: 0,
    connections: 32,
  });

  let inflight = 0;

  const server = http.createServer(async (req, res) => {
    // A client that vanishes mid-response must not surface as an unhandled
    // 'error' event on either side.
    req.on("error", () => {});
    res.on("error", () => {});

    if (MAX_INFLIGHT > 0 && inflight >= MAX_INFLIGHT) {
      res.writeHead(503, { "content-type": "application/json", "retry-after": "5" });
      return res.end(JSON.stringify({ error: "Relay busy" }));
    }
    inflight += 1;
    res.once("close", () => {
      inflight -= 1;
    });

    let target = req.headers[HEADER_TARGET]?.replace(/\/$/, "");
    let relayPath = req.headers[HEADER_PATH] || "/";

    // Standard forward-proxy absolute-form: `GET http://host/path` arrives
    // with req.url as the absolute URI. When x-relay-target is absent,
    // derive target+path from it so plain proxy clients work header-free.
    if (!target && typeof req.url === "string" && /^https?:\/\//i.test(req.url)) {
      try {
        const abs = new URL(req.url);
        if (abs.protocol === "http:" || abs.protocol === "https:") {
          target = abs.origin;
          relayPath = (abs.pathname + abs.search) || "/";
        }
      } catch {
        // Fall through to the health check below.
      }
    }

    // Direct health check: only when NO x-relay-target header is passed
    // (and the request line is not absolute-form). Exempt from the token gate.
    if (!target) {
      let reqPath = "/";
      try {
        reqPath = new URL(req.url ?? "/", "http://relay.local").pathname;
      } catch {
        reqPath = "/";
      }
      if (reqPath === "/__relay_metrics") {
        const mem = process.memoryUsage();
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({
          relay: index,
          pid: process.pid,
          t_utc: new Date().toISOString(),
          inflight,
          rss: mem.rss,
          heapUsed: mem.heapUsed,
          sockets: {
            open: transportStats.open,
            opened: transportStats.opened,
            closed: transportStats.closed,
            tlsNew: transportStats.tlsNew,
            tlsResumed: transportStats.tlsResumed,
          },
        }));
      }
      try {
        const trace = await fetch("https://cloudflare.com/cdn-cgi/trace", {
          dispatcher,
          signal: AbortSignal.timeout(5_000),
        });
        if (!trace.ok) throw new Error(`trace HTTP ${trace.status}`);
        const text = await trace.text();
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        return res.end(`Relay #${index} OK (via ${proxyUrl})\n\n${text}`);
      } catch (err) {
        // Detail stays in the logs: the body used to reflect String(err).
        console.error(`[relay #${index}] health check failed: ${err?.stack ?? String(err)}`);
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        return res.end(`Relay #${index} health check failed\n`);
      }
    }

    const match = matchTarget(target);
    if (!match.matched) {
      res.writeHead(403, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: "Forbidden target" }));
    }
    if (!isAuthorized(req, match)) {
      res.writeHead(401, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: "Unauthorized" }));
    }

    // The allowlist check above only validates the raw header string; the
    // request URL is target + relayPath, and a crafted path can continue the
    // host label (".attacker.tld/x" -> opencode.ai.attacker.tld), swap the
    // port (":8443/x"), or inject userinfo ("@evil.tld/x"). Build the URL
    // once and require it to stay on the allowlisted origin with a rooted
    // path. Concat (not URL-relative resolution) preserves the legacy
    // target+path semantics for any allowlist entry carrying a base path.
    let upstreamUrl;
    let targetOrigin;
    try {
      targetOrigin = new URL(target).origin;
      upstreamUrl = new URL(target + relayPath);
    } catch {
      upstreamUrl = null;
    }
    if (!upstreamUrl || upstreamUrl.origin !== targetOrigin || !relayPath.startsWith("/")) {
      console.error(`[relay #${index}] rejected relay path: target=${target} path=${relayPath}`);
      res.writeHead(400, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: "Invalid relay path" }));
    }

    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (DROP_HEADERS.has(k) || v === undefined) continue;
      // Node may present duplicates as string[]; join per RFC 9110 so the
      // upstream sees one field line instead of String(array) (`a,b`).
      headers.set(k, Array.isArray(v) ? v.join(", ") : v);
    }
    // GET/HEAD carry no body: a stray content-length would promise bytes the
    // relay never sends, so upstream would stall. POST keeps its length
    // verbatim (the sniffer tee is byte-identical, so it still matches).
    if (req.method === "GET" || req.method === "HEAD") headers.delete("content-length");

    // 5-min upstream cap + client-disconnect wiring: a client that goes away
    // must not leave its upstream fetch hanging (leaked sockets pile up under
    // agent retries). Note req 'close' also fires on normal POST body
    // completion (socket still alive), so only abort when the socket actually
    // died; res 'close' covers disconnect-while-waiting for all methods.
    const controller = new AbortController();
    const onClientClose = () => {
      if (!res.writableEnded && req.socket?.destroyed) controller.abort();
    };
    req.once("close", onClientClose);
    res.once("close", onClientClose);
    const upstreamTimeout = AbortSignal.timeout(300000);
    // Only bodies can name a model; with signals off the request object is
    // handed to fetch exactly as before. Probe traffic is never signalled: the
    // controller would otherwise chase throttles its own probes reported.
    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const isProbe = req.headers[HEADER_PROBE] !== undefined;
    const sniffer = signalWriter && hasBody && !isProbe ? createModelSniffer() : null;
    try {
      const upstream = await fetch(upstreamUrl, {
        method: req.method,
        headers,
        body: hasBody ? (sniffer ? req.pipe(sniffer) : req) : undefined,
        duplex: "half",
        // The allowlist constrains the first hop only; following a redirect
        // would let an allowlisted origin steer the relay to any host.
        redirect: "error",
        dispatcher,
        signal: AbortSignal.any([upstreamTimeout, controller.signal]),
      });

      if (signalWriter && !isProbe) {
        // Best-effort and additive: a signal failure must never reach the
        // response path.
        try {
          const model = sniffer?.model ?? "unknown";
          if (upstream.status === 429) {
            signalWriter.record({
              relay: index,
              model,
              status: 429,
              retryAfter: Number(upstream.headers.get("retry-after")) || null,
            });
          } else if (upstream.status === 200) {
            signalWriter.record({ relay: index, model, status: 200 });
          }
        } catch {
          // Ignored: keep-cold falls back to probing.
        }
      }

      // Forward only what the client needs: full header copies cost per-request
      // work and risk stale content-encoding/content-length (fetch decodes
      // gzip/deflate/br, so those upstream values lie about our body).
      const outHeaders = { "cache-control": "no-cache", "x-accel-buffering": "no" };
      const contentType = upstream.headers.get("content-type");
      if (contentType) outHeaders["content-type"] = contentType;
      const retryAfter = upstream.headers.get("retry-after");
      if (retryAfter) outHeaders["retry-after"] = retryAfter;
      res.writeHead(upstream.status, outHeaders);
      // Kickstart: Node buffers headers until the first body byte, so TTFB
      // would wait for the first token. Flush now — headers land at
      // upstream-headers time instead.
      res.flushHeaders();
      if (upstream.body) {
        // Zero-copy pipe with backpressure; for-await + res.write() costs a
        // microtask per chunk and buffers against a slow client.
        await pipeline(Readable.fromWeb(upstream.body), res);
      } else {
        res.end();
      }
    } catch (err) {
      if (!res.headersSent) {
        // Body stays generic: String(err) reflected attacker-controlled URLs
        // and internal proxy names back to the caller.
        console.error(`[relay #${index}] upstream error: ${err?.stack ?? String(err)}`);
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "upstream request failed" }));
      } else {
        // Headers already on the wire (mid-stream failure) — just cut it.
        // Unconditional writeHead here crashed the process (ERR_HTTP_HEADERS_SENT).
        res.destroy();
      }
    } finally {
      req.removeListener("close", onClientClose);
      res.removeListener("close", onClientClose);
    }
  });

  // TTFT tuning: Nagle off (first small frame goes immediately), long
  // keep-alive so cloudflared reuses the relay-app connection.
  server.keepAliveTimeout = 90_000;
  server.headersTimeout = 95_000;
  server.requestTimeout = 0;
  server.timeout = 0;
  server.on("connection", (socket) => socket.setNoDelay(true));
  // Standard forward-proxy CONNECT: host:port is restricted to 443/80, the
  // hostname is matched as an https-origin through the same allowlist, and
  // the token gate applies (exact hits exempt). On success the relay answers
  // 200 and pipes raw TCP over a SOCKS-connected socket — no interception,
  // no redirect following. The in-flight guard mirrors the request path.
  server.on("connect", (req, clientSocket, head) => {
    req.on("error", () => {});
    clientSocket.on("error", () => {});
    const deny = (code, text) => {
      try {
        clientSocket.write(`HTTP/1.1 ${code} ${text}\r\nContent-Length: 0\r\n\r\n`);
      } catch {
        // Ignored: the client is already gone.
      }
      clientSocket.destroy();
    };
    if (MAX_INFLIGHT > 0 && inflight >= MAX_INFLIGHT) {
      deny(503, "Service Unavailable");
      return;
    }
    inflight += 1;
    clientSocket.once("close", () => {
      inflight -= 1;
    });
    // CONNECT authority is "hostname:port" ("[v6]:port" for literals).
    let host = null;
    let portNum = 0;
    const authority = req.url || "";
    const v6 = authority.match(/^\[([^\]]+)\]:(\d+)$/);
    if (v6) {
      host = v6[1];
      portNum = Number(v6[2]);
    } else {
      const idx = authority.lastIndexOf(":");
      if (idx > 0) {
        const h = authority.slice(0, idx);
        const p = authority.slice(idx + 1);
        if (h && /^\d+$/.test(p) && !h.includes(":")) {
          host = h;
          portNum = Number(p);
        }
      }
    }
    if (!host || !Number.isInteger(portNum)) {
      deny(403, "Forbidden");
      return;
    }
    // Hostname matched as an https-origin through the shared matcher.
    const hostForUrl = host.includes(":") ? `[${host}]` : host;
    const match = matchTarget(`https://${hostForUrl}`);
    if (!match.matched) {
      deny(403, "Forbidden");
      return;
    }
    if (!isAuthorized(req, match)) {
      deny(401, "Unauthorized");
      return;
    }
    if (portNum !== 443 && portNum !== 80) {
      deny(403, "Forbidden");
      return;
    }
    // Raw pipe: reuse the SOCKS handshake with a plain (non-TLS) protocol so
    // the socket stays untampered. Port is explicit here (443/80 allowed).
    const rawConnect = socks5Connector(warpHost, warpPort, 30_000);
    rawConnect({ hostname: host, port: portNum, protocol: "http:" }, (err, targetSocket) => {
      if (err) {
        console.error(`[relay #${index}] CONNECT error: ${err?.stack ?? String(err)}`);
        deny(502, "Bad Gateway");
        return;
      }
      targetSocket.on("error", () => {});
      try {
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      } catch {
        targetSocket.destroy();
        return;
      }
      if (head && head.length) targetSocket.write(head);
      clientSocket.pipe(targetSocket);
      targetSocket.pipe(clientSocket);
      const cleanup = () => {
        try {
          clientSocket.destroy();
        } catch {
          // Ignored.
        }
        try {
          targetSocket.destroy();
        } catch {
          // Ignored.
        }
      };
      clientSocket.once("close", cleanup);
      targetSocket.once("close", cleanup);
    });
  });
  // A failed bind must be fatal: a half-started relay with missing listeners
  // is invisible to `restart: always` and only shows up as per-port 502s.
  server.on("error", (err) => {
    console.error(`[relay #${index}] fatal listen error: ${err?.stack ?? String(err)}`);
    signalWriter?.flush();
    process.exit(1);
  });

  servers.push(server);
  server.listen(port, "0.0.0.0", () => {
    console.log(`Relay #${index} listening on 0.0.0.0:${port} -> ${proxyUrl}`);
  });
}

for (let i = 1; i <= COUNT; i++) {
  createRelayInstance(i);
}

// Drain on deploy: stop accepting, let in-flight streams finish, then force
// the exit so a wedged connection cannot hold the container open.
let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[relay] ${signal} received — draining ${servers.length} listener(s)`);
  signalWriter?.flush();
  for (const server of servers) {
    server.close();
    server.closeIdleConnections?.();
  }
  setTimeout(() => process.exit(0), 10_000).unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
