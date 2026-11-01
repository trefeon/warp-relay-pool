// Universal-proxy tests for the wildcard/token/CONNECT/absolute-form contract.
//
// Runs the real server.mjs against a mapping SOCKS5 forwarder that records
// every CONNECT target but always dials the local plain-HTTP upstream. The
// CONNECT log is the ground truth: a dispatched request records its
// requested host:port; a rejected one (400/401/403) records nothing.
//
// Covers the frozen contract: exact-origin hits stay usable without a token,
// wildcard dispatch gates on x-relay-auth (401 without, 200 with),
// "*.suffix" matches apex+subdomains, "re:" matches origins, CONNECT pipes
// raw TCP on 443/80 only (403 on other ports, 401 without token),
// absolute-form req.url derives target+path, origin-escape stays 400, and
// upstream redirects stay 502 (never followed).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
// Disjoint from relay-guard.test.mjs (23000-24099) and keep-cold.test.mjs
// (25000-25999) so parallel test files never bind each other's ports.
const BASE = 27000 + Math.floor(Math.random() * 500);
const EXACT_BASE = BASE;
const WILD_BASE = BASE + 10;
const SUF_BASE = BASE + 20;
const RE_BASE = BASE + 30;
const CLOSED_BASE = BASE + 40;
const FAILCLOSED_BASE = BASE + 50;
const EXACT_PORT = EXACT_BASE + 1;
const WILD_PORT = WILD_BASE + 1;
const SUF_PORT = SUF_BASE + 1;
const RE_PORT = RE_BASE + 1;
const CLOSED_PORT = CLOSED_BASE + 1;
const FAILCLOSED_PORT = FAILCLOSED_BASE + 1;
const TOKEN = "test-token-123";

const CONNECTS = [];
let upstream;
let secondUpstream;
let secondHits = 0;
let forwarder;
const relays = [];

function startUpstream(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => handler(req, res, body));
    });
    srv.listen(0, "127.0.0.1", () => resolve(srv));
  });
}

// Mapping forwarder: records the requested host:port, then dials the local
// plain-HTTP upstream regardless of the request. Tests use http:// targets
// only, so no TLS handshake ever traverses the mapped socket.
function startMappingForwarder(upstreamPort) {
  return new Promise((resolve) => {
    const srv = net.createServer((sock) => {
      let stage = 0;
      let buf = Buffer.alloc(0);
      sock.on("error", () => {});
      const onData = (d) => {
        buf = Buffer.concat([buf, d]);
        for (;;) {
          if (stage === 0) {
            if (buf.length < 2) return;
            const nm = buf[1];
            if (buf.length < 2 + nm) return;
            buf = buf.subarray(2 + nm);
            sock.write(Buffer.from([0x05, 0x00]));
            stage = 1;
          } else if (stage === 1) {
            if (buf.length < 4) return;
            const atyp = buf[3];
            let host;
            let port;
            let consumed;
            if (atyp === 0x01) {
              if (buf.length < 10) return;
              host = Array.from(buf.subarray(4, 8)).join(".");
              port = buf.readUInt16BE(8);
              consumed = 10;
            } else if (atyp === 0x03) {
              if (buf.length < 5) return;
              const len = buf[4];
              if (buf.length < 7 + len) return;
              host = buf.subarray(5, 5 + len).toString();
              port = buf.readUInt16BE(5 + len);
              consumed = 7 + len;
            } else if (atyp === 0x04) {
              if (buf.length < 22) return;
              host = "[v6]";
              port = buf.readUInt16BE(20);
              consumed = 22;
            } else {
              sock.destroy();
              return;
            }
            buf = buf.subarray(consumed);
            stage = 2;
            CONNECTS.push(`${host}:${port}`);
            sock.removeListener("data", onData);
            const target = net.connect({ host: "127.0.0.1", port: upstreamPort });
            target.once("connect", () => {
              sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
              if (buf.length) target.write(buf);
              target.pipe(sock);
              sock.pipe(target);
            });
            target.once("error", () => sock.destroy());
            sock.once("error", () => target.destroy());
            return;
          } else {
            return;
          }
        }
      };
      sock.on("data", onData);
    });
    srv.listen(0, "127.0.0.1", () => resolve(srv));
  });
}

