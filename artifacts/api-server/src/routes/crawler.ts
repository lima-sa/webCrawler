import { Router, type IRouter } from "express";
import express from "express";
import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import { randomUUID } from "crypto";
import {
  createSession,
  startCrawl,
  getSession,
  getAllSessions,
  stopSession,
} from "../lib/crawler";
import { StartCrawlBody, StopCrawlParams, GetSessionParams, GetSessionLinksParams } from "@workspace/api-zod";

const router: IRouter = Router();

router.post("/crawler/start", async (req, res): Promise<void> => {
  const parsed = StartCrawlBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.message });
    return;
  }

  const { url, depth = 5, outputDir } = parsed.data;

  let normalizedUrl = url.trim();
  if (!normalizedUrl.startsWith("http://") && !normalizedUrl.startsWith("https://")) {
    normalizedUrl = "https://" + normalizedUrl;
  }

  const sessionId = randomUUID();
  const outDir = outputDir?.trim() || path.join(os.homedir(), "crawled-sites", sessionId);

  const session = createSession(sessionId, normalizedUrl, depth, outDir);
  session.status = "running";

  startCrawl(sessionId, normalizedUrl, depth, outDir).catch((err) => {
    req.log.error({ err, sessionId }, "Crawl failed");
  });

  const { log: _log, pages: _pages, ...sessionData } = session;
  res.json(sessionData);
});

router.post("/crawler/stop/:sessionId", async (req, res): Promise<void> => {
  const params = StopCrawlParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const session = stopSession(params.data.sessionId);
  if (!session) {
    res.status(404).json({ error: "Session not found" });
    return;
  }

  const { log: _log, pages: _pages, ...sessionData } = session;
  res.json(sessionData);
});

router.get("/crawler/sessions", async (_req, res): Promise<void> => {
  const all = getAllSessions().map(({ log: _log, pages: _pages, ...s }) => s);
  res.json(all);
});

router.get("/crawler/sessions/:sessionId", async (req, res): Promise<void> => {
  const params = GetSessionParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const session = getSession(params.data.sessionId);
  if (!session) {
    res.status(404).json({ error: "Session not found" });
    return;
  }

  const { pages: _pages, ...sessionWithLog } = session;
  res.json(sessionWithLog);
});

router.get("/crawler/sessions/:sessionId/links", async (req, res): Promise<void> => {
  const params = GetSessionLinksParams.safeParse(req.params);
  if (!params.success) {
    res.status(400).json({ error: params.error.message });
    return;
  }

  const session = getSession(params.data.sessionId);
  if (!session) {
    res.status(404).json({ error: "Session not found" });
    return;
  }

  res.json({
    sessionId: session.id,
    baseUrl: session.url,
    pages: session.pages,
  });
});

router.get("/viewer/sessions", async (_req, res): Promise<void> => {
  const completed = getAllSessions()
    .filter((s) => s.status === "completed" || s.status === "stopped")
    .map(({ log: _log, pages: _pages, ...s }) => s);
  res.json(completed);
});

