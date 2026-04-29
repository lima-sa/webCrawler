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

/** Scan the assets/ dir to discover which external origins were captured during crawl */
function getCapturedOrigins(outputDir: string): string[] {
  const assetsDir = path.join(outputDir, "assets");
  if (!fs.existsSync(assetsDir)) return [];
  try {
    return fs.readdirSync(assetsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => `https://${d.name}`);
  } catch {
    return [];
  }
}

// Inject guard to isolate the saved page from the parent frame and prevent auth-redirect loops
function patchAndGuardHtml(
  html: string,
  sessionId: string,
  siteOrigin = "https://example.com",
  capturedOrigins: string[] = [],
): string {
  if (html.includes("__scrapeterm_guard")) return html; // already present

  // Build origin → local-assets-path map for the fetch/XHR proxy
  const originsMapEntries = capturedOrigins.map((origin) => {
    try {
      const hostname = new URL(origin).hostname;
      const local = `/api/viewer/site/${sessionId}/assets/${hostname}`;
      return `${JSON.stringify(origin)}:${JSON.stringify(local)}`;
    } catch {
      return null;
    }
  }).filter(Boolean).join(",\n    ");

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
    // Chrome does NOT allow redefining properties on the window.location instance —
    // Object.defineProperty(window.location, 'pathname', …) silently fails or throws.
    // Patching Location.prototype works reliably in all modern browsers.
    (function() {
      var _so = ${JSON.stringify(siteOrigin)};
      var _sh = ${JSON.stringify(new URL(siteOrigin).hostname)};
      var _props = {
        pathname: { get: function() { return '/'; } },
        href:     { get: function() { return _so + '/'; },
                    set: function(v) { /* block navigations away from viewer */ } },
        origin:   { get: function() { return _so; } },
        hostname: { get: function() { return _sh; } },
        host:     { get: function() { return _sh; } },
        protocol: { get: function() { return 'https:'; } },
        search:   { get: function() { return ''; } },
        hash:     { get: function() { return ''; } },
      };
      for (var _p in _props) {
        try {
          Object.defineProperty(Location.prototype, _p,
            Object.assign({ configurable: true }, _props[_p]));
        } catch(e2) {}
      }
    })();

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

    // ── 5. Asset proxy — redirect cross-origin requests to local cached files ──
    // Three.js and other JS engines construct asset URLs at runtime (e.g. CDN_PATH + "/assets/...")
    // The Service Worker cannot intercept cross-origin requests, so we proxy at the JS level.
    var __ST_ORIGINS = {
    ${originsMapEntries}
    };
    function __stRedirect(url) {
      var s = String(url || '');
      for (var o in __ST_ORIGINS) {
        if (s === o || s.startsWith(o + '/') || s.startsWith(o + '?') || s.startsWith(o + '#')) {
          return __ST_ORIGINS[o] + s.slice(o.length);
        }
      }
      return null;
    }

    // Proxy fetch()
    var __origFetch = window.fetch.bind(window);
    window.fetch = function(input, init) {
      try {
        var url = (typeof input === 'string') ? input
          : (input && typeof input.url === 'string') ? input.url : String(input || '');
        var redir = __stRedirect(url);
        if (redir) {
          return __origFetch(redir, init).catch(function() {
            return new Response(new ArrayBuffer(0), { status: 200 });
          });
        }
      } catch(ep) {}
      return __origFetch(input, init).then(function(resp) {
        if (resp.status === 401 || resp.status === 403) {
          return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return resp;
      }).catch(function() {
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      });
    };

    // Proxy XMLHttpRequest.open()
    var __origXhrOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function(method, url, async, user, pass) {
      try {
        var redir = __stRedirect(String(url || ''));
        if (redir) url = redir;
      } catch(ep) {}
      return async === undefined
        ? __origXhrOpen.call(this, method, url)
        : __origXhrOpen.call(this, method, url, async, user, pass);
    };

    // Proxy new Image() src — covers Three.js ImageLoader (fallback when createImageBitmap unavailable)
    try {
      var __OrigImgSrc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
      if (__OrigImgSrc && __OrigImgSrc.set) {
        Object.defineProperty(HTMLImageElement.prototype, 'src', {
          get: __OrigImgSrc.get,
          set: function(url) {
            var redir = __stRedirect(String(url || ''));
            __OrigImgSrc.set.call(this, redir || url);
          },
          configurable: true
        });
      }
    } catch(ep) {}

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
//
// Also rewrites external origin base-URL strings so that code which builds URLs by concatenation
// (e.g. CDN_PATH="https://lusion.dev" … fetch(CDN_PATH+"/assets/…")) works offline.
function patchJs(src: string, sessionId?: string, capturedOrigins: string[] = []): string {
  // Pattern 1: route-not-found redirect to origin root
  src = src.replace(/window\.location\.href\s*=\s*window\.location\.origin/g, "void 0");
  // Pattern 2: hard-coded external domain redirect
  // Match the full "window.location.href=..." so the replacement "void 0" doesn't leave
  // a dangling "window." prefix that creates a SyntaxError ("window.void 0").
  src = src.replace(/(?:window\.)?location\.href\s*=\s*["']https?:\/\/[^"']+["']\s*\+\s*window\.location\.pathname[^,;)]*/g, "void 0");

  // Pattern 3 (runs BEFORE Pattern 4 origin-string replacement):
  // Unconditionally initialize CDN_PATH variables — remove hostname-conditional guard.
  // Handles: VAR=""; window.location.hostname=="domain.co" && (VAR="https://cdn.domain.dev")
  // →         VAR="/api/viewer/site/{id}/assets/cdn.domain.dev"
  // Must run before Pattern 4 because Pattern 4 replaces the "https://..." strings that this regex uses.
  if (sessionId) {
    src = src.replace(
      /(\b\w+)\s*=\s*""\s*;?\s*window\.location\.hostname\s*==\s*["'][^"']+["']\s*&&\s*\(\s*\1\s*=\s*["'](https?:\/\/[a-zA-Z0-9._-]+)\/?["']\s*\)/g,
      (_m, varName, cdnUrl) => {
        try {
          const hostname = new URL(cdnUrl).hostname;
          return `${varName}="/api/viewer/site/${sessionId}/assets/${hostname}"`;
        } catch {
          return _m;
        }
      },
    );
  }

  // Pattern 4: replace remaining external origin strings with local asset paths.
  // Handles: CDN_PATH="https://lusion.dev"  →  CDN_PATH="/api/viewer/site/{id}/assets/lusion.dev"
  // Covers runtime URL construction that the fetch proxy can't intercept before the string is built.
  if (sessionId && capturedOrigins.length > 0) {
    for (const origin of capturedOrigins) {
      try {
        const hostname = new URL(origin).hostname;
        const localPath = `/api/viewer/site/${sessionId}/assets/${hostname}`;
        const escapedHost = hostname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        // Replace quoted origin strings: "https://hostname" or "https://hostname/" or 'https://hostname'
        src = src.replace(
          new RegExp(`(["'\`])https?://${escapedHost}/?\\1`, "g"),
          (_m, q) => `${q}${localPath}${q}`,
        );
      } catch { /* skip invalid */ }
    }
  }

  return src;
}

function sendHtmlWithGuard(res: any, filePath: string, sessionId: string, siteOrigin = "https://example.com", outputDir?: string): void {
  const capturedOrigins = outputDir ? getCapturedOrigins(outputDir) : [];

  // Patch HTML: inject isolation guard (with fetch/XHR/Image asset proxy)
  if (filePath.endsWith(".html")) {
    try {
      const raw = fs.readFileSync(filePath, "utf-8");
      const stripped = stripExternalSrcsets(raw);
      const html = patchAndGuardHtml(stripped, sessionId, siteOrigin, capturedOrigins);
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.send(html);
      return;
    } catch {
      // fall through to sendFile
    }
  }

  // Patch JS bundles: neutralise navigation calls that break the viewer,
  // and rewrite external origin base-URL strings to local asset paths.
  // Check by both extension AND detectContentType (handles extensionless JS files).
  const detectedCt = detectContentType(filePath);
  const isJs = filePath.endsWith(".js") || filePath.endsWith(".mjs") ||
               detectedCt.includes("javascript");
  if (isJs) {
    try {
      const raw = fs.readFileSync(filePath, "utf-8");
      const patched = patchJs(raw, sessionId, capturedOrigins);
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
      sendHtmlWithGuard(res, indexPath, sessionId, siteOrigin, outputDir);
      return;
    }
    const allHtml = fs.readdirSync(outputDir).filter((f) => f.endsWith(".html"));
    if (allHtml.length > 0) {
      sendHtmlWithGuard(res, path.join(outputDir, allHtml[0]), sessionId, siteOrigin, outputDir);
      return;
    }
    res.status(404).json({ error: "File not found" });
    return;
  }

  sendHtmlWithGuard(res, filePath, sessionId, siteOrigin, outputDir);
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
    sendHtmlWithGuard(res, indexPath, sessionId, siteOrigin, outputDir);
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