function spawnRelay(basePort, allowlist, token) {
  const env = {
    ...process.env,
    RELAY_COUNT: "1",
    BASE_PORT: String(basePort),
    WARP_HOST_1: "127.0.0.1",
    WARP_PORT_1: String(forwarder.address().port),
    RELAY_ALLOWED_TARGETS: allowlist,
    // Explicit empty string (not inherit) so no-token relays deterministically
    // exercise the fail-closed path even if the parent env sets a token.
    RELAY_AUTH_TOKEN: token || "",
  };
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: REPO_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", () => {});
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`relay ${basePort} did not start`)), 15_000);
    child.stdout.on("data", (d) => {
      if (String(d).includes("listening on")) {
        clearTimeout(timer);
        relays.push(child);
        resolve(child);
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`relay ${basePort} exited early: ${code}`));
    });
  });
}

async function get(relayPort, { target, relayPath = "/v1/models", auth } = {}) {
  const headers = {};
  if (target !== undefined) headers["x-relay-target"] = target;
  if (relayPath !== undefined) headers["x-relay-path"] = relayPath;
  if (auth !== undefined) headers["x-relay-auth"] = auth;
  return fetch(`http://127.0.0.1:${relayPort}/v1/models`, { headers });
}

// Absolute-form: no x-relay-target; the request line itself carries the URI.
function getAbsolute(relayPort, absoluteUrl, { auth } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(absoluteUrl);
    const headers = { Host: `127.0.0.1:${relayPort}` };
    if (auth !== undefined) headers["x-relay-auth"] = auth;
    const req = http.request(
      { host: "127.0.0.1", port: relayPort, path: absoluteUrl, method: "GET", headers },
      (res) => {
        let data = "";
        res.on("data", (d) => (data += d));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

// Raw CONNECT: returns the status code plus the open socket for 200-pipe tests.
function connectRaw(relayPort, authority, { auth } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: "127.0.0.1", port: relayPort });
    let lines = `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n`;
    if (auth !== undefined) lines += `x-relay-auth: ${auth}\r\n`;
    lines += "\r\n";
    let buf = Buffer.alloc(0);
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      const idx = buf.indexOf("\r\n\r\n");
      if (idx === -1) return;
      const head = buf.subarray(0, idx).toString();
      const rest = buf.subarray(idx + 4);
      const status = Number(head.split("\r\n")[0].split(" ")[1]);
      sock.removeListener("data", onData);
      resolve({ status, socket: sock, rest });
    };
    sock.on("error", reject);
    sock.on("data", onData);
    sock.write(lines);
  });
}

function readSocket(sock, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => {
      sock.destroy();
      resolve(buf.toString());
    }, timeoutMs);
    sock.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
    });
    sock.on("close", () => {
      clearTimeout(timer);
      resolve(buf.toString());
    });
    sock.on("error", () => {
      clearTimeout(timer);
      resolve(buf.toString());
    });
  });
}