// Inject guard to isolate the saved page from the parent frame and prevent auth-redirect loops
function patchAndGuardHtml(html: string, sessionId: string, siteOrigin = "https://example.com"): string {
  if (html.includes("__scrapeterm_guard")) return html; // already present

  const guard = `<script id="__scrapeterm_guard">
/* SCRAPE_TERM: saved-site isolation guard */
(function() {
  try {
    // ── 1. Parent-frame isolation ──────────────────────────────────────────
    if (window.self !== window.top) {
      var _self = window.self;
      Object.defineProperty(window, 'top',    { get: function() { return _self; }, configurable: true });
      Object.defineProperty(window, 'parent', { get: function() { return _self; }, configurable: true });
    }

    // ── 2. Spoof window.location so SPA routers see the site root ──────────
    try {
      Object.defineProperty(window.location, 'pathname', { get: function() { return '/'; }, configurable: true });
      Object.defineProperty(window.location, 'href', {
        get: function() { return ${JSON.stringify(siteOrigin + "/")}; },
        configurable: true
      });
      Object.defineProperty(window.location, 'origin', {
        get: function() { return ${JSON.stringify(siteOrigin)}; },
        configurable: true
      });
    } catch(e2) {}

    // ── 3. Block navigation methods ────────────────────────────────────────
    try { window.location.assign  = function() {}; } catch(e3) {}
    try { window.location.replace = function() {}; } catch(e3) {}

    // ── 4. history guard — block non-viewer pushState/replaceState ─────────
    var _push    = history.pushState.bind(history);
    var _replace = history.replaceState.bind(history);
    function isViewerPath(p) {
      return !p || p === '/' || p.startsWith('/api/viewer/site/') || p.startsWith('#');
    }
    history.pushState    = function(st,ti,url) {
      try { if (isViewerPath(new URL(String(url||''), 'http://x').pathname)) _push(st,ti,url); } catch(e) { _push(st,ti,url); }
    };
    history.replaceState = function(st,ti,url) {
      try { if (isViewerPath(new URL(String(url||''), 'http://x').pathname)) _replace(st,ti,url); } catch(e) { _replace(st,ti,url); }
    };

    // ── 5. fetch guard — block 401/403 to suppress auth-redirects ──────────
    var _origFetch = window.fetch.bind(window);
    window.fetch = function(input, init) {
      return _origFetch(input, init).then(function(resp) {
        if (resp.status === 401 || resp.status === 403) {
          return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return resp;
      }).catch(function() {
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      });
    };

    // ── 6. Auto-remove cookie/GDPR consent popups ─────────────────────────
    function removeCookieBanners() {
      var ids = ['CybotCookiebotDialog','onetrust-consent-sdk','onetrust-banner-sdk',
        'onetrust-accept-btn-handler','cookie-law-info-bar','cookie_action_close_header',
        'cookiebanner','cookie-notice','cookie-banner','gdpr-cookie-notice',
        'consent-popup','cc-main','cc-window','cc-banner','moove_gdpr_cookie_modal',
        'CookieConsent','cookieConsent','cookie-policy-banner'];
      var classes = ['cookie-banner','cookie-notice','cookie-popup','cookie-consent',
        'gdpr-banner','gdpr-notice','consent-banner','cc-banner','cc-window',
        'cookie-law-info-bar','cookiebot','cookie-overlay','cookies-overlay'];

      ids.forEach(function(id) {
        var el = document.getElementById(id); if (el) el.remove();
      });
      classes.forEach(function(cls) {
        document.querySelectorAll('.'+cls).forEach(function(el) { el.remove(); });
      });
      // Remove any fixed/sticky overlay matching cookie/consent/gdpr keywords
      document.querySelectorAll('*').forEach(function(el) {
        var id = (el.id||'').toLowerCase();
        var cls = (el.className && typeof el.className==='string' ? el.className : '').toLowerCase();
        var combined = id + ' ' + cls;
        if (/(cookie|consent|gdpr|cookiebot|onetrust|cookielaw)/.test(combined)) {
          var s = window.getComputedStyle(el);
          if (s.position === 'fixed' || s.position === 'sticky' || s.zIndex > 999) {
            el.remove();
          }
        }
      });
      // Restore body scroll (popups often add overflow:hidden)
      document.body && (document.body.style.overflow = '');
      document.documentElement && (document.documentElement.style.overflow = '');
    }
    removeCookieBanners();
    document.addEventListener('DOMContentLoaded', removeCookieBanners);
    setTimeout(removeCookieBanners, 800);
    setTimeout(removeCookieBanners, 2500);
  } catch(e) {}
})();
</script>`;

  // MUST be first in <head> — before any site scripts run
  if (/<head[\s>]/i.test(html)) {
    return html.replace(/(<head[^>]*>)/i, `$1\n${guard}`);
  }
  if (html.includes("</head>")) return html.replace("</head>", `${guard}\n</head>`);
  return guard + "\n" + html;
}

