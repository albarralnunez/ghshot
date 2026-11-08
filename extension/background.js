// ghshot background service worker (MV3).
//
// Responsibilities:
//   1. Long-poll the configured ghshot bridge(s) for upload jobs.
//   2. For each job, fetch the image blob from the bridge and upload it to
//      GitHub's user-attachments storage using THIS browser's authenticated
//      github.com session. The upload runs INSIDE a github.com tab (via
//      chrome.scripting.executeScript), so the requests are first-party to
//      github.com and carry the user's real session cookies — this works on
//      private repos and is not affected by third-party-cookie blocking, which
//      strips cookies from a service-worker cross-site fetch.
//   3. Report the resulting inline URL (or an error) back to the bridge.
//
// MV3 service workers are killed when idle, so the poll loops are (re)started
// from onInstalled, onStartup, a 1-minute alarm, and storage changes.

"use strict";

const DEFAULT_BRIDGE_URL = "http://127.0.0.1:41330";
const TOKEN_HEADER = "X-Ghshot-Token";
const POLL_PATH = "/v1/poll";
const RESULT_PATH = "/v1/result";
const NETWORK_RETRY_MS = 3000;

const RE_REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\/[A-Za-z0-9._-]+$/;

// ---------------------------------------------------------------------------
// GitHub user-attachments upload — driven from a github.com tab.
//
// WARNING: This endpoint flow is UNDOCUMENTED and reverse-engineered from the
// github.com web UI's image upload. If uploads start failing, re-inspect the
// network traffic of a manual image paste on a repo page and adjust pageUpload.
// ---------------------------------------------------------------------------


// pageUpload: shared with skills/ghshot/cdp-upload.mjs (the --cdp backend).
importScripts("upload.js");
const pageUpload = globalThis.ghshotPageUpload;

function blobToBase64(blob) {
  return blob.arrayBuffer().then((buf) => {
    const bytes = new Uint8Array(buf);
    let s = "";
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(s);
  });
}

function waitTabComplete(tabId) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    const listener = (id, info) => {
      if (id === tabId && info.status === "complete") finish();
    };
    // Attach the listener BEFORE the status re-check to avoid missing a
    // "complete" event fired in between (race / hang).
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId, (t) => {
      if (chrome.runtime.lastError || (t && t.status === "complete")) finish();
    });
    setTimeout(finish, 15000); // never hang forever
  });
}

async function injectUpload(tabId, owner, repo, base64, filename, mime) {
  // A func injection is serialized without its closures, so the matchers are a
  // separate file, loaded into the same isolated world first.
  await chrome.scripting.executeScript({ target: { tabId }, files: ["scrape.js"] });
  const injection = await chrome.scripting.executeScript({
    target: { tabId },
    func: pageUpload,
    args: [owner, repo, base64, filename, mime || ""],
  });
  return injection && injection[0] ? injection[0].result : null;
}

// A thrown executeScript error that means "this tab can't be scripted right now"
// (discarded, showing an error page, chrome:// page, closed) — as opposed to a
// genuine upload failure returned by pageUpload.
function isTabStateError(msg) {
  return /error page|no tab with id|cannot be scripted|cannot access|no frame|frame with id|chrome:\/\/|the tab was closed|extension manifest must request permission/i.test(
    msg
  );
}

// Run the upload from a github.com tab so the requests are first-party (carry
// the session). Prefer an already-open, loaded github.com tab; otherwise open a
// background tab on the repo, use it, and close it.
async function uploadViaTab(owner, repo, base64, filename, mime) {
  const repoUrl = `https://github.com/${owner}/${repo}`;

  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: "https://github.com/*" });
  } catch (e) {
    tabs = [];
  }
  const candidates = tabs.filter((t) => t && t.id != null && !t.discarded && t.status !== "unloaded");

  for (const t of candidates) {
    try {
      const r = await injectUpload(t.id, owner, repo, base64, filename, mime);
      if (r && r.ok) return r.href;
      // pageUpload ran but reported a real failure (e.g. signed out) — surface it,
      // don't keep retrying other tabs (they'd give the same answer).
      if (r && r.error) throw new Error(r.error);
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (!isTabStateError(msg)) throw e; // genuine upload error
      // else: bad tab state — try the next candidate / a fresh tab
    }
  }

  // No usable existing tab: open a dedicated background tab on the repo.
  const tab = await chrome.tabs.create({ url: repoUrl, active: false });
  try {
    await waitTabComplete(tab.id);
    const info = await chrome.tabs.get(tab.id).catch(() => null);
    if (!info || !/^https:\/\/github\.com\//.test(info.url || "")) {
      await chrome.tabs.update(tab.id, { url: repoUrl });
      await waitTabComplete(tab.id);
    }
    let r;
    try {
      r = await injectUpload(tab.id, owner, repo, base64, filename, mime);
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (isTabStateError(msg)) {
        throw new Error("could not run the upload in a github.com tab — open a github.com tab (signed in) and retry");
      }
      throw e;
    }
    if (!r || !r.ok) {
      throw new Error((r && r.error) || "upload failed in page context");
    }
    return r.href;
  } finally {
    try {
      await chrome.tabs.remove(tab.id);
    } catch (e) {
      /* ignore */
    }
  }
}

// pageUpload lives in upload.js (shared with the --cdp backend), loaded above.