before(async () => {
  upstream = await startUpstream((req, res, body) => {
    if (req.url.startsWith("/redirect")) {
      res.writeHead(302, { location: `http://127.0.0.1:${secondUpstream.address().port}/secret` });
      res.end();
      return;
    }
    if (req.url.startsWith("/sse")) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write("data: {\"choices\":[{\"delta\":{\"content\":\"hello\"}}]}\n\n");
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    if (req.url.startsWith("/throttled")) {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "123" });
      res.end(JSON.stringify({ error: "FreeUsageLimitError" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ method: req.method, url: req.url, headers: req.headers, body }));
  });
  secondUpstream = await startUpstream((_req, res) => {
    secondHits++;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("second-upstream");
  });
  forwarder = await startMappingForwarder(upstream.address().port);
  const exactTarget = `http://127.0.0.1:${upstream.address().port}`;
  await spawnRelay(EXACT_BASE, exactTarget, TOKEN);
  await spawnRelay(WILD_BASE, "*", TOKEN);
  await spawnRelay(SUF_BASE, "*.example.com", TOKEN);
  await spawnRelay(RE_BASE, "re:^http://.*\\.example\\.com$", TOKEN);
  // Closed-mode: exact origins only, no token configured — the pi-freeflow
  // default. Also carries https://example.com so CONNECT exact-exempt has a
  // hostname target without needing another relay.
  await spawnRelay(CLOSED_BASE, `${exactTarget},https://example.com`, "");
  // Fail-closed: wildcard entry but no token configured — every wildcard
  // dispatch must still be 401, never an open proxy.
  await spawnRelay(FAILCLOSED_BASE, "*", "");
});

after(() => {
  for (const r of relays) r?.kill();
  forwarder?.close();
  upstream?.close();
  secondUpstream?.close();
});

test("exact-origin hit stays usable without a token and strips auth headers", async () => {
  const target = `http://127.0.0.1:${upstream.address().port}`;
  const res = await get(EXACT_PORT, { target });
  assert.equal(res.status, 200);
  const echo = JSON.parse(await res.text());
  assert.equal(echo.url, "/v1/models");
  assert.equal(echo.headers["x-relay-target"], undefined);
  assert.equal(echo.headers["x-relay-auth"], undefined);
});

test("exact allowlist still rejects non-allowlisted targets with 403", async () => {
  const res = await get(EXACT_PORT, { target: "https://evil.tld" });
  assert.equal(res.status, 403);
});

test("wildcard without a token is 401 and never dispatched", async () => {
  const before = CONNECTS.length;
  const res = await get(WILD_PORT, { target: `http://127.0.0.1:${upstream.address().port}` });
  assert.equal(res.status, 401);
  assert.equal(CONNECTS.length, before);
});

test("wildcard with a wrong token is 401", async () => {
  const res = await get(WILD_PORT, {
    target: `http://127.0.0.1:${upstream.address().port}`,
    auth: "wrong",
  });
  assert.equal(res.status, 401);
});

test("wildcard with a token dispatches and strips the auth header", async () => {
  const before = CONNECTS.length;
  const res = await get(WILD_PORT, {
    target: `http://127.0.0.1:${upstream.address().port}`,
    auth: TOKEN,
  });
  assert.equal(res.status, 200);
  const echo = JSON.parse(await res.text());
  assert.equal(echo.url, "/v1/models");
  assert.equal(echo.headers["x-relay-auth"], undefined);
  assert.ok(CONNECTS.length > before);
});

test("*.suffix matches the apex and subdomains", async () => {
  for (const h of ["http://example.com", "http://foo.example.com", "http://a.b.example.com"]) {
    const res = await get(SUF_PORT, { target: h, auth: TOKEN });
    assert.equal(res.status, 200, `${h} must dispatch`);
    const echo = JSON.parse(await res.text());
    assert.equal(echo.url, "/v1/models");
  }
});

test("*.suffix rejects unrelated hosts with 403", async () => {
  const before = CONNECTS.length;
  const res = await get(SUF_PORT, { target: "http://other.com" });
  assert.equal(res.status, 403);
  assert.equal(CONNECTS.length, before);
});

test("re: entry dispatches matching origins and rejects the rest", async () => {
  const before = CONNECTS.length;
  const hit = await get(RE_PORT, { target: "http://foo.example.com", auth: TOKEN });
  assert.equal(hit.status, 200);
  assert.ok(CONNECTS.length > before);
  const miss = await get(RE_PORT, { target: "http://example.com" });
  assert.equal(miss.status, 403);
  // Anchored: a suffix-attacker origin sharing the prefix must not dispatch.
  const evil = await get(RE_PORT, { target: "http://foo.example.com.evil.com", auth: TOKEN });
  assert.equal(evil.status, 403);
});

