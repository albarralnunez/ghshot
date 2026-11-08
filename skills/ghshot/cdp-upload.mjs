#!/usr/bin/env node
// ghshot --cdp backend: upload one image through a logged-in github.com tab of a remote Chromium
// over the Chrome DevTools Protocol (e.g. a neko browser), instead of the local bridge + extension.
// It runs the extension's own page code (extension/scrape.js + extension/upload.js) inside the
// tab with Runtime.evaluate, so the requests are first-party to github.com exactly as with the
// extension. No dependencies (node >= 22).
//
// Usage: cdp-upload.mjs <cdp-endpoint> <owner> <repo> <file> <mime>
//   cdp-endpoint: http(s)://host[:port] (resolved via /json/version) or ws(s)://… directly
// Env:   GHSHOT_CDP_TOKEN   sent as `Authorization: Bearer …` (CDP-auth browsers); env only
//        GHSHOT_CDP_ORIGIN  the site origin (default https://github.com; tests use a stub)
// Prints the attachment URL on success; exits 1 with a message otherwise.
import fs from "node:fs";
import path from "node:path";
import net from "node:net";
import tls from "node:tls";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const die = (m) => {
  process.stderr.write(`ghshot: ${m}\n`);
  process.exit(1);
};

// the page code: next to this script (vendored copies) or in the repo's extension/
function pageCode(name) {
  for (const p of [path.join(here, name), path.join(here, "..", "..", "extension", name)]) {
    if (fs.existsSync(p)) return fs.readFileSync(p, "utf8");
  }
  die(`cannot find ${name} (expected next to cdp-upload.mjs or in ../../extension/)`);
}

const authHeaders = () => {
  const t = process.env.GHSHOT_CDP_TOKEN;
  return t ? { authorization: `Bearer ${t}` } : {};
};

async function wsUrlFor(endpoint) {
  if (/^wss?:\/\//.test(endpoint)) return endpoint;
  const base = endpoint.replace(/\/+$/, "");
  const r = await fetch(`${base}/json/version`, { headers: authHeaders() });
  if (!r.ok) die(`CDP endpoint ${base} answered HTTP ${r.status}`);
  const v = await r.json();
  if (!v.webSocketDebuggerUrl) die("CDP /json/version has no webSocketDebuggerUrl");
  // the browser may advertise its own host; keep the one we reached
  const ws = new URL(v.webSocketDebuggerUrl);
  const b = new URL(base);
  ws.protocol = b.protocol === "https:" ? "wss:" : "ws:";
  ws.host = b.host;
  return ws.toString();
}

// A minimal RFC 6455 client (text frames, client masking) that can send custom headers, which
// node's global WebSocket cannot.
function connectWs(url) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const secure = u.protocol === "wss:";
    const port = Number(u.port || (secure ? 443 : 80));
    const sock = secure
      ? tls.connect({ host: u.hostname, port, servername: u.hostname })
      : net.connect({ host: u.hostname, port });
    const key = crypto.randomBytes(16).toString("base64");
    const headers = {
      Host: u.host,
      Upgrade: "websocket",
      Connection: "Upgrade",
      "Sec-WebSocket-Key": key,
      "Sec-WebSocket-Version": "13",
      ...authHeaders(),
    };
    sock.once(secure ? "secureConnect" : "connect", () => {
      sock.write(
        `GET ${u.pathname}${u.search} HTTP/1.1\r\n` +
          Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join("") +
          "\r\n",
      );
    });
    let buf = Buffer.alloc(0);
    let open = false;
    const handlers = new Set();
    const ws = {
      send(text) {
        const data = Buffer.from(text);
        const mask = crypto.randomBytes(4);
        let header;
        if (data.length < 126) header = Buffer.from([0x81, 0x80 | data.length]);
        else if (data.length < 65536) {
          header = Buffer.alloc(4);
          header[0] = 0x81;
          header[1] = 0x80 | 126;
          header.writeUInt16BE(data.length, 2);
        } else {
          header = Buffer.alloc(10);
          header[0] = 0x81;
          header[1] = 0x80 | 127;
          header.writeBigUInt64BE(BigInt(data.length), 2);
        }
        const masked = Buffer.alloc(data.length);
        for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i % 4];
        sock.write(Buffer.concat([header, mask, masked]));
      },
      onMessage(fn) {
        handlers.add(fn);
      },
      close() {
        sock.end();
      },
    };
    let fragments = [];
    sock.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!open) {
        const end = buf.indexOf("\r\n\r\n");
        if (end < 0) return;
        const head = buf.subarray(0, end).toString();
        if (!/^HTTP\/1\.1 101/.test(head)) {
          reject(new Error(`CDP websocket refused: ${head.split("\r\n")[0]}`));
          sock.destroy();
          return;
        }
        open = true;
        buf = buf.subarray(end + 4);
        resolve(ws);
      }
      for (;;) {
        if (buf.length < 2) return;
        const fin = (buf[0] & 0x80) !== 0;
        const op = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (op === 0x8) {
          sock.end();
          return;
        }
        if (op === 0x9) continue; // ping (servers rarely send one; ignore)
        if (op === 0x1 || op === 0x0) {
          fragments.push(payload);
          if (fin) {
            const text = Buffer.concat(fragments).toString();
            fragments = [];
            for (const h of handlers) h(text);
          }
        }
      }
    });
    sock.on("error", (e) => (open ? null : reject(e)));
  });
}