// Strip any srcset/data-srcset entries that are NOT already local /api/viewer/... paths.
// If all entries are external, remove the attribute entirely so the browser falls back to src.
// This fixes existing crawled sessions where srcset was not rewritten during crawl phase.
function stripExternalSrcsets(html: string): string {
  return html.replace(/(\s(?:srcset|data-srcset))=["']([^"']+)["']/gi, (match, attr, value) => {
    const kept = value.split(",").map((part: string) => {
      const url = part.trim().split(/\s+/)[0];
      return url.startsWith("/api/viewer/") ? part : null;
    }).filter(Boolean) as string[];
    if (kept.length === 0) return ""; // remove attribute entirely
    return `${attr}="${kept.join(", ")}"`;
  });
}

// Detect the "real" MIME type for a saved asset file.
// Handles our naming convention where query hashes are inserted before the extension
// (new: "image_abc123.jpg") as well as the legacy convention where they come after
// (old: "image.jpg_abc123"). Falls back to Express auto-detection when unknown.
const MIME_MAP: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm:  "text/html; charset=utf-8",
  js:   "application/javascript; charset=utf-8",
  mjs:  "application/javascript; charset=utf-8",
  cjs:  "application/javascript; charset=utf-8",
  css:  "text/css; charset=utf-8",
  json: "application/json",
  png:  "image/png",
  jpg:  "image/jpeg",
  jpeg: "image/jpeg",
  gif:  "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg:  "image/svg+xml",
  woff2:"font/woff2",
  woff: "font/woff",
  ttf:  "font/ttf",
  otf:  "font/otf",
  eot:  "application/vnd.ms-fontobject",
  wasm: "application/wasm",
  mp4:  "video/mp4",
  webm: "video/webm",
  ogg:  "audio/ogg",
  mp3:  "audio/mpeg",
  ico:  "image/x-icon",
  glb:  "model/gltf-binary",
  gltf: "model/gltf+json",
  ktx2: "image/ktx2",
  bin:  "application/octet-stream",
};

function detectContentType(filePath: string): string {
  const name = path.basename(filePath);
  // Match a known extension optionally followed by an underscore-prefixed hash suffix.
  // Covers both naming conventions:
  //   new: "image_abc123.jpg"   → ext = "jpg"
  //   old: "image.jpg_abc123"   → ext = "jpg"  (matched before the _hash)
  const m = name.match(/\.([a-z0-9]+?)(?:_[A-Za-z0-9\-_]+)?$/i);
  if (!m) return "";
  return MIME_MAP[m[1].toLowerCase()] || "";
}

// Patch JS bundles to suppress SPA-router redirects that escape the viewer.
// lusion.co's Astro router does: window.location.href=window.location.origin  (on route-not-found)
// and:                           location.href="https://lusion.co"+pathname+... (hard-coded domain nav)
// We replace each with a void 0 no-op so the rest of the bundle executes normally.
function patchJs(src: string): string {
  // Pattern 1: route-not-found redirect to origin root
  src = src.replace(/window\.location\.href\s*=\s*window\.location\.origin/g, "void 0");
  // Pattern 2: hard-coded external domain redirect
  src = src.replace(/location\.href\s*=\s*["']https?:\/\/[^"']+["']\s*\+\s*window\.location\.pathname[^,;)]*/g, "void 0");
  return src;
}