// ---------------------------------------------------------------------------
// Bridge config + long-poll loops (one per configured bridge).
//
// Multiple bridges are supported: e.g. a local bridge on 127.0.0.1 and a remote
// bridge on another machine. Each is polled independently; a job is fetched
// from, and its result posted back to, the bridge it came from.
// ---------------------------------------------------------------------------

// Bridges already reported as skipped for a missing token (log once each).
const NO_TOKEN_LOGGED = new Set();

async function getBridges() {
  const stored = await chrome.storage.local.get(["bridges", "bridgeUrl", "token"]);
  let list = Array.isArray(stored.bridges) ? stored.bridges : [];
  if (!list.length && (stored.bridgeUrl || stored.token)) {
    list = [{ url: stored.bridgeUrl || DEFAULT_BRIDGE_URL, token: stored.token || "" }];
  }
  const seen = new Set();
  const out = [];
  for (const b of list) {
    const url = String((b && b.url) || "").trim().replace(/\/+$/, "");
    const token = String((b && b.token) || "").trim();
    if (!url || seen.has(url)) continue;
    if (!token) {
      if (!NO_TOKEN_LOGGED.has(url)) console.debug("[ghshot] bridge %s has no token, not polling it", url);
      NO_TOKEN_LOGGED.add(url);
      continue;
    }
    seen.add(url);
    out.push({ url, token });
  }
  return out;
}

// url -> generation. A loop runs while RUNNING.get(url) === its own generation.
const RUNNING = new Map();
let GENERATION = 0;

async function supervise() {
  const bridges = await getBridges();
  const wanted = new Set(bridges.map((b) => b.url));
  for (const url of [...RUNNING.keys()]) {
    if (!wanted.has(url)) RUNNING.delete(url);
  }
  for (const b of bridges) {
    if (!RUNNING.has(b.url)) {
      const gen = ++GENERATION;
      RUNNING.set(b.url, gen);
      pollBridge(b.url, gen).catch((e) => {
        console.debug("[ghshot] loop crashed:", b.url, String(e));
        if (RUNNING.get(b.url) === gen) RUNNING.delete(b.url);
      });
    }
  }
}

async function pollBridge(url, gen) {
  console.debug("[ghshot] loop start:", url);
  try {
    while (RUNNING.get(url) === gen) {
      const b = (await getBridges()).find((x) => x.url === url);
      if (!b) return; // removed from config
      const token = b.token;

      let pollResp;
      try {
        // redirect:"error" so the X-Ghshot-Token header is never forwarded to a
        // redirect target (custom headers survive cross-origin redirects).
        pollResp = await fetch(url + POLL_PATH, { headers: { [TOKEN_HEADER]: token }, redirect: "error" });
      } catch (err) {
        console.debug("[ghshot] poll network error (%s), backing off:", url, String(err));
        await sleep(NETWORK_RETRY_MS);
        continue;
      }
      if (pollResp.status === 204) continue;
      if (!pollResp.ok) {
        console.debug("[ghshot] poll %s returned HTTP", url, pollResp.status);
        await sleep(NETWORK_RETRY_MS);
        continue;
      }
      let job;
      try {
        job = await pollResp.json();
      } catch (err) {
        console.debug("[ghshot] bad poll JSON from %s:", url, String(err));
        await sleep(NETWORK_RETRY_MS);
        continue;
      }
      await handleJob(url, token, job);
    }
  } finally {
    if (RUNNING.get(url) === gen) RUNNING.delete(url);
    console.debug("[ghshot] loop stop:", url);
  }
}

async function handleJob(bridgeUrl, token, job) {
  console.debug("[ghshot] job received:", job && job.id, job && job.repo, job && job.filename);
  let result;
  try {
    if (!RE_REPO.test((job && job.repo) || "")) {
      throw new Error(`invalid repo "${job && job.repo}" (expected owner/name)`);
    }
    const blobResp = await fetch(bridgeUrl + job.blob, { headers: { [TOKEN_HEADER]: token }, redirect: "error" });
    if (!blobResp.ok) {
      throw new Error(`failed to fetch image from bridge: HTTP ${blobResp.status}`);
    }
    const blob = await blobResp.blob();
    const base64 = await blobToBase64(blob);
    const [owner, repoName] = job.repo.split("/");
    const url = await uploadViaTab(owner, repoName, base64, job.filename, blob.type || "");
    console.debug("[ghshot] job %s succeeded: %s", job.id, url);
    result = { id: job.id, url };
  } catch (err) {
    console.debug("[ghshot] job %s failed:", job.id, String(err));
    result = { id: job.id, error: String(err && err.message ? err.message : err) };
  }

  try {
    await fetch(bridgeUrl + RESULT_PATH, {
      method: "POST",
      headers: { [TOKEN_HEADER]: token, "Content-Type": "application/json" },
      body: JSON.stringify(result),
      redirect: "error",
    });
  } catch (err) {
    console.debug("[ghshot] failed to post result for job %s:", job.id, String(err));
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Lifecycle hooks: keep the loops alive across service-worker restarts.
// ---------------------------------------------------------------------------

chrome.alarms.create("ghshot-poll", { periodInMinutes: 1 });

chrome.runtime.onInstalled.addListener(() => {
  console.debug("[ghshot] onInstalled");
  supervise();
});

chrome.runtime.onStartup.addListener(() => {
  console.debug("[ghshot] onStartup");
  supervise();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "ghshot-poll") supervise();
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local") supervise();
});

supervise();
