import { Router, type IRouter } from "express";
import express from "express";
import * as cheerio from "cheerio";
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

/** Session index + viewer pointer layout (override with SITE_CRAWLER_DATA_DIR — not tied to repo root). */
const CRAWLED_SITES_DIR = path.resolve(
  process.env.SITE_CRAWLER_DATA_DIR?.trim() || path.join(os.homedir(), "crawled-sites"),
);

/**
 * One absolute directory per session: persisted `outputDir`, or `.viewer-root.json` pointer, or default layout.
 * Viewer always reads files under this path only — no multi-root / prefix checks.
 */
function resolveSessionOutputRoot(sessionId: string): string | null {
  const session = getSession(sessionId);
  const fromSession = session?.outputDir ? path.resolve(session.outputDir.trim()) : null;
  const defaultDir = path.resolve(path.join(CRAWLED_SITES_DIR, sessionId));
  const pointerPath = path.join(defaultDir, ".viewer-root.json");

  let fromPointer: string | null = null;
  if (fs.existsSync(pointerPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(pointerPath, "utf8")) as { root?: string };
      if (typeof parsed.root === "string") {
        const r = path.resolve(parsed.root.trim());
        if (fs.existsSync(r)) fromPointer = r;
      }
    } catch {
      /* ignore */
    }
  }

  if (fromSession && fs.existsSync(fromSession)) return fromSession;
  if (fromPointer) return fromPointer;
  if (fs.existsSync(defaultDir)) return defaultDir;
  return fromSession;
}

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
  const defaultSessionDir = path.resolve(path.join(CRAWLED_SITES_DIR, sessionId));
  const resolvedOut = path.resolve(outputDir?.trim() || path.join(CRAWLED_SITES_DIR, sessionId));

  if (resolvedOut !== defaultSessionDir) {
    fs.mkdirSync(defaultSessionDir, { recursive: true });
    fs.writeFileSync(
      path.join(defaultSessionDir, ".viewer-root.json"),
      JSON.stringify({ root: resolvedOut }, null, 2),
      "utf-8",
    );
  }

  const session = createSession(sessionId, normalizedUrl, depth, resolvedOut);
  session.status = "running";

  startCrawl(sessionId, normalizedUrl, depth, resolvedOut).catch((err) => {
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

/** Hostnames under assets/ and images/ (captured CDNs) for viewer JS origin rewrites */
function getCapturedOrigins(outputDir: string): string[] {
  const hosts = new Set<string>();
  for (const sub of ["assets", "images"]) {
    const dir = path.join(outputDir, sub);
    if (!fs.existsSync(dir)) continue;
    try {
      for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
        if (d.isDirectory()) hosts.add(`https://${d.name}`);
      }
    } catch {
      /* ignore */
    }
  }
  return [...hosts];
}

// Inject guard to isolate the saved page from the parent frame and prevent auth-redirect loops
function patchAndGuardHtml(
  html: string,
  sessionId: string,
  siteOrigin = "https://example.com",
  capturedOrigins: string[] = [],
): string {
  if (html.includes("__scrapeterm_guard")) return html; // already present
  const isLusion = siteOrigin.includes("lusion.co");
  if (isLusion) {
    const viewerBase = `/api/viewer/site/${sessionId}/`;
    if (/<base[^>]*href=/i.test(html)) {
      html = html.replace(/<base[^>]*href=["'][^"']*["'][^>]*>/i, `<base href="${viewerBase}">`);
    } else if (/<head[\s>]/i.test(html)) {
      html = html.replace(/(<head[^>]*>)/i, `$1<base href="${viewerBase}">`);
    }
  }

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
    var __stIsLusion = ${JSON.stringify(isLusion)};
    var __stSiteOrigin = ${JSON.stringify(siteOrigin)};
    // ── 1. Parent-frame isolation ──────────────────────────────────────────
    if (window.self !== window.top) {
      var _self = window.self;
      Object.defineProperty(window, 'top',    { get: function() { return _self; }, configurable: true });
      Object.defineProperty(window, 'parent', { get: function() { return _self; }, configurable: true });
    }

    // ── 2. Lusion-specific router compatibility ────────────────────────────
    if (__stIsLusion) {
      // Lusion's router expects root-origin pathname and crashes on /api/viewer/site/{id}.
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
      if (String(window.location.pathname || '').indexOf('/api/viewer/site/') === 0) {
        try {
          history.replaceState(history.state, '', '/');
          Object.defineProperty(Location.prototype, 'pathname', { get: function() { return '/'; }, configurable: true });
          Object.defineProperty(Location.prototype, 'origin', { get: function() { return __stSiteOrigin; }, configurable: true });
        } catch(e4) {}
      }

      // Block escape navigation only for lusion path-fix mode.
      try { window.location.assign  = function() {}; } catch(e3) {}
      try { window.location.replace = function() {}; } catch(e3) {}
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
    }

    // ── 3. Asset proxy — redirect cross-origin requests to local cached files ──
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

    // ── 4. Auto-remove cookie/GDPR consent popups ─────────────────────────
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

function stripIntegrityAttrs(html: string): string {
  return html.replace(/\sintegrity\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "");
}

function rewriteAnchorsToViewer(html: string, sessionId: string, siteOrigin: string): string {
  const $ = cheerio.load(html);
  const siteHost = (() => { try { return new URL(siteOrigin).hostname; } catch { return ""; } })();

  $("a[href]").each((_, el) => {
    const href = ($(el).attr("href") || "").trim();
    if (!href) return;
    if (
      href.startsWith("#")
      || href.startsWith("mailto:")
      || href.startsWith("tel:")
      || href.startsWith("javascript:")
      || href.startsWith("/api/viewer/site/")
    ) return;

    if (href.startsWith("/")) {
      $(el).attr("href", `/api/viewer/site/${sessionId}${href}`);
      return;
    }

    try {
      const u = new URL(href);
      if (siteHost && u.hostname === siteHost) {
        $(el).attr("href", `/api/viewer/site/${sessionId}${u.pathname}${u.search}`);
      }
    } catch {
      // relative path without slash, e.g. "projects/foo"
      $(el).attr("href", `/api/viewer/site/${sessionId}/${href.replace(/^\/+/, "")}`);
    }
  });

  return $.html();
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
  webmanifest: "application/manifest+json; charset=utf-8",
  ico:  "image/x-icon",
  glb:  "model/gltf-binary",
  gltf: "model/gltf+json",
  ktx2: "image/ktx2",
  bin:  "application/octet-stream",
};

/** Avoid Express `sendFile` (uses `send`) — it can return 403 Forbidden on some Windows absolute paths. */
function pipeLocalFile(res: any, absolutePath: string, contentTypeOverride?: string | null): void {
  const ct =
    (contentTypeOverride && String(contentTypeOverride).trim()) || detectContentType(absolutePath);
  if (ct) res.setHeader("Content-Type", ct);
  const stream = fs.createReadStream(absolutePath);
  stream.on("error", () => {
    if (!res.headersSent) res.status(404).json({ error: "File not found" });
  });
  stream.pipe(res);
}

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
      const cleaned = stripIntegrityAttrs(raw);
      const rewritten = rewriteAnchorsToViewer(cleaned, sessionId, siteOrigin);
      const html = patchAndGuardHtml(rewritten, sessionId, siteOrigin, capturedOrigins);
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
  pipeLocalFile(res, filePath);
}

function getSiteOrigin(session: ReturnType<typeof getSession>): string {
  try { return new URL(session?.url ?? "").origin; } catch { return "https://example.com"; }
}

function normalizePathname(pathname: string): string {
  let p = pathname.replace(/\\/g, "/");
  try {
    p = decodeURIComponent(p);
  } catch {}
  if (!p.startsWith("/")) p = "/" + p;
  p = p.replace(/\/{2,}/g, "/");
  if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
  return p;
}

function resolvePageFromLinksIndex(outputDir: string, requestPath: string, siteOrigin: string): string | null {
  const linksFile = path.join(outputDir, "links.json");
  if (!fs.existsSync(linksFile)) return null;

  try {
    const parsed = JSON.parse(fs.readFileSync(linksFile, "utf-8"));
    const pages = Array.isArray(parsed?.pages) ? parsed.pages : [];
    const reqNorm = normalizePathname(requestPath);
    const reqNoHtml = reqNorm.replace(/\.html$/i, "");
    const reqLower = reqNoHtml.toLowerCase();
    const reqLastSeg = reqLower.split("/").filter(Boolean).pop() || "";
    let bestSlugMatch: string | null = null;

    for (const page of pages) {
      const url = typeof page?.url === "string" ? page.url : "";
      const localPath = typeof page?.localPath === "string" ? page.localPath : "";
      if (!url || !localPath) continue;
      try {
        const pageUrl = new URL(url, siteOrigin);
        const pageNorm = normalizePathname(pageUrl.pathname);
        const pageNoHtml = pageNorm.replace(/\.html$/i, "");
        const pageLower = pageNoHtml.toLowerCase();
        if (pageNorm === reqNorm || pageNoHtml === reqNoHtml || pageLower === reqLower) {
          const resolved = path.join(outputDir, localPath);
          if (fs.existsSync(resolved)) return resolved;
        }

        const pageLastSeg = pageLower.split("/").filter(Boolean).pop() || "";
        if (!bestSlugMatch && reqLastSeg && pageLastSeg && reqLastSeg === pageLastSeg) {
          const resolved = path.join(outputDir, localPath);
          if (fs.existsSync(resolved)) {
            bestSlugMatch = resolved;
          }
        }
      } catch {}
    }
    if (bestSlugMatch) return bestSlugMatch;
  } catch {}

  return null;
}

function pathCandidates(safePath: string): string[] {
  const candidates = new Set<string>();
  const normalized = safePath.replace(/\\/g, "/");
  candidates.add(normalized);
  try {
    candidates.add(decodeURIComponent(normalized));
  } catch {}

  // Encode each segment to support files stored with percent-encoded names.
  for (const p of [...candidates]) {
    const encoded = p.split("/").map((seg) => encodeURIComponent(seg)).join("/");
    candidates.add(encoded);
  }

  return [...candidates];
}

function firstExistingPath(baseDir: string, relativeCandidates: string[]): string | null {
  for (const rel of relativeCandidates) {
    const abs = path.resolve(path.join(baseDir, rel));
    if (fs.existsSync(abs)) return abs;
  }
  return null;
}

/**
 * Turn the Express splat into a path segment safe for path.join(outputDir, …).
 * On Windows, a leading "/" or "\\" makes path.join treat the rest as absolute
 * (e.g. join("D:\\crawl", "/assets/x") → "D:\\assets\\x") → false "under root" → 403.
 */
function viewerRelativePath(splat: string): string {
  let p = path.normalize(splat || "index.html").replace(/^(\.\.[/\\])+/, "");
  p = p.replace(/^[\\/]+/, "");
  const parts = p.split(/[/\\]+/).filter((seg) => {
    if (!seg || seg === "." || seg === "..") return false;
    if (/^[a-zA-Z]:$/.test(seg)) return false; // "C:" would make path.join escape the crawl root on Windows
    return true;
  });
  if (parts.length === 0) return "index.html";
  return parts.join(path.sep);
}

router.get("/viewer/site/:sessionId/{*splat}", async (req, res, next): Promise<void> => {
  const sessionId = Array.isArray(req.params.sessionId) ? req.params.sessionId[0] : req.params.sessionId;
  const session = getSession(sessionId);
  const root = resolveSessionOutputRoot(sessionId);
  const siteOrigin = getSiteOrigin(session);

  if (!root) {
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
  const safePath = viewerRelativePath(splat);
  const filePath = path.resolve(path.join(root, safePath));

  if (process.env.SITE_CRAWLER_DEBUG_VIEWER === "1") {
    console.log(
      "[viewer/site]",
      JSON.stringify({ sessionId, sitePath: safePath, splat, root, filePath, exists: fs.existsSync(filePath) }),
    );
  }

  if (fs.existsSync(filePath)) {
    sendHtmlWithGuard(res, filePath, sessionId, siteOrigin, root);
    return;
  }

  // Old crawls used /assets/... for everything; new layout stores images under /images/...
  const tailFromAssets = safePath.replace(/^assets[/\\]/i, "");
  if (tailFromAssets !== safePath) {
    const underImages = path.resolve(path.join(root, "images", tailFromAssets));
    if (fs.existsSync(underImages)) {
      sendHtmlWithGuard(res, underImages, sessionId, siteOrigin, root);
      return;
    }
  }

  const relCandidates = pathCandidates(safePath);
  const existing = firstExistingPath(root, relCandidates);
  if (existing) {
    sendHtmlWithGuard(res, existing, sessionId, siteOrigin, root);
    return;
  }

  const tryAssetPrefix = async (prefix: "assets" | "images"): Promise<boolean> => {
    if (!safePath.startsWith(`${prefix}/`)) return false;
    try {
      const host = new URL(siteOrigin).hostname;
      const tail = safePath.slice(prefix.length + 1).replace(/\\/g, "/");
      const hostPrefixedCandidates = pathCandidates(path.posix.join(prefix, host, tail));
      const hostPrefixed = firstExistingPath(root, hostPrefixedCandidates);
      if (hostPrefixed) {
        sendHtmlWithGuard(res, hostPrefixed, sessionId, siteOrigin, root);
        return true;
      }
      if (prefix === "assets") {
        const imgHit = firstExistingPath(
          root,
          pathCandidates(path.posix.join("images", host, tail)),
        );
        if (imgHit) {
          sendHtmlWithGuard(res, imgHit, sessionId, siteOrigin, root);
          return true;
        }
      }
    } catch {
      /* ignore */
    }

    const firstCandidate = relCandidates[0] || safePath;
    const m = firstCandidate.match(new RegExp(`^${prefix}/([^/]+)/(.+)$`));
    if (m) {
      const originHost = m[1];
      const originPath = m[2];
      try {
        const originalUrl = `https://${originHost}/${originPath}`;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 12000);
        const upstream = await fetch(originalUrl, { signal: controller.signal });
        clearTimeout(timer);

        if (upstream.ok) {
          const buf = Buffer.from(await upstream.arrayBuffer());
          if (buf.length > 0) {
            const ct = upstream.headers.get("content-type") || "";
            const saveUnderImages =
              /^image\//i.test(ct) ||
              /\.(png|jpe?g|gif|webp|avif|svg|ico)(\?|$)/i.test(originPath);
            const savePrefix: "assets" | "images" =
              saveUnderImages ? "images" : prefix;
            const targetRel = path.posix.join(savePrefix, originHost, originPath);
            const targetAbs = path.resolve(path.join(root, targetRel));
            fs.mkdirSync(path.dirname(targetAbs), { recursive: true });
            fs.writeFileSync(targetAbs, buf);
            if (fs.existsSync(targetAbs)) {
              pipeLocalFile(res, targetAbs, upstream.headers.get("content-type"));
              return true;
            }
          }
        }
      } catch {
        /* ignore */
      }
    }
    return false;
  };

  if (await tryAssetPrefix("assets")) return;
  if (await tryAssetPrefix("images")) return;

  const isHtmlLikeRequest = !path.extname(safePath) || safePath.toLowerCase().endsWith(".html");
  if (isHtmlLikeRequest) {
    const fromLinksIndex = resolvePageFromLinksIndex(root, safePath, siteOrigin);
    if (fromLinksIndex) {
      sendHtmlWithGuard(res, fromLinksIndex, sessionId, siteOrigin, root);
      return;
    }

    const indexPath = path.join(root, "index.html");
    if (fs.existsSync(indexPath)) {
      sendHtmlWithGuard(res, indexPath, sessionId, siteOrigin, root);
      return;
    }

    const allHtml = fs.readdirSync(root).filter((f) => f.endsWith(".html"));
    if (allHtml.length > 0) {
      sendHtmlWithGuard(res, path.join(root, allHtml[0]), sessionId, siteOrigin, root);
      return;
    }
  }

  res.status(404).json({ error: "File not found" });
});

router.get("/viewer/site/:sessionId", async (req, res): Promise<void> => {
  const sessionId = Array.isArray(req.params.sessionId) ? req.params.sessionId[0] : req.params.sessionId;
  const session = getSession(sessionId);
  const root = resolveSessionOutputRoot(sessionId);
  const siteOrigin = getSiteOrigin(session);

  if (!root) {
    res.status(404).json({ error: "Output directory not found" });
    return;
  }

  const indexPath = path.join(root, "index.html");
  if (fs.existsSync(indexPath)) {
    sendHtmlWithGuard(res, indexPath, sessionId, siteOrigin, root);
    return;
  }

  const allHtml = fs.readdirSync(root).filter((f) => f.endsWith(".html"));
  if (allHtml.length > 0) {
    res.redirect(`/api/viewer/site/${sessionId}/${allHtml[0]}`);
    return;
  }

  res.status(404).json({ error: "No HTML files found in output directory" });
});

export default router;
