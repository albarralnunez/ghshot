// The --cdp backend against a real local Chromium and a stub "github.com" (no real upload).
// Run: GHSHOT_TEST_CHROME=/path/to/chrome node --test tests/cdp.test.js  (skipped without it)

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { spawn, execFile } = require("node:child_process");

const CHROME = process.env.GHSHOT_TEST_CHROME;
const ROOT = path.join(__dirname, "..");
const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d4948445200000001000000010806000000" +
    "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082",
  "hex",
);

// a minimal signed-in repo page + the three upload endpoints, recording what they receive
function stubGithub() {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      calls.push({ method: req.method, url: req.url, body });
      const base = `http://127.0.0.1:${server.address().port}`;
      if (req.method === "GET" && req.url === "/octo/hello-world") {
        res.setHeader("content-type", "text/html");
        res.end(
          '<html><head><meta name="user-login" content="octo">' +
            '<meta name="octolytics-dimension-repository_id" content="424242">' +
            '<meta name="fetch-nonce" content="nonce-1"></head><body>repo</body></html>',
        );
      } else if (req.method === "POST" && req.url === "/upload/policies/assets") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            upload_url: `${base}/storage`,
            form: { key: "k1" },
            asset: { href: "https://github.com/user-attachments/assets/0f0f0f0f-test" },
            asset_upload_url: `${base}/upload/assets/1`,
            asset_upload_authenticity_token: "finalize-token",
          }),
        );
      } else if (req.method === "POST" && req.url === "/storage") {
        res.statusCode = 204;
        res.end();
      } else if (req.method === "PUT" && req.url === "/upload/assets/1") {
        res.setHeader("content-type", "application/json");
        res.end("{}");
      } else if (req.method === "GET" && req.url === "/") {
        res.setHeader("content-type", "text/html");
        res.end("<html><body>home</body></html>");
      } else {
        res.statusCode = 404;
        res.end();
      }
    });
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok({ server, calls })));
}

async function startChrome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ghshot-cdp-"));
  const proc = spawn(
    CHROME,
    [
      "--headless=new",
      "--no-sandbox",
      "--no-first-run",
      "--remote-debugging-port=0",
      `--user-data-dir=${dir}`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  const portFile = path.join(dir, "DevToolsActivePort");
  for (let i = 0; i < 200 && !fs.existsSync(portFile); i++) await new Promise((s) => setTimeout(s, 100));
  const port = fs.readFileSync(portFile, "utf8").split("\n")[0].trim();
  return { proc, dir, url: `http://127.0.0.1:${port}` };
}

const run = (cmd, args, env) =>
  new Promise((ok) =>
    execFile(cmd, args, { env: { ...process.env, ...env }, timeout: 90_000 }, (err, stdout, stderr) =>
      ok({ code: err ? err.code ?? 1 : 0, stdout, stderr }),
    ),
  );

test("--cdp uploads through a github tab of a remote Chromium", { skip: !CHROME && "set GHSHOT_TEST_CHROME" }, async () => {
  const { server, calls } = await stubGithub();
  const chrome = await startChrome();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const img = path.join(chrome.dir, "shot.png");
  fs.writeFileSync(img, PNG);
  try {
    // the node backend directly
    const r = await run("node", [path.join(ROOT, "skills/ghshot/cdp-upload.mjs"), chrome.url, "octo", "hello-world", img, "image/png"], {
      GHSHOT_CDP_ORIGIN: origin,
    });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), "https://github.com/user-attachments/assets/0f0f0f0f-test");
    const policy = calls.find((c) => c.url === "/upload/policies/assets");
    assert.ok(policy, "no policy request");
    assert.match(policy.body.toString(), /424242/);
    const store = calls.find((c) => c.url === "/storage");
    assert.ok(store.body.includes(PNG), "the stored body lacks the image bytes");
    assert.ok(calls.find((c) => c.method === "PUT" && c.url === "/upload/assets/1"));

    // and through ghshot.sh --cdp (guards apply; prints the URL)
    const sh = await run("bash", [path.join(ROOT, "skills/ghshot/ghshot.sh"), "--cdp", chrome.url, "--repo", "octo/hello-world", "--raw", img], {
      GHSHOT_CDP_ORIGIN: origin,
    });
    assert.equal(sh.code, 0, sh.stderr);
    assert.equal(sh.stdout.trim(), "https://github.com/user-attachments/assets/0f0f0f0f-test");
    // the image-only guard still holds with --cdp
    const txt = path.join(chrome.dir, "notes.txt");
    fs.writeFileSync(txt, "x");
    const bad = await run("bash", [path.join(ROOT, "skills/ghshot/ghshot.sh"), "--cdp", chrome.url, "--repo", "octo/hello-world", txt], {
      GHSHOT_CDP_ORIGIN: origin,
    });
    assert.notEqual(bad.code, 0);
    assert.match(bad.stderr, /not an image/);
  } finally {
    chrome.proc.kill("SIGKILL");
    server.close();
    fs.rmSync(chrome.dir, { recursive: true, force: true });
  }
});