function cdpClient(ws) {
  let id = 0;
  const pending = new Map();
  const events = [];
  ws.onMessage((text) => {
    const m = JSON.parse(text);
    if (m.id && pending.has(m.id)) {
      const { ok, err } = pending.get(m.id);
      pending.delete(m.id);
      m.error ? err(new Error(`${m.error.message} (${m.error.code})`)) : ok(m.result);
    } else if (m.method) events.push(m);
  });
  return {
    send(method, params = {}, sessionId) {
      const msg = { id: ++id, method, params };
      if (sessionId) msg.sessionId = sessionId;
      return new Promise((ok, err) => {
        pending.set(msg.id, { ok, err });
        ws.send(JSON.stringify(msg));
      });
    },
    events,
  };
}

async function main() {
  const [endpoint, owner, repo, file, mime] = process.argv.slice(2);
  if (!endpoint || !owner || !repo || !file) die("usage: cdp-upload.mjs <cdp-endpoint> <owner> <repo> <file> [mime]");
  const origin = (process.env.GHSHOT_CDP_ORIGIN || "https://github.com").replace(/\/+$/, "");
  const bytes = fs.readFileSync(file);
  const ws = await connectWs(await wsUrlFor(endpoint));
  const cdp = cdpClient(ws);
  const timer = setTimeout(() => die("timed out talking to the browser"), 120_000);

  // a tab on the origin: reuse one, else open one
  const { targetInfos } = await cdp.send("Target.getTargets");
  let target = targetInfos.find((t) => t.type === "page" && t.url.startsWith(origin + "/"));
  let opened = false;
  if (!target) {
    const { targetId } = await cdp.send("Target.createTarget", { url: origin + "/" });
    target = { targetId };
    opened = true;
  }
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
  // wait until the tab is on the origin and loaded
  for (let i = 0; i < 100; i++) {
    const r = await cdp.send(
      "Runtime.evaluate",
      { expression: "location.origin + '|' + document.readyState", returnByValue: true },
      sessionId,
    );
    const [o, state] = String(r.result.value || "").split("|");
    if (o === origin && state === "complete") break;
    await new Promise((s) => setTimeout(s, 150));
  }
  const expression =
    pageCode("scrape.js") +
    "\n;\n" +
    pageCode("upload.js") +
    `\n;\n(globalThis.ghshotPageUpload)(${JSON.stringify(owner)}, ${JSON.stringify(repo)}, ` +
    `${JSON.stringify(bytes.toString("base64"))}, ${JSON.stringify(path.basename(file))}, ${JSON.stringify(mime || "")})`;
  const r = await cdp.send(
    "Runtime.evaluate",
    { expression, awaitPromise: true, returnByValue: true },
    sessionId,
  );
  if (opened) await cdp.send("Target.closeTarget", { targetId: target.targetId }).catch(() => {});
  clearTimeout(timer);
  ws.close();
  if (r.exceptionDetails) die(`page error: ${r.exceptionDetails.text}`);
  const v = r.result.value || {};
  if (!v.ok) die(v.error || "upload failed in the page");
  process.stdout.write(`${v.href}\n`);
}

main().catch((e) => die(String((e && e.message) || e)));