test("CONNECT pipes raw TCP on 443 with a token", async () => {
  const before = CONNECTS.length;
  const { status, socket, rest } = await connectRaw(WILD_PORT, "example.com:443", { auth: TOKEN });
  assert.equal(status, 200);
  assert.deepEqual(CONNECTS.slice(before), ["example.com:443"]);
  socket.write("GET /v1/models HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n");
  const initial = rest.length ? rest.toString() : "";
  const reply = initial + (await readSocket(socket));
  assert.match(reply, /HTTP\/1\.1 200/);
  assert.match(reply, /\/v1\/models/);
});

test("CONNECT to a disallowed port is 403 and never dispatched", async () => {
  const before = CONNECTS.length;
  const { status, socket } = await connectRaw(WILD_PORT, "example.com:8443", { auth: TOKEN });
  assert.equal(status, 403);
  socket.destroy();
  assert.equal(CONNECTS.length, before);
});

test("CONNECT without a token is 401 and never dispatched", async () => {
  const before = CONNECTS.length;
  const { status, socket } = await connectRaw(WILD_PORT, "example.com:443");
  assert.equal(status, 401);
  socket.destroy();
  assert.equal(CONNECTS.length, before);
});

test("CONNECT to a non-allowlisted host is 403", async () => {
  const before = CONNECTS.length;
  const { status, socket } = await connectRaw(SUF_PORT, "other.com:443");
  assert.equal(status, 403);
  socket.destroy();
  assert.equal(CONNECTS.length, before);
});

test("absolute-form req.url derives target+path without headers", async () => {
  const target = `http://127.0.0.1:${upstream.address().port}`;
  const res = await getAbsolute(WILD_PORT, `${target}/v1/models`, { auth: TOKEN });
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(res.body).url, "/v1/models");
});

test("absolute-form without a token is 401", async () => {
  const target = `http://127.0.0.1:${upstream.address().port}`;
  const res = await getAbsolute(WILD_PORT, `${target}/v1/models`);
  assert.equal(res.status, 401);
});

test("health path stays exempt from the token gate", async () => {
  const res = await fetch(`http://127.0.0.1:${WILD_PORT}/v1/models`);
  // The mapping forwarder cannot complete the TLS trace fetch, so health
  // answers 500 here — the point is it is NOT 401.
  assert.equal(res.status, 500);
  assert.match(await res.text(), /health check failed/);
});

test("origin-escape paths stay 400 under wildcard+token", async () => {
  const target = `http://127.0.0.1:${upstream.address().port}`;
  for (const p of [".evil.tld/v1/models", "@evil.tld/v1/models", ":8443/v1/models", "https://evil.tld/x", "?x=1"]) {
    const before = CONNECTS.length;
    const res = await get(WILD_PORT, { target, relayPath: p, auth: TOKEN });
    assert.equal(res.status, 400, `path ${p} must be rejected`);
    assert.equal(CONNECTS.length, before, `path ${p} must not dispatch`);
  }
});

test("upstream redirects are not followed", async () => {
  const before = secondHits;
  const target = `http://127.0.0.1:${upstream.address().port}`;
  const res = await get(WILD_PORT, { target, relayPath: "/redirect", auth: TOKEN });
  assert.equal(res.status, 502);
  assert.equal(secondHits, before);
});

test("closed-mode exact without any token stays usable (pi-freeflow default)", async () => {
  const target = `http://127.0.0.1:${upstream.address().port}`;
  const before = CONNECTS.length;
  const res = await get(CLOSED_PORT, { target });
  assert.equal(res.status, 200);
  assert.equal(JSON.parse(await res.text()).url, "/v1/models");
  assert.ok(CONNECTS.length > before);
});

test("wildcard with no token configured fails closed (401, never dispatched)", async () => {
  const target = `http://127.0.0.1:${upstream.address().port}`;
  for (const auth of [undefined, TOKEN, "wrong"]) {
    const before = CONNECTS.length;
    const res = await get(FAILCLOSED_PORT, { target, auth });
    assert.equal(res.status, 401);
    assert.equal(CONNECTS.length, before);
  }
});

