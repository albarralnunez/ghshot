// pageUpload: the upload that runs INSIDE a github.com page (first-party), shared by the
// extension (background.js injects it with chrome.scripting.executeScript) and the --cdp
// backend (skills/ghshot/cdp-upload.mjs evaluates it over CDP in a github.com tab).
// It MUST stay fully self-contained: it is serialized and injected, so it may not reference any
// outer-scope identifier except globalThis.ghshotScrape (scrape.js, loaded first).
"use strict";

// Runs INSIDE github.com (first-party). MUST be fully self-contained — it is
// serialized and injected, so it may not reference any outer-scope identifier.
// The one exception is globalThis.ghshotScrape, which injectUpload loads from
// scrape.js into the same isolated world just before.
async function pageUpload(owner, repo, base64, filename, mime) {
  try {
    const bin = atob(base64);
    const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    const ctype = mime || "application/octet-stream";
    const blob = new Blob([u], { type: ctype });

    const m1 = (s, re) => {
      const m = s.match(re);
      return m ? m[1] : null;
    };

    // Fetch the repo page same-origin (carries the session cookies regardless
    // of third-party-cookie policy).
    const pageResp = await fetch(`/${owner}/${repo}`, {
      credentials: "include",
      headers: { Accept: "text/html" },
    });
    const html = await pageResp.text();
    const signedIn = /<meta name="user-login" content="[^"]+"/.test(html);
    if (pageResp.status === 404 || /\/login(\?|$)/.test(pageResp.url) || !signedIn) {
      return { ok: false, error: `not signed in to github.com, or no access to ${owner}/${repo}` };
    }

    // The matchers live in scrape.js (injected first, same isolated world) so
    // they can be unit-tested; this function itself must stay self-contained.
    const scrape = globalThis.ghshotScrape;
    if (!scrape) {
      return { ok: false, error: "page scrapers not loaded (scrape.js injection failed)" };
    }

    const repoId = scrape.findRepoId(html, owner, repo);
    let { token: uploadToken, source: tokenSource } = scrape.findUploadToken(html);
    let altHtml = "";

    // Fallback: a comment form (issues/new) carries an upload token.
    if (repoId && !uploadToken) {
      try {
        altHtml = await (await fetch(`/${owner}/${repo}/issues/new`, {
          credentials: "include",
          headers: { Accept: "text/html" },
        })).text();
        ({ token: uploadToken, source: tokenSource } = scrape.findUploadToken(altHtml));
        if (uploadToken) {
          tokenSource = `issues/new ${tokenSource}`;
        } else {
          uploadToken = scrape.findFormToken(altHtml);
          if (uploadToken) tokenSource = "issues/new authenticity_token";
        }
      } catch (e) {
        /* ignore */
      }
    }

    const fetchNonce = m1(html, /name="fetch-nonce" content="([^"]+)"/);
    const release = m1(html, /name="release" content="([^"]+)"/);

    // Signed-in React pages carry no upload token at all: same-origin requests
    // are authorized by GitHub's "verified fetch" headers (fetch nonce) instead.
    // So the token is optional when the page has a fetch nonce.
    if (!uploadToken && fetchNonce) tokenSource = "none (verified fetch)";

    if (!repoId || (!uploadToken && !fetchNonce)) {
      const keys = scrape.relatedKeys(html + altHtml);
      return {
        ok: false,
        error:
          "could not find upload tokens on the repo page (GitHub HTML changed): " +
          `repository id ${repoId ? "found" : "missing"}, upload token ${uploadToken ? "found" : "missing"}, ` +
          `fetch nonce ${fetchNonce ? "found" : "missing"}; ` +
          `page ${pageResp.status} ${html.length}B; related keys: ${keys.join(" ") || "none"}`,
      };
    }

    // Step 1: request an upload policy.
    const policyForm = new FormData();
    policyForm.append("name", filename);
    policyForm.append("size", String(blob.size));
    policyForm.append("content_type", ctype);
    policyForm.append("repository_id", repoId);
    if (uploadToken) policyForm.append("authenticity_token", uploadToken);
    const policyHeaders = { Accept: "application/json", "X-Requested-With": "XMLHttpRequest" };
    if (fetchNonce) {
      policyHeaders["GitHub-Verified-Fetch"] = "true";
      policyHeaders["X-Fetch-Nonce"] = fetchNonce;
    }
    if (release) policyHeaders["X-GitHub-Client-Version"] = release;

    const policyResp = await fetch("/upload/policies/assets", {
      method: "POST",
      credentials: "include",
      headers: policyHeaders,
      body: policyForm,
    });
    if (!policyResp.ok) {
      const detail = await policyResp.text().catch(() => "");
      return {
        ok: false,
        error: `upload policy failed: HTTP ${policyResp.status} (token from ${tokenSource}) ${detail.slice(0, 200)}`,
      };
    }
    const p = await policyResp.json();
    if (!p || !p.upload_url || !p.form || !p.asset || !p.asset.href ||
        !p.asset_upload_url || !p.asset_upload_authenticity_token) {
      return { ok: false, error: "upload policy response missing expected fields" };
    }

    // Step 2: POST the bytes to storage (no github credentials — plain form POST).
    const storeForm = new FormData();
    for (const k in p.form) storeForm.append(k, p.form[k]);
    storeForm.append("file", blob, filename);
    const storeResp = await fetch(p.upload_url, { method: "POST", body: storeForm });
    if (storeResp.status !== 201 && storeResp.status !== 204 && !storeResp.ok) {
      return { ok: false, error: `storage upload failed: HTTP ${storeResp.status}` };
    }

    // Step 3: finalize the asset on github.com.
    const finalizeUrl = p.asset_upload_url.startsWith("http")
      ? p.asset_upload_url
      : `https://github.com${p.asset_upload_url}`;
    const finalizeForm = new FormData();
    finalizeForm.append("authenticity_token", p.asset_upload_authenticity_token);
    const finalizeResp = await fetch(finalizeUrl, {
      method: "PUT",
      credentials: "include",
      headers: { Accept: "application/json", "X-Requested-With": "XMLHttpRequest" },
      body: finalizeForm,
    });
    if (!finalizeResp.ok) {
      return { ok: false, error: `asset finalize failed: HTTP ${finalizeResp.status}` };
    }

    return { ok: true, href: p.asset.href };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

globalThis.ghshotPageUpload = pageUpload;
if (typeof module !== "undefined") module.exports = { pageUpload };