function sendHtmlWithGuard(res: any, filePath: string, sessionId: string, siteOrigin = "https://example.com"): void {
  // Patch HTML: inject isolation guard
  if (filePath.endsWith(".html")) {
    try {
      const raw = fs.readFileSync(filePath, "utf-8");
      const stripped = stripExternalSrcsets(raw);
      const html = patchAndGuardHtml(stripped, sessionId, siteOrigin);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.send(html);
      return;
    } catch {
      // fall through to sendFile
    }
  }

  // Patch JS bundles: neutralise navigation calls that break the viewer.
  // Check by both extension AND detectContentType (handles extensionless JS files).
  const detectedCt = detectContentType(filePath);
  const isJs = filePath.endsWith(".js") || filePath.endsWith(".mjs") ||
               detectedCt.includes("javascript");
  if (isJs) {
    try {
      const raw = fs.readFileSync(filePath, "utf-8");
      const patched = patchJs(raw);
      res.setHeader("Content-Type", detectedCt || "application/javascript; charset=utf-8");
      res.send(patched);
      return;
    } catch {
      // fall through to sendFile
    }
  }

  // For all other asset types, set the Content-Type explicitly so files with
  // query-hash suffixes in their name (e.g. "photo_abc123.jpg" or legacy
  // "photo.jpg_abc123") are served with the correct MIME type instead of
  // application/octet-stream.
  if (detectedCt) res.setHeader("Content-Type", detectedCt);
  res.sendFile(filePath);
}

function getSiteOrigin(session: ReturnType<typeof getSession>): string {
  try { return new URL(session?.url ?? "").origin; } catch { return "https://example.com"; }
}

router.get("/viewer/site/:sessionId/{*splat}", async (req, res, next): Promise<void> => {
  const sessionId = Array.isArray(req.params.sessionId) ? req.params.sessionId[0] : req.params.sessionId;
  // Derive outputDir from convention — works even after server restart (no in-memory session needed)
  const session = getSession(sessionId);
  const outputDir = session?.outputDir ?? path.join(os.homedir(), "crawled-sites", sessionId);
  const siteOrigin = getSiteOrigin(session);

  if (!fs.existsSync(outputDir)) {
    res.status(404).json({ error: "Output directory not found" });
    return;
  }

  const splatRaw = (req.params as any).splat;
  const splatStr = Array.isArray(splatRaw)
    ? splatRaw.join("/")
    : typeof splatRaw === "string"
      ? splatRaw
      : "index.html";
  const splat = splatStr || "index.html";
  const safePath = path.normalize(splat).replace(/^(\.\.[/\\])+/, "");
  const filePath = path.join(outputDir, safePath);

  if (!filePath.startsWith(outputDir)) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }

  if (!fs.existsSync(filePath)) {
    const indexPath = path.join(outputDir, "index.html");
    if (fs.existsSync(indexPath)) {
      sendHtmlWithGuard(res, indexPath, sessionId, siteOrigin);
      return;
    }
    const allHtml = fs.readdirSync(outputDir).filter((f) => f.endsWith(".html"));
    if (allHtml.length > 0) {
      sendHtmlWithGuard(res, path.join(outputDir, allHtml[0]), sessionId, siteOrigin);
      return;
    }
    res.status(404).json({ error: "File not found" });
    return;
  }

  sendHtmlWithGuard(res, filePath, sessionId, siteOrigin);
});

router.get("/viewer/site/:sessionId", async (req, res): Promise<void> => {
  const sessionId = Array.isArray(req.params.sessionId) ? req.params.sessionId[0] : req.params.sessionId;
  const session = getSession(sessionId);
  const outputDir = session?.outputDir ?? path.join(os.homedir(), "crawled-sites", sessionId);
  const siteOrigin = getSiteOrigin(session);

  if (!fs.existsSync(outputDir)) {
    res.status(404).json({ error: "Output directory not found" });
    return;
  }

  const indexPath = path.join(outputDir, "index.html");
  if (fs.existsSync(indexPath)) {
    sendHtmlWithGuard(res, indexPath, sessionId, siteOrigin);
    return;
  }

  const allHtml = fs.readdirSync(outputDir).filter((f) => f.endsWith(".html"));
  if (allHtml.length > 0) {
    res.redirect(`/api/viewer/site/${sessionId}/${allHtml[0]}`);
    return;
  }

  res.status(404).json({ error: "No HTML files found in output directory" });
});

export default router;