test("* rejects non-http origins even with a token", async () => {
  for (const target of ["ftp://example.com/file", "file:///etc/passwd", "gopher://example.com/1"]) {
    const before = CONNECTS.length;
    const res = await get(WILD_PORT, { target, auth: TOKEN });
    assert.equal(res.status, 403, `${target} must be rejected`);
    assert.equal(CONNECTS.length, before);
  }
});

test("CONNECT pipes raw TCP on port 80 with a token", async () => {
  const before = CONNECTS.length;
  const { status, socket, rest } = await connectRaw(WILD_PORT, "example.com:80", { auth: TOKEN });
  assert.equal(status, 200);
  assert.deepEqual(CONNECTS.slice(before), ["example.com:80"]);
  socket.write("GET /v1/models HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n");
  const initial = rest.length ? rest.toString() : "";
  const reply = initial + (await readSocket(socket));
  assert.match(reply, /HTTP\/1\.1 200/);
});

test("CONNECT to an exact origin works without a token", async () => {
  const before = CONNECTS.length;
  const { status, socket, rest } = await connectRaw(CLOSED_PORT, "example.com:443");
  assert.equal(status, 200);
  assert.deepEqual(CONNECTS.slice(before), ["example.com:443"]);
  socket.write("GET /v1/models HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n");
  const initial = rest.length ? rest.toString() : "";
  const reply = initial + (await readSocket(socket));
  assert.match(reply, /HTTP\/1\.1 200/);
});

test("DROP_HEADERS are stripped before upstream", async () => {
  const target = `http://127.0.0.1:${upstream.address().port}`;
  // Raw http.request: fetch forbids connection-level headers client-side, so
  // only a raw socket proves the relay itself strips them.
  const res = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: WILD_PORT,
        path: "/v1/models",
        method: "GET",
        headers: {
          "x-relay-target": target,
          "x-relay-path": "/v1/models",
          "x-relay-auth": TOKEN,
          "x-keep-cold-probe": "1",
          connection: "close",
          "proxy-connection": "keep-alive",
          upgrade: "websocket",
        },
      },
      (res) => {
        let data = "";
        res.on("data", (d) => (data += d));
        res.on("end", () => resolve({ status: res.statusCode, body: data }));
      },
    );
    req.on("error", reject);
    req.end();
  });
  assert.equal(res.status, 200);
  const echo = JSON.parse(res.body);
  assert.equal(echo.url, "/v1/models");
  for (const h of [
    "x-relay-target",
    "x-relay-path",
    "x-relay-auth",
    "x-keep-cold-probe",
    "proxy-connection",
    "upgrade",
  ]) {
    assert.equal(echo.headers[h], undefined, `${h} must be stripped`);
  }
});

test("proxy-auth headers never leave the relay", async () => {
  const target = `http://127.0.0.1:${upstream.address().port}`;
  const res = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: WILD_PORT,
        path: "/v1/models",
        method: "GET",
        headers: {
          "x-relay-target": target,
          "x-relay-path": "/v1/models",
          "x-relay-auth": TOKEN,
          "proxy-authorization": "Basic c2VjcmV0",
          "proxy-authenticate": "Basic c2VjcmV0",
        },
      },
      (res) => {
        let data = "";
        res.on("data", (d) => (data += d));
        res.on("end", () => resolve({ status: res.statusCode, body: data }));
      },
    );
    req.on("error", reject);
    req.end();
  });
  assert.equal(res.status, 200);
  const echo = JSON.parse(res.body);
  assert.equal(echo.headers["proxy-authorization"], undefined);
  assert.equal(echo.headers["proxy-authenticate"], undefined);
});

test("live fingerprint headers ride byte-identical through exact-origin relay", async () => {
  const target = `http://127.0.0.1:${upstream.address().port}`;
  const liveHeaders = {
    "x-relay-target": target,
    "x-relay-path": "/inference/openai/v1/chat/completions",
    authorization: "Bearer public",
    "user-agent": "opencode/1.19.4 ai-sdk/provider-utils/4.0.23 runtime/bun/1.4.4",
    accept: "*/*",
    "content-type": "application/json",
    "accept-encoding": "identity",
    "x-opencode-client": "cli",
    "x-opencode-project": "global",
    "x-opencode-session": "ses_abcdef123456ABCDEFghijkl",
    "x-opencode-session-id": "ses_abcdef123456ABCDEFghijkl",
    "x-opencode-request": "msg_1234567890abcdefABCDEFgh",
  };
  const liveBody = JSON.stringify({
    model: "deepseek-v4.1-flash-free",
    stream: true,
    stream_options: { include_usage: true },
    messages: [{ role: "system", content: "<env>\n  Working directory: (current project)\n</env>" }],
    tools: [{ type: "function", function: { name: "bash", description: "x", parameters: { type: "object" } } }],
  });
  const res = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: CLOSED_PORT, path: "/x", method: "POST", headers: liveHeaders },
      (res) => {
        let data = "";
        res.on("data", (d) => (data += d));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      },
    );
    req.on("error", reject);
    req.end(liveBody);
  });
  assert.equal(res.status, 200);
  const echo = JSON.parse(res.body);
  assert.equal(echo.url, "/inference/openai/v1/chat/completions");
  for (const [k, v] of Object.entries({
    authorization: "Bearer public",
    "user-agent": liveHeaders["user-agent"],
    accept: "*/*",
    "content-type": "application/json",
    "accept-encoding": "identity",
    "x-opencode-client": "cli",
    "x-opencode-project": "global",
    "x-opencode-session": liveHeaders["x-opencode-session"],
    "x-opencode-session-id": liveHeaders["x-opencode-session-id"],
    "x-opencode-request": liveHeaders["x-opencode-request"],
  })) {
    assert.equal(echo.headers[k], v, `${k} must be preserved verbatim`);
  }
  assert.equal(echo.headers["x-relay-target"], undefined);
  assert.equal(echo.headers["x-relay-path"], undefined);
  // Body byte-identity: the relay never parses, only tees the model field.
  assert.equal(echo.body, liveBody);
  assert.match(echo.body, /"stream":true/);
  assert.match(echo.body, /"include_usage":true/);
  assert.match(echo.body, /<env>/);
});

test("POST body streams byte-identical with model field present", async () => {
  const target = `http://127.0.0.1:${upstream.address().port}`;
  const payload = JSON.stringify({ model: "mimo-v2.6-flash-free", stream: true, messages: [{ role: "user", content: "hi" }] });
  const res = await fetch(`http://127.0.0.1:${WILD_PORT}/v1/models`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-relay-target": target,
      "x-relay-path": "/v1/models",
      "x-relay-auth": TOKEN,
    },
    body: payload,
  });
  assert.equal(res.status, 200);
  const echo = JSON.parse(await res.text());
  assert.equal(echo.body, payload);
});

test("SSE stream pipes verbatim with event-stream content-type", async () => {
  const target = `http://127.0.0.1:${upstream.address().port}`;
  const res = await fetch(`http://127.0.0.1:${WILD_PORT}/x`, {
    headers: { "x-relay-target": target, "x-relay-path": "/sse", "x-relay-auth": TOKEN },
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
  const text = await res.text();
  assert.match(text, /^data: /m);
  assert.match(text, /\[DONE\]/);
});

test("429 status plus retry-after pass through verbatim", async () => {
  const target = `http://127.0.0.1:${upstream.address().port}`;
  const res = await fetch(`http://127.0.0.1:${WILD_PORT}/x`, {
    headers: { "x-relay-target": target, "x-relay-path": "/throttled", "x-relay-auth": TOKEN },
  });
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("retry-after"), "123");
  assert.match(await res.text(), /FreeUsageLimitError/);
});
